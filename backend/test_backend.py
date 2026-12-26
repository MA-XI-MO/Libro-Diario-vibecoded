from __future__ import annotations

import json
import os
import socket
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import uvicorn

from backend.database import init_db
from backend.main import app


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class BackendFullFlowTests(unittest.TestCase):
    server: uvicorn.Server
    thread: threading.Thread
    base_url: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.port = _find_free_port()
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        config = uvicorn.Config(app, host="127.0.0.1", port=cls.port, log_level="error")
        cls.server = uvicorn.Server(config)
        cls.thread = threading.Thread(target=cls.server.run, daemon=True)
        cls.thread.start()
        for _ in range(50):
            if cls.server.started:
                break
            time.sleep(0.05)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.should_exit = True
        cls.thread.join(timeout=3)

    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp_dir.name) / "test.db"
        os.environ["LIBRO_DB_PATH"] = str(self.db_path)
        init_db(self.db_path)

    def tearDown(self) -> None:
        os.environ.pop("LIBRO_DB_PATH", None)
        self.tmp_dir.cleanup()

    def _req(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict | list | str]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req_headers = {"Content-Type": "application/json", **(headers or {})}
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers=req_headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                raw = resp.read().decode("utf-8")
                ct = resp.headers.get("content-type", "")
                return resp.status, json.loads(raw) if "application/json" in ct else raw
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8")
            code = err.code
            err.close()
            try:
                return code, json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                return code, raw

    def _auth(self, token: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}"}

    def _create_and_login(self, username: str, password: str) -> tuple[int, str]:
        code, created = self._req("POST", "/api/admin/users", {"username": username, "password": password})
        self.assertEqual(code, 201)
        code, login = self._req("POST", "/api/auth/login", {"username": username, "password": password})
        self.assertEqual(code, 200)
        return created["id"], login["token"]

    def test_admin_blocks_proxied_requests(self) -> None:
        # Local directo permitido
        code, html = self._req("GET", "/admin")
        self.assertEqual(code, 200)
        self.assertIn("Panel de Administración", html)

        # Petición simulando Tailscale Funnel / proxy remoto -> 403
        code_fwd, _ = self._req("GET", "/admin", headers={"X-Forwarded-For": "203.0.113.5"})
        self.assertEqual(code_fwd, 403)

        code_api_fwd, _ = self._req("GET", "/api/admin/users", headers={"Tailscale-Funnel-Request": "1"})
        self.assertEqual(code_api_fwd, 403)

    def test_auth_required_on_protected_endpoints(self) -> None:
        for method, path in [("GET", "/api/health"), ("GET", "/api/friends"), ("GET", "/api/resumen")]:
            code, _ = self._req(method, path)
            self.assertEqual(code, 401)

        code, _ = self._req("POST", "/api/sync", {"device_id": "dev1", "last_server_seq": 0, "asientos": []})
        self.assertEqual(code, 401)

    def test_users_friend_requests_and_sync_isolation(self) -> None:
        _, tok_max = self._create_and_login("Maximo", "pass1234")
        _, tok_facu = self._create_and_login("Facu", "pass5678")
        _, tok_lucas = self._create_and_login("Lucas", "pass9999")

        # Intentar sincronizar asiento antes de ser amigos -> rechazado
        a_no_friend = {
            "id": "00000000-0000-4000-8000-000000000001",
            "fecha": "2026-12-24",
            "acreedor": "Maximo",
            "deudor": "Facu",
            "monto_centavos": 100000,
            "tipo": "prestamo",
            "concepto": "Sin amistad",
            "creado_por": "Maximo",
            "creado_at": "2026-12-24T01:00:00Z",
        }
        code, sync_rej = self._req(
            "POST",
            "/api/sync",
            {"device_id": "celu-max", "last_server_seq": 0, "asientos": [a_no_friend]},
            headers=self._auth(tok_max),
        )
        self.assertEqual(code, 200)
        self.assertEqual(len(sync_rej["aceptados"]), 0)
        self.assertEqual(len(sync_rej["rechazados"]), 1)

        # Maximo envía solicitud de amistad a Facu
        code, req_res = self._req(
            "POST",
            "/api/friends/request",
            {"username": "facu"},
            headers=self._auth(tok_max),
        )
        self.assertEqual(code, 200)
        self.assertEqual(req_res["status"], "pending")
        self.assertEqual(len(req_res["outgoing_requests"]), 1)

        # Facu ve la solicitud entrante y la acepta
        code, facu_friends = self._req("GET", "/api/friends", headers=self._auth(tok_facu))
        self.assertEqual(code, 200)
        self.assertEqual(len(facu_friends["incoming_requests"]), 1)
        req_id = facu_friends["incoming_requests"][0]["request_id"]

        code, acc = self._req(
            "POST",
            "/api/friends/respond",
            {"request_id": req_id, "action": "accept"},
            headers=self._auth(tok_facu),
        )
        self.assertEqual(code, 200)
        self.assertEqual(acc["friends"], ["Maximo"])

        # Ahora Maximo y Facu sí pueden sincronizar asientos entre ellos
        a1 = {
            "id": "11111111-1111-4111-8111-111111111111",
            "fecha": "2026-12-24",
            "acreedor": "maximo",
            "deudor": "facu",
            "monto_centavos": 500000,
            "tipo": "prestamo",
            "concepto": "Asado",
            "creado_por": "Maximo",
            "creado_at": "2026-12-24T01:05:00Z",
        }
        code, d1 = self._req(
            "POST",
            "/api/sync",
            {"device_id": "celu-max", "last_server_seq": 0, "asientos": [a1]},
            headers=self._auth(tok_max),
        )
        self.assertEqual(code, 200)
        self.assertEqual(d1["aceptados"], [a1["id"]])
        self.assertEqual(d1["friends"], ["Facu"])
        # Nombres normalizados a los canónicos del admin
        self.assertEqual(d1["cambios"][0]["acreedor"], "Maximo")
        self.assertEqual(d1["cambios"][0]["deudor"], "Facu")

        # Facu sincroniza y recibe a1
        code, d2 = self._req(
            "POST",
            "/api/sync",
            {"device_id": "celu-facu", "last_server_seq": 0, "asientos": []},
            headers=self._auth(tok_facu),
        )
        self.assertEqual(code, 200)
        self.assertEqual(len(d2["cambios"]), 1)
        self.assertEqual(d2["cambios"][0]["id"], a1["id"])

        # Lucas NO debe ver asientos privados entre Maximo y Facu
        code, d_lucas = self._req(
            "POST",
            "/api/sync",
            {"device_id": "celu-lucas", "last_server_seq": 0, "asientos": []},
            headers=self._auth(tok_lucas),
        )
        self.assertEqual(code, 200)
        self.assertEqual(d_lucas["cambios"], [])

        # Anulación monotónica por Maximo se propaga a Facu
        a1_anulado = {**a1, "anulado": True, "anulado_at": "2026-12-24T02:00:00Z"}
        code, d3 = self._req(
            "POST",
            "/api/sync",
            {"device_id": "celu-max", "last_server_seq": d1["server_seq"], "asientos": [a1_anulado]},
            headers=self._auth(tok_max),
        )
        self.assertEqual(code, 200)
        self.assertTrue(d3["cambios"][0]["anulado"])

    def test_completed_toggle_and_24h_auto_purge(self) -> None:
        _, tok_max = self._create_and_login("Maximo", "pass1234")
        _, tok_facu = self._create_and_login("Facu", "pass5678")
        self._req("POST", "/api/friends/request", {"username": "Facu"}, headers=self._auth(tok_max))
        _, fstate = self._req("GET", "/api/friends", headers=self._auth(tok_facu))
        req_id = fstate["incoming_requests"][0]["request_id"]
        self._req("POST", "/api/friends/respond", {"request_id": req_id, "action": "accept"}, headers=self._auth(tok_facu))

        a_live = {
            "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "fecha": "2026-12-26",
            "acreedor": "Maximo",
            "deudor": "Facu",
            "monto_centavos": 250000,
            "tipo": "prestamo",
            "concepto": "Suscripcion mensual",
            "creado_por": "Maximo",
            "creado_at": "2026-12-26T01:00:00Z",
        }
        a_expired = {
            "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "fecha": "2026-12-20",
            "acreedor": "Maximo",
            "deudor": "Facu",
            "monto_centavos": 180000,
            "tipo": "prestamo",
            "concepto": "Viejo completado",
            "creado_por": "Maximo",
            "creado_at": "2026-12-20T01:00:00Z",
            "completado": True,
            "completado_at": "2020-01-01T00:00:00Z",
            "estado_updated_at": "2020-01-01T00:00:00Z",
        }
        code, r1 = self._req(
            "POST",
            "/api/sync",
            {"device_id": "pc-maximo", "last_server_seq": 0, "asientos": [a_live, a_expired]},
            headers=self._auth(tok_max),
        )
        self.assertEqual(code, 200)
        # a_expired fue purgado automáticamente (> 24h)
        ids = [c["id"] for c in r1["cambios"]]
        self.assertIn(a_live["id"], ids)
        self.assertNotIn(a_expired["id"], ids)

        # Marcar a_live como completado ahora -> se propaga a Facu
        now_iso = "2099-01-01T00:00:00Z"
        a_done = {**a_live, "completado": True, "completado_at": now_iso, "estado_updated_at": now_iso}
        code, r2 = self._req(
            "POST",
            "/api/sync",
            {"device_id": "pc-maximo", "last_server_seq": r1["server_seq"], "asientos": [a_done]},
            headers=self._auth(tok_max),
        )
        self.assertEqual(code, 200)
        self.assertTrue(r2["cambios"][0]["completado"])

        # Resumen excluye completados
        code, resumen = self._req("GET", "/api/resumen", headers=self._auth(tok_max))
        self.assertEqual(code, 200)
        self.assertEqual(resumen, [])

    def test_admin_password_change_and_delete_user(self) -> None:
        uid, tok = self._create_and_login("TestUser", "oldpass")
        code, _ = self._req("GET", "/api/health", headers=self._auth(tok))
        self.assertEqual(code, 200)

        # Cambiar clave revoca sesión anterior
        code, _ = self._req("POST", f"/api/admin/users/{uid}/password", {"password": "newpass123"})
        self.assertEqual(code, 200)
        code, _ = self._req("GET", "/api/health", headers=self._auth(tok))
        self.assertEqual(code, 401)

        # Login con nueva clave funciona
        code, login2 = self._req("POST", "/api/auth/login", {"username": "TestUser", "password": "newpass123"})
        self.assertEqual(code, 200)

        # Eliminar usuario revoca sesión
        code, _ = self._req("DELETE", f"/api/admin/users/{uid}")
        self.assertEqual(code, 200)
        code, _ = self._req("GET", "/api/health", headers=self._auth(login2["token"]))
        self.assertEqual(code, 401)

    def test_download_apk_endpoint(self) -> None:
        apk_exists = (Path(__file__).resolve().parent.parent / "dist" / "Libro-Diario.apk").is_file()
        for method in ("HEAD", "GET"):
            req = urllib.request.Request(f"{self.base_url}/descargar-apk", method=method)
            try:
                with urllib.request.urlopen(req, timeout=5) as resp:
                    self.assertTrue(apk_exists)
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(
                        resp.headers.get("content-type"),
                        "application/vnd.android.package-archive",
                    )
                    if method == "GET":
                        self.assertEqual(resp.read(4), b"PK\x03\x04")
            except urllib.error.HTTPError as err:
                code = err.code
                err.close()
                self.assertFalse(apk_exists)
                self.assertEqual(code, 404)


if __name__ == "__main__":
    unittest.main()
