from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

DEFAULT_DB_PATH = Path(__file__).resolve().parent / "libro_diario.db"


def get_db_path() -> Path:
    env_path = os.getenv("LIBRO_DB_PATH")
    return Path(env_path) if env_path else DEFAULT_DB_PATH


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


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
                server_seq INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_asientos_server_seq ON asientos(server_seq);
            CREATE INDEX IF NOT EXISTS idx_asientos_fecha ON asientos(fecha);
            """
        )
        conn.commit()


def _next_seq(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT value FROM meta WHERE key = 'server_seq'").fetchone()
    current = int(row["value"]) if row else 0
    nxt = current + 1
    conn.execute("UPDATE meta SET value = ? WHERE key = 'server_seq'", (str(nxt),))
    return nxt


def _current_seq(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT value FROM meta WHERE key = 'server_seq'").fetchone()
    return int(row["value"]) if row else 0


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
        "server_seq": row["server_seq"],
    }


def sync_asientos(
    incoming: list[dict[str, Any]],
    last_server_seq: int,
    db_path: Path | None = None,
) -> dict[str, Any]:
    """
    Aplica los asientos entrantes de forma idempotente (insert-only + anulación monotónica)
    y devuelve todos los cambios con server_seq > last_server_seq.
    """
    aceptados: list[str] = []

    with get_connection(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            for item in incoming:
                asiento_id = item["id"]
                existing = conn.execute(
                    "SELECT id, anulado FROM asientos WHERE id = ?",
                    (asiento_id,),
                ).fetchone()

                if existing is None:
                    seq = _next_seq(conn)
                    anulado_int = 1 if item.get("anulado") else 0
                    anulado_at = item.get("anulado_at") or (utc_now_iso() if anulado_int else None)
                    anulado_por = item.get("anulado_por") if anulado_int else None
                    conn.execute(
                        """
                        INSERT INTO asientos (
                            id, fecha, acreedor, deudor, monto_centavos, tipo,
                            concepto, creado_por, creado_at, anulado, anulado_at,
                            anulado_por, server_seq
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            asiento_id,
                            item["fecha"],
                            item["acreedor"],
                            item["deudor"],
                            item["monto_centavos"],
                            item["tipo"],
                            item.get("concepto", ""),
                            item["creado_por"],
                            item["creado_at"],
                            anulado_int,
                            anulado_at,
                            anulado_por,
                            seq,
                        ),
                    )
                else:
                    # Regla monotónica: un asiento activo puede pasar a anulado=1, nunca al revés.
                    if existing["anulado"] == 0 and item.get("anulado"):
                        seq = _next_seq(conn)
                        conn.execute(
                            """
                            UPDATE asientos
                            SET anulado = 1,
                                anulado_at = ?,
                                anulado_por = ?,
                                server_seq = ?
                            WHERE id = ?
                            """,
                            (
                                item.get("anulado_at") or utc_now_iso(),
                                item.get("anulado_por") or item.get("creado_por"),
                                seq,
                                asiento_id,
                            ),
                        )

                aceptados.append(asiento_id)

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
        "cambios": [_row_to_dict(r) for r in rows],
        "server_time": utc_now_iso(),
    }


def list_asientos(include_anulados: bool = True, db_path: Path | None = None) -> list[dict[str, Any]]:
    with get_connection(db_path) as conn:
        if include_anulados:
            rows = conn.execute(
                "SELECT * FROM asientos ORDER BY fecha DESC, creado_at DESC"
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM asientos WHERE anulado = 0 ORDER BY fecha DESC, creado_at DESC"
            ).fetchall()
    return [_row_to_dict(r) for r in rows]


def get_health_stats(db_path: Path | None = None) -> dict[str, Any]:
    with get_connection(db_path) as conn:
        total = conn.execute("SELECT COUNT(*) AS c FROM asientos").fetchone()["c"]
        activos = conn.execute("SELECT COUNT(*) AS c FROM asientos WHERE anulado = 0").fetchone()["c"]
        seq = _current_seq(conn)
    return {
        "status": "ok",
        "asientos_total": total,
        "asientos_activos": activos,
        "server_seq": seq,
        "server_time": utc_now_iso(),
    }


def compute_resumen_pares(db_path: Path | None = None) -> list[dict[str, Any]]:
    """
    Calcula el saldo neto entre cada par de personas (solo asientos activos).
    Agrupa nombres sin distinguir mayúsculas/minúsculas.
    Devuelve lista de deudas netas: {"deudor": X, "acreedor": Y, "monto_centavos": Z}.
    """
    asientos = list_asientos(include_anulados=False, db_path=db_path)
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
        # Positivo significa que p2 le debe a p1 (p1 es acreedor)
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
