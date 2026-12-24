from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from .database import (
    authenticate_user,
    compute_resumen_pares,
    create_user,
    delete_user,
    get_friend_state,
    get_health_stats,
    get_user_by_token,
    init_db,
    list_asientos,
    list_users,
    remove_friendship,
    respond_friend_request,
    revoke_session,
    send_friend_request,
    sync_asientos,
    update_user_password,
)
from .models import (
    AsientoOut,
    FriendRequestIn,
    FriendRespondIn,
    FriendStateOut,
    HealthResponse,
    LoginResponse,
    ParSaldoOut,
    PasswordUpdateIn,
    SyncRequest,
    SyncResponse,
    UserCredentialsIn,
    UserOut,
)

PROXY_HEADERS = (
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
    "tailscale-funnel-request",
    "tailscale-user-login",
)


def require_local_admin(request: Request) -> None:
    """
    El panel de administración solo es accesible localmente desde esta PC Linux
    (http://127.0.0.1:8000/admin o http://localhost:8000/admin).
    Rechaza cualquier petición remota o reenviada por Tailscale Serve/Funnel.
    """
    client_host = request.client.host if request.client else ""
    if client_host not in ("127.0.0.1", "::1", "localhost"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="El panel de administración solo está disponible desde la PC local.",
        )
    for h in PROXY_HEADERS:
        if request.headers.get(h):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Acceso remoto al panel de administración bloqueado.",
            )


def _extract_bearer_token(authorization: str | None) -> str:
    if not authorization:
        return ""
    parts = authorization.strip().split(None, 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return ""


def get_current_user(authorization: str | None = Header(default=None)) -> dict:
    token = _extract_bearer_token(authorization)
    user = get_user_by_token(token) if token else None
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Sesión inválida o expirada. Iniciá sesión nuevamente.",
        )
    return user


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(
    title="Libro Diario API",
    description="Servidor offline-first de sincronización DEBE y HABER con usuarios y amistades",
    version="0.2.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)

# --- Panel de Administración (solo PC local) ---

ADMIN_HTML_PATH = Path(__file__).resolve().parent / "admin.html"


@app.get("/admin", response_class=HTMLResponse, dependencies=[Depends(require_local_admin)])
def admin_panel() -> HTMLResponse:
    return HTMLResponse(ADMIN_HTML_PATH.read_text(encoding="utf-8"))


@app.get("/api/admin/users", response_model=list[UserOut], dependencies=[Depends(require_local_admin)])
def admin_list_users() -> list[dict]:
    return list_users()


@app.post(
    "/api/admin/users",
    response_model=UserOut,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_local_admin)],
)
def admin_create_user(payload: UserCredentialsIn) -> dict:
    try:
        user = create_user(payload.username, payload.password)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return {**user, "friends_count": 0}


@app.delete("/api/admin/users/{user_id}", dependencies=[Depends(require_local_admin)])
def admin_delete_user(user_id: int) -> dict:
    deleted = delete_user(user_id)
    if not deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Usuario no encontrado.")
    return {"ok": True}


@app.post("/api/admin/users/{user_id}/password", dependencies=[Depends(require_local_admin)])
def admin_change_password(user_id: int, payload: PasswordUpdateIn) -> dict:
    updated = update_user_password(user_id, payload.password)
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Usuario no encontrado.")
    return {"ok": True}


@app.get("/api/admin/asientos", response_model=list[AsientoOut], dependencies=[Depends(require_local_admin)])
def admin_list_asientos() -> list[dict]:
    return list_asientos(include_anulados=True)


# --- Autenticación ---


@app.post("/api/auth/login", response_model=LoginResponse)
def auth_login(payload: UserCredentialsIn) -> dict:
    result = authenticate_user(payload.username, payload.password)
    if not result:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Usuario o contraseña incorrectos.",
        )
    friend_state = get_friend_state(result["user"]["id"])
    return {
        "token": result["token"],
        "user": {**result["user"], "friends_count": len(friend_state["friends"])},
        **friend_state,
    }


@app.post("/api/auth/logout")
def auth_logout(
    _: dict = Depends(get_current_user),
    authorization: str | None = Header(default=None),
) -> dict:
    token = _extract_bearer_token(authorization)
    if token:
        revoke_session(token)
    return {"ok": True}


@app.get("/api/auth/me")
def auth_me(current_user: dict = Depends(get_current_user)) -> dict:
    friend_state = get_friend_state(current_user["id"])
    return {
        "user": {**current_user, "friends_count": len(friend_state["friends"])},
        **friend_state,
    }


# --- Amigos y Solicitudes ---


@app.get("/api/friends", response_model=FriendStateOut)
def get_friends(current_user: dict = Depends(get_current_user)) -> dict:
    return get_friend_state(current_user["id"])


@app.post("/api/friends/request")
def create_friend_request(
    payload: FriendRequestIn,
    current_user: dict = Depends(get_current_user),
) -> dict:
    try:
        res = send_friend_request(current_user["id"], payload.username)
    except LookupError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    return {**res, **get_friend_state(current_user["id"])}


@app.post("/api/friends/respond")
def respond_to_request(
    payload: FriendRespondIn,
    current_user: dict = Depends(get_current_user),
) -> dict:
    try:
        res = respond_friend_request(current_user["id"], payload.request_id, payload.action)
    except LookupError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    return {**res, **get_friend_state(current_user["id"])}


@app.delete("/api/friends/{username}")
def delete_friend(
    username: str,
    current_user: dict = Depends(get_current_user),
) -> dict:
    remove_friendship(current_user["id"], username)
    return {"ok": True, **get_friend_state(current_user["id"])}


# --- Health, Sync y Consultas (requieren usuario autenticado) ---


@app.get("/api/health", response_model=HealthResponse)
def health(current_user: dict = Depends(get_current_user)) -> dict:
    return get_health_stats(username=current_user["username"])


@app.post("/api/sync", response_model=SyncResponse)
def sync_endpoint(
    payload: SyncRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    incoming = [item.model_dump() for item in payload.asientos]
    return sync_asientos(
        incoming=incoming,
        last_server_seq=payload.last_server_seq,
        user=current_user,
    )


@app.get("/api/asientos", response_model=list[AsientoOut])
def get_asientos(
    include_anulados: bool = True,
    current_user: dict = Depends(get_current_user),
) -> list[dict]:
    return list_asientos(include_anulados=include_anulados, username=current_user["username"])


@app.get("/api/resumen", response_model=list[ParSaldoOut])
def get_resumen(current_user: dict = Depends(get_current_user)) -> list[dict]:
    return compute_resumen_pares(username=current_user["username"])


# Descarga directa del APK compilado (opcional)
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


# Sirve también el frontend web local en la PC (http://localhost:8000)
WWW_DIR = Path(__file__).resolve().parent.parent / "app" / "www"
if WWW_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(WWW_DIR), html=True), name="frontend")
