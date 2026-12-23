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


class BackendSyncTests(unittest.TestCase):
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
        os.environ.pop("LIBRO_SYNC_TOKEN", None)
        init_db(self.db_path)

    def tearDown(self) -> None:
        os.environ.pop("LIBRO_DB_PATH", None)
        os.environ.pop("LIBRO_SYNC_TOKEN", None)
        self.tmp_dir.cleanup()

    def _req(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict | list]:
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
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8")
            code = err.code
            err.close()
            return code, json.loads(raw) if raw else {}

    def test_health_initial(self) -> None:
        code, data = self._req("GET", "/api/health")
        self.assertEqual(code, 200)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["asientos_total"], 0)
        self.assertEqual(data["server_seq"], 0)

    def test_two_devices_sync_and_idempotency(self) -> None:
        a1 = {
            "id": "11111111-1111-4111-8111-111111111111",
            "fecha": "2026-12-19",
            "acreedor": "Maximo",
            "deudor": "Juan",
            "monto_centavos": 500000,
            "tipo": "prestamo",
            "concepto": "Asado",
            "creado_por": "Maximo",
            "creado_at": "2026-12-19T01:00:00Z",
        }
        a2 = {
            "id": "22222222-2222-4222-8222-222222222222",
            "fecha": "2026-12-19",
            "acreedor": "juan",
            "deudor": "Maximo",
            "monto_centavos": 200000,
            "tipo": "pago",
            "concepto": "Adelanto",
            "creado_por": "Juan",
            "creado_at": "2026-12-19T01:05:00Z",
        }

        # Dispositivo 1 sube a1
        code, d1 = self._req("POST", "/api/sync", {
            "device_id": "celu-maximo",
            "last_server_seq": 0,
            "asientos": [a1],
        })
        self.assertEqual(code, 200)
        self.assertEqual(d1["server_seq"], 1)
        self.assertEqual(d1["aceptados"], [a1["id"]])
        self.assertEqual(len(d1["cambios"]), 1)

        # Dispositivo 1 reenvía a1 (idempotencia)
        code, d1_dup = self._req("POST", "/api/sync", {
            "device_id": "celu-maximo",
            "last_server_seq": 1,
            "asientos": [a1],
        })
        self.assertEqual(code, 200)
        self.assertEqual(d1_dup["server_seq"], 1)
        self.assertEqual(d1_dup["cambios"], [])

        # Dispositivo 2 sube a2 y baja a1 en una sola llamada
        code, d2 = self._req("POST", "/api/sync", {
            "device_id": "celu-juan",
            "last_server_seq": 0,
            "asientos": [a2],
        })
        self.assertEqual(code, 200)
        self.assertEqual(d2["server_seq"], 2)
        self.assertEqual(len(d2["cambios"]), 2)

        # Resumen neto: Juan le debe 3000.00 (300000 centavos) a Maximo (case-insensitive)
        code, resumen = self._req("GET", "/api/resumen")
        self.assertEqual(code, 200)
        self.assertEqual(resumen, [{
            "deudor": "Juan",
            "acreedor": "Maximo",
            "monto_centavos": 300000,
        }])

        # Dispositivo 1 anula a1 -> debe propagarse a Dispositivo 2 con server_seq = 3
        a1_anulado = {**a1, "anulado": True, "anulado_por": "Maximo", "anulado_at": "2026-12-19T02:00:00Z"}
        code, d3 = self._req("POST", "/api/sync", {
            "device_id": "celu-maximo",
            "last_server_seq": 1,
            "asientos": [a1_anulado],
        })
        self.assertEqual(code, 200)
        self.assertEqual(d3["server_seq"], 3)

        # Dispositivo 2 sincroniza desde seq 2 -> recibe a1 anulado
        code, d4 = self._req("POST", "/api/sync", {
            "device_id": "celu-juan",
            "last_server_seq": 2,
            "asientos": [],
        })
        self.assertEqual(code, 200)
        self.assertEqual(len(d4["cambios"]), 1)
        self.assertEqual(d4["cambios"][0]["id"], a1["id"])
        self.assertTrue(d4["cambios"][0]["anulado"])

        # Intentar "des-anular" debe ser ignorado (monotónico)
        code, d5 = self._req("POST", "/api/sync", {
            "device_id": "celu-juan",
            "last_server_seq": 3,
            "asientos": [a1],
        })
        self.assertEqual(code, 200)
        self.assertEqual(d5["server_seq"], 3)

    def test_sync_token_protection(self) -> None:
        os.environ["LIBRO_SYNC_TOKEN"] = "mi-clave-123"
        code_health_fail, _ = self._req("GET", "/api/health")
        self.assertEqual(code_health_fail, 401)

        code_health_ok, _ = self._req(
            "GET",
            "/api/health",
            headers={"X-Sync-Token": "mi-clave-123"},
        )
        self.assertEqual(code_health_ok, 200)

        code_resumen_fail, _ = self._req("GET", "/api/resumen")
        self.assertEqual(code_resumen_fail, 401)

        code_fail, _ = self._req("POST", "/api/sync", {
            "device_id": "celu-1",
            "last_server_seq": 0,
            "asientos": [],
        })
        self.assertEqual(code_fail, 401)

        code_ok, _ = self._req(
            "POST",
            "/api/sync",
            {"device_id": "celu-1", "last_server_seq": 0, "asientos": []},
            headers={"X-Sync-Token": "mi-clave-123"},
        )
        self.assertEqual(code_ok, 200)

    def test_validation_rejects_same_person(self) -> None:
        bad = {
            "id": "33333333-3333-4333-8333-333333333333",
            "fecha": "2026-12-19",
            "acreedor": "Maximo",
            "deudor": "maximo",
            "monto_centavos": 1000,
            "tipo": "prestamo",
            "concepto": "Error",
            "creado_por": "Maximo",
            "creado_at": "2026-12-19T01:00:00Z",
        }
        code, _ = self._req("POST", "/api/sync", {
            "device_id": "celu-1",
            "last_server_seq": 0,
            "asientos": [bad],
        })
        self.assertEqual(code, 422)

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
                        # Leer primeros 4 bytes (firma ZIP/APK: PK\x03\x04)
                        self.assertEqual(resp.read(4), b"PK\x03\x04")
            except urllib.error.HTTPError as err:
                code = err.code
                err.close()
                self.assertFalse(apk_exists)
                self.assertEqual(code, 404)


if __name__ == "__main__":
    unittest.main()
