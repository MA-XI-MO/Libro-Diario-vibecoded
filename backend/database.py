from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

DEFAULT_DB_PATH = Path(__file__).resolve().parent / "libro_diario.db"
PBKDF2_ITERATIONS = 120_000


def get_db_path() -> Path:
    env_path = os.getenv("LIBRO_DB_PATH")
    return Path(env_path) if env_path else DEFAULT_DB_PATH


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, iter_str, salt_hex, hash_hex = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iterations = int(iter_str)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
    except (ValueError, TypeError):
        return False
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return hmac.compare_digest(dk, expected)


@contextmanager
def get_connection(db_path: Path | None = None) -> Iterator[sqlite3.Connection]:
    path = db_path or get_db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=10.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        yield conn
    finally:
        conn.close()


def init_db(db_path: Path | None = None) -> None:
    with get_connection(db_path) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            INSERT OR IGNORE INTO meta (key, value) VALUES ('server_seq', '0');

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

            CREATE TABLE IF NOT EXISTS friendships (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                CHECK (requester_id != addressee_id)
            );

            CREATE INDEX IF NOT EXISTS idx_friendships_req ON friendships(requester_id);
            CREATE INDEX IF NOT EXISTS idx_friendships_add ON friendships(addressee_id);

            CREATE TABLE IF NOT EXISTS asientos (
                id TEXT PRIMARY KEY,
                fecha TEXT NOT NULL,
                acreedor TEXT NOT NULL,
                deudor TEXT NOT NULL,
                monto_centavos INTEGER NOT NULL CHECK (monto_centavos > 0),
                tipo TEXT NOT NULL CHECK (tipo IN ('prestamo', 'pago')),
                concepto TEXT NOT NULL DEFAULT '',
                creado_por TEXT NOT NULL,
                creado_at TEXT NOT NULL,
                anulado INTEGER NOT NULL DEFAULT 0 CHECK (anulado IN (0, 1)),
                anulado_at TEXT,
                anulado_por TEXT,
                completado INTEGER NOT NULL DEFAULT 0 CHECK (completado IN (0, 1)),
                completado_at TEXT,
                estado_updated_at TEXT,
                server_seq INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_asientos_server_seq ON asientos(server_seq);
            CREATE INDEX IF NOT EXISTS idx_asientos_fecha ON asientos(fecha);
            """
        )
        # Migración segura si la tabla asientos ya existía sin columnas de completado
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(asientos)").fetchall()}
        if "completado" not in cols:
            conn.execute("ALTER TABLE asientos ADD COLUMN completado INTEGER NOT NULL DEFAULT 0")
        if "completado_at" not in cols:
            conn.execute("ALTER TABLE asientos ADD COLUMN completado_at TEXT")
        if "estado_updated_at" not in cols:
            conn.execute("ALTER TABLE asientos ADD COLUMN estado_updated_at TEXT")
        conn.commit()


# --- Usuarios y Sesiones ---


def create_user(username: str, password: str, db_path: Path | None = None) -> dict[str, Any]:
    clean_name = " ".join(username.strip().split())
    now = utc_now_iso()
    pw_hash = hash_password(password)
    with get_connection(db_path) as conn:
        try:
            cur = conn.execute(
                "INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)",
                (clean_name, pw_hash, now),
            )
            conn.commit()
            user_id = cur.lastrowid
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"El usuario '{clean_name}' ya existe.") from exc
    return {"id": user_id, "username": clean_name, "created_at": now}


def list_users(db_path: Path | None = None) -> list[dict[str, Any]]:
    with get_connection(db_path) as conn:
        rows = conn.execute(
            """
            SELECT u.id, u.username, u.created_at,
                   (
                     SELECT COUNT(*) FROM friendships f
                     WHERE f.status = 'accepted'
                       AND (f.requester_id = u.id OR f.addressee_id = u.id)
                   ) AS friends_count
            FROM users u
            ORDER BY u.username COLLATE NOCASE ASC
            """
        ).fetchall()
    return [
        {
            "id": r["id"],
            "username": r["username"],
            "created_at": r["created_at"],
            "friends_count": r["friends_count"],
        }
        for r in rows
    ]


def delete_user(user_id: int, db_path: Path | None = None) -> bool:
    with get_connection(db_path) as conn:
        cur = conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        conn.commit()
        return cur.rowcount > 0


def update_user_password(user_id: int, new_password: str, db_path: Path | None = None) -> bool:
    pw_hash = hash_password(new_password)
    with get_connection(db_path) as conn:
        cur = conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (pw_hash, user_id),
        )
        # Revocar sesiones activas tras cambio de contraseña
        if cur.rowcount > 0:
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        conn.commit()
        return cur.rowcount > 0


def authenticate_user(username: str, password: str, db_path: Path | None = None) -> dict[str, Any] | None:
    clean_name = " ".join(username.strip().split())
    with get_connection(db_path) as conn:
        row = conn.execute(
            "SELECT id, username, password_hash, created_at FROM users WHERE username = ? COLLATE NOCASE",
            (clean_name,),
        ).fetchone()
        if not row or not verify_password(password, row["password_hash"]):
            return None
        token = secrets.token_urlsafe(32)
        conn.execute(
            "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
            (token, row["id"], utc_now_iso()),
        )
        conn.commit()
    return {
        "token": token,
        "user": {
            "id": row["id"],
            "username": row["username"],
            "created_at": row["created_at"],
        },
    }


def get_user_by_token(token: str, db_path: Path | None = None) -> dict[str, Any] | None:
    if not token:
        return None
    with get_connection(db_path) as conn:
        row = conn.execute(
            """
            SELECT u.id, u.username, u.created_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token = ?
            """,
            (token,),
        ).fetchone()
    if not row:
        return None
    return {"id": row["id"], "username": row["username"], "created_at": row["created_at"]}


def revoke_session(token: str, db_path: Path | None = None) -> None:
    with get_connection(db_path) as conn:
        conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
        conn.commit()


# --- Amistades y Solicitudes ---


def get_friend_state(user_id: int, db_path: Path | None = None) -> dict[str, Any]:
    with get_connection(db_path) as conn:
        friends_rows = conn.execute(
            """
            SELECT u.id, u.username
            FROM friendships f
            JOIN users u ON u.id = CASE
                WHEN f.requester_id = ? THEN f.addressee_id
                ELSE f.requester_id
            END
            WHERE f.status = 'accepted'
              AND (f.requester_id = ? OR f.addressee_id = ?)
            ORDER BY u.username COLLATE NOCASE ASC
            """,
            (user_id, user_id, user_id),
        ).fetchall()

        incoming_rows = conn.execute(
            """
            SELECT f.id AS request_id, u.id AS user_id, u.username, f.created_at
            FROM friendships f
            JOIN users u ON u.id = f.requester_id
            WHERE f.status = 'pending' AND f.addressee_id = ?
            ORDER BY f.created_at DESC
            """,
            (user_id,),
        ).fetchall()

        outgoing_rows = conn.execute(
            """
            SELECT f.id AS request_id, u.id AS user_id, u.username, f.created_at
            FROM friendships f
            JOIN users u ON u.id = f.addressee_id
            WHERE f.status = 'pending' AND f.requester_id = ?
            ORDER BY f.created_at DESC
            """,
            (user_id,),
        ).fetchall()

        available_rows = conn.execute(
            """
            SELECT u.id, u.username
            FROM users u
            WHERE u.id != ?
              AND NOT EXISTS (
                SELECT 1 FROM friendships f
                WHERE (f.requester_id = ? AND f.addressee_id = u.id)
                   OR (f.requester_id = u.id AND f.addressee_id = ?)
              )
            ORDER BY u.username COLLATE NOCASE ASC
            """,
            (user_id, user_id, user_id),
        ).fetchall()

    return {
        "friends": [r["username"] for r in friends_rows],
        "incoming_requests": [
            {
                "request_id": r["request_id"],
                "username": r["username"],
                "created_at": r["created_at"],
            }
            for r in incoming_rows
        ],
        "outgoing_requests": [
            {
                "request_id": r["request_id"],
                "username": r["username"],
                "created_at": r["created_at"],
            }
            for r in outgoing_rows
        ],
        "available_users": [r["username"] for r in available_rows],
    }


def send_friend_request(
    requester_id: int,
    target_username: str,
    db_path: Path | None = None,
) -> dict[str, Any]:
    clean_target = " ".join(target_username.strip().split())
    now = utc_now_iso()

    with get_connection(db_path) as conn:
        target = conn.execute(
            "SELECT id, username FROM users WHERE username = ? COLLATE NOCASE",
            (clean_target,),
        ).fetchone()
        if not target:
            raise LookupError(f"No existe el usuario '{clean_target}'.")
        target_id = target["id"]
        if target_id == requester_id:
            raise ValueError("No podés enviarte una solicitud de amistad a vos mismo.")

        existing = conn.execute(
            """
            SELECT id, requester_id, addressee_id, status
            FROM friendships
            WHERE (requester_id = ? AND addressee_id = ?)
               OR (requester_id = ? AND addressee_id = ?)
            """,
            (requester_id, target_id, target_id, requester_id),
        ).fetchone()

        if existing:
            if existing["status"] == "accepted":
                return {"status": "already_friends", "username": target["username"]}
            # Si el otro ya nos había enviado solicitud, se acepta automáticamente
            if existing["requester_id"] == target_id and existing["addressee_id"] == requester_id:
                conn.execute(
                    "UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?",
                    (now, existing["id"]),
                )
                conn.commit()
                return {"status": "accepted", "username": target["username"]}
            return {"status": "already_pending", "username": target["username"]}

        conn.execute(
            """
            INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
            VALUES (?, ?, 'pending', ?, ?)
            """,
            (requester_id, target_id, now, now),
        )
        conn.commit()
        return {"status": "pending", "username": target["username"]}


def respond_friend_request(
    user_id: int,
    request_id: int,
    action: str,
    db_path: Path | None = None,
) -> dict[str, Any]:
    now = utc_now_iso()
    with get_connection(db_path) as conn:
        row = conn.execute(
            """
            SELECT f.id, f.requester_id, f.addressee_id, f.status, u.username AS requester_name
            FROM friendships f
            JOIN users u ON u.id = f.requester_id
            WHERE f.id = ? AND f.addressee_id = ? AND f.status = 'pending'
            """,
            (request_id, user_id),
        ).fetchone()
        if not row:
            raise LookupError("Solicitud no encontrada.")

        if action == "accept":
            conn.execute(
                "UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?",
                (now, request_id),
            )
            conn.commit()
            return {"status": "accepted", "username": row["requester_name"]}

        conn.execute("DELETE FROM friendships WHERE id = ?", (request_id,))
        conn.commit()
        return {"status": "rejected", "username": row["requester_name"]}


def remove_friendship(
    user_id: int,
    other_username: str,
    db_path: Path | None = None,
) -> bool:
    clean_other = " ".join(other_username.strip().split())
    with get_connection(db_path) as conn:
        target = conn.execute(
            "SELECT id FROM users WHERE username = ? COLLATE NOCASE",
            (clean_other,),
        ).fetchone()
        if not target:
            return False
        cur = conn.execute(
            """
            DELETE FROM friendships
            WHERE (requester_id = ? AND addressee_id = ?)
               OR (requester_id = ? AND addressee_id = ?)
            """,
            (user_id, target["id"], target["id"], user_id),
        )
        conn.commit()
        return cur.rowcount > 0


# --- Asientos y Sync ---


def _next_seq(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT value FROM meta WHERE key = 'server_seq'").fetchone()
    current = int(row["value"]) if row else 0
    nxt = current + 1
    conn.execute("UPDATE meta SET value = ? WHERE key = 'server_seq'", (str(nxt),))
    return nxt


def _current_seq(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT value FROM meta WHERE key = 'server_seq'").fetchone()
    return int(row["value"]) if row else 0


def _purge_expired_completed(conn: sqlite3.Connection) -> None:
    """Elimina automáticamente asientos completados hace más de 24 horas."""
    cutoff = (datetime.now(timezone.utc) - timedelta(hours=24)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    conn.execute(
        """
        DELETE FROM asientos
        WHERE completado = 1
          AND completado_at IS NOT NULL
          AND completado_at <= ?
        """,
        (cutoff,),
    )


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "fecha": row["fecha"],
        "acreedor": row["acreedor"],
        "deudor": row["deudor"],
        "monto_centavos": row["monto_centavos"],
        "tipo": row["tipo"],
        "concepto": row["concepto"],
        "creado_por": row["creado_por"],
        "creado_at": row["creado_at"],
        "anulado": bool(row["anulado"]),
        "anulado_at": row["anulado_at"],
        "anulado_por": row["anulado_por"],
        "completado": bool(row["completado"]),
        "completado_at": row["completado_at"],
        "estado_updated_at": row["estado_updated_at"],
        "server_seq": row["server_seq"],
    }


def sync_asientos(
    incoming: list[dict[str, Any]],
    last_server_seq: int,
    user: dict[str, Any] | None = None,
    db_path: Path | None = None,
) -> dict[str, Any]:
    """
    Aplica los asientos entrantes de forma idempotente (insert-only + anulación monotónica)
    y devuelve todos los cambios del usuario con server_seq > last_server_seq,
    junto con el estado actualizado de amigos/solicitudes.
    """
    aceptados: list[str] = []
    rechazados: list[dict[str, str]] = []

    username_canon = user["username"] if user else None
    username_lower = username_canon.lower() if username_canon else None

    friend_state: dict[str, Any] = {
        "friends": [],
        "incoming_requests": [],
        "outgoing_requests": [],
        "available_users": [],
    }
    friends_lower_map: dict[str, str] = {}

    if user:
        friend_state = get_friend_state(user["id"], db_path=db_path)
        friends_lower_map = {name.lower(): name for name in friend_state["friends"]}

    with get_connection(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            _purge_expired_completed(conn)

            for item in incoming:
                asiento_id = item["id"]
                existing = conn.execute(
                    "SELECT id, acreedor, deudor, anulado, completado, estado_updated_at FROM asientos WHERE id = ?",
                    (asiento_id,),
                ).fetchone()

                if existing is None:
                    acreedor = item["acreedor"]
                    deudor = item["deudor"]
                    creado_por = item["creado_por"]

                    if username_canon and username_lower:
                        ac_l = acreedor.lower()
                        de_l = deudor.lower()
                        if ac_l != username_lower and de_l != username_lower:
                            rechazados.append({"id": asiento_id, "reason": "El asiento debe involucrarte."})
                            continue
                        other_l = de_l if ac_l == username_lower else ac_l
                        if other_l not in friends_lower_map:
                            rechazados.append({"id": asiento_id, "reason": "Solo podés cargar asientos con tus amigos."})
                            continue
                        # Normalizar nombres al username canónico del servidor
                        if ac_l == username_lower:
                            acreedor = username_canon
                            deudor = friends_lower_map[other_l]
                        else:
                            deudor = username_canon
                            acreedor = friends_lower_map[other_l]
                        creado_por = username_canon

                    seq = _next_seq(conn)
                    anulado_int = 1 if item.get("anulado") else 0
                    anulado_at = item.get("anulado_at") or (utc_now_iso() if anulado_int else None)
                    anulado_por = (username_canon or item.get("anulado_por")) if anulado_int else None
                    completado_int = 1 if item.get("completado") else 0
                    completado_at = item.get("completado_at") or (utc_now_iso() if completado_int else None)
                    estado_updated_at = item.get("estado_updated_at") or completado_at or item["creado_at"]
                    conn.execute(
                        """
                        INSERT INTO asientos (
                            id, fecha, acreedor, deudor, monto_centavos, tipo,
                            concepto, creado_por, creado_at, anulado, anulado_at,
                            anulado_por, completado, completado_at, estado_updated_at, server_seq
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            asiento_id,
                            item["fecha"],
                            acreedor,
                            deudor,
                            item["monto_centavos"],
                            item["tipo"],
                            item.get("concepto", ""),
                            creado_por,
                            item["creado_at"],
                            anulado_int,
                            anulado_at,
                            anulado_por,
                            completado_int,
                            completado_at,
                            estado_updated_at,
                            seq,
                        ),
                    )
                else:
                    if username_lower:
                        participates = (
                            existing["acreedor"].lower() == username_lower
                            or existing["deudor"].lower() == username_lower
                        )
                        if not participates:
                            rechazados.append({"id": asiento_id, "reason": "No participás en este asiento."})
                            continue

                    updated = False
                    new_anulado = existing["anulado"]
                    new_anulado_at = None
                    new_anulado_por = None
                    if existing["anulado"] == 0 and item.get("anulado"):
                        new_anulado = 1
                        new_anulado_at = item.get("anulado_at") or utc_now_iso()
                        new_anulado_por = username_canon or item.get("anulado_por") or item.get("creado_por")
                        updated = True

                    incoming_comp = 1 if item.get("completado") else 0
                    incoming_upd = item.get("estado_updated_at") or ""
                    existing_upd = existing["estado_updated_at"] or ""
                    comp_changed = incoming_comp != existing["completado"] and incoming_upd > existing_upd

                    if updated or comp_changed:
                        seq = _next_seq(conn)
                        if updated:
                            conn.execute(
                                """
                                UPDATE asientos
                                SET anulado = ?, anulado_at = ?, anulado_por = ?, server_seq = ?
                                WHERE id = ?
                                """,
                                (new_anulado, new_anulado_at, new_anulado_por, seq, asiento_id),
                            )
                        if comp_changed:
                            new_comp_at = (item.get("completado_at") or utc_now_iso()) if incoming_comp else None
                            conn.execute(
                                """
                                UPDATE asientos
                                SET completado = ?, completado_at = ?, estado_updated_at = ?, server_seq = ?
                                WHERE id = ?
                                """,
                                (incoming_comp, new_comp_at, incoming_upd, seq, asiento_id),
                            )

                aceptados.append(asiento_id)

            _purge_expired_completed(conn)

            if username_canon:
                rows = conn.execute(
                    """
                    SELECT * FROM asientos
                    WHERE server_seq > ?
                      AND (acreedor = ? COLLATE NOCASE OR deudor = ? COLLATE NOCASE)
                    ORDER BY server_seq ASC
                    """,
                    (last_server_seq, username_canon, username_canon),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM asientos
                    WHERE server_seq > ?
                    ORDER BY server_seq ASC
                    """,
                    (last_server_seq,),
                ).fetchall()

            server_seq = _current_seq(conn)
            conn.commit()
        except Exception:
            conn.rollback()
            raise

    return {
        "server_seq": server_seq,
        "aceptados": aceptados,
        "rechazados": rechazados,
        "cambios": [_row_to_dict(r) for r in rows],
        "server_time": utc_now_iso(),
        **friend_state,
    }


def list_asientos(
    include_anulados: bool = True,
    username: str | None = None,
    db_path: Path | None = None,
) -> list[dict[str, Any]]:
    with get_connection(db_path) as conn:
        _purge_expired_completed(conn)
        conn.commit()
        clauses: list[str] = []
        params: list[Any] = []
        if not include_anulados:
            clauses.append("anulado = 0")
            clauses.append("completado = 0")
        if username:
            clauses.append("(acreedor = ? COLLATE NOCASE OR deudor = ? COLLATE NOCASE)")
            params.extend([username, username])
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = conn.execute(
            f"SELECT * FROM asientos {where_sql} ORDER BY fecha DESC, creado_at DESC",
            params,
        ).fetchall()
    return [_row_to_dict(r) for r in rows]


def get_health_stats(username: str | None = None, db_path: Path | None = None) -> dict[str, Any]:
    with get_connection(db_path) as conn:
        if username:
            total = conn.execute(
                "SELECT COUNT(*) AS c FROM asientos WHERE acreedor = ? COLLATE NOCASE OR deudor = ? COLLATE NOCASE",
                (username, username),
            ).fetchone()["c"]
            activos = conn.execute(
                "SELECT COUNT(*) AS c FROM asientos WHERE anulado = 0 AND (acreedor = ? COLLATE NOCASE OR deudor = ? COLLATE NOCASE)",
                (username, username),
            ).fetchone()["c"]
        else:
            total = conn.execute("SELECT COUNT(*) AS c FROM asientos").fetchone()["c"]
            activos = conn.execute("SELECT COUNT(*) AS c FROM asientos WHERE anulado = 0").fetchone()["c"]
        seq = _current_seq(conn)
    return {
        "status": "ok",
        "username": username,
        "asientos_total": total,
        "asientos_activos": activos,
        "server_seq": seq,
        "server_time": utc_now_iso(),
    }


def compute_resumen_pares(username: str | None = None, db_path: Path | None = None) -> list[dict[str, Any]]:
    """
    Calcula el saldo neto entre cada par de personas (solo asientos activos).
    """
    asientos = list_asientos(include_anulados=False, username=username, db_path=db_path)
    pares: dict[tuple[str, str], int] = {}
    display_names: dict[str, str] = {}

    for a in asientos:
        ac_raw = a["acreedor"]
        de_raw = a["deudor"]
        ac_key = ac_raw.lower()
        de_key = de_raw.lower()
        if ac_key not in display_names or (display_names[ac_key].islower() and not ac_raw.islower()):
            display_names[ac_key] = ac_raw
        if de_key not in display_names or (display_names[de_key].islower() and not de_raw.islower()):
            display_names[de_key] = de_raw

        p1, p2 = sorted([ac_key, de_key])
        key = (p1, p2)
        delta = a["monto_centavos"] if ac_key == p1 else -a["monto_centavos"]
        pares[key] = pares.get(key, 0) + delta

    resultado: list[dict[str, Any]] = []
    for (p1, p2), neto in sorted(pares.items()):
        if neto > 0:
            resultado.append({
                "deudor": display_names[p2],
                "acreedor": display_names[p1],
                "monto_centavos": neto,
            })
        elif neto < 0:
            resultado.append({
                "deudor": display_names[p1],
                "acreedor": display_names[p2],
                "monto_centavos": -neto,
            })
    return resultado
