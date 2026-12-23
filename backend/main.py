from __future__ import annotations

import hmac
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .database import (
    compute_resumen_pares,
    get_health_stats,
    init_db,
    list_asientos,
    sync_asientos,
)
from .models import AsientoOut, HealthResponse, ParSaldoOut, SyncRequest, SyncResponse


def verify_sync_token(x_sync_token: str | None = Header(default=None)) -> None:
    expected = os.getenv("LIBRO_SYNC_TOKEN", "").strip()
    if not expected:
        return
    if not x_sync_token or not hmac.compare_digest(x_sync_token.strip(), expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Clave de grupo inválida o faltante.",
        )


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(
    title="Libro Diario API",
    description="Servidor offline-first de sincronización DEBE y HABER",
    version="0.1.0",
    lifespan=lifespan,
)

# Necesario para Capacitor (https://localhost / http://localhost / capacitor://localhost)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


@app.get("/api/health", response_model=HealthResponse, dependencies=[Depends(verify_sync_token)])
def health() -> dict:
    return get_health_stats()


@app.post("/api/sync", response_model=SyncResponse, dependencies=[Depends(verify_sync_token)])
def sync_endpoint(payload: SyncRequest) -> dict:
    incoming = [item.model_dump() for item in payload.asientos]
    return sync_asientos(incoming=incoming, last_server_seq=payload.last_server_seq)


@app.get("/api/asientos", response_model=list[AsientoOut], dependencies=[Depends(verify_sync_token)])
def get_asientos(include_anulados: bool = True) -> list[dict]:
    return list_asientos(include_anulados=include_anulados)


@app.get("/api/resumen", response_model=list[ParSaldoOut], dependencies=[Depends(verify_sync_token)])
def get_resumen() -> list[dict]:
    return compute_resumen_pares()


# Descarga directa del APK compilado para facilitar instalación/actualización en Android
APK_PATH = Path(__file__).resolve().parent.parent / "dist" / "Libro-Diario.apk"


@app.api_route("/descargar-apk", methods=["GET", "HEAD"])
def download_apk() -> FileResponse:
    if not APK_PATH.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="APK no compilado todavía. Ejecutá ./scripts/build-apk.sh.",
        )
    return FileResponse(
        path=str(APK_PATH),
        media_type="application/vnd.android.package-archive",
        filename="Libro-Diario.apk",
    )


# Opcional: sirve también el frontend web local en la PC (http://localhost:8000)
WWW_DIR = Path(__file__).resolve().parent.parent / "app" / "www"
if WWW_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(WWW_DIR), html=True), name="frontend")
