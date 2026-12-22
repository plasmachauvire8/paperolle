"""Application web : comptes, identités et relais des tâches PDF.

Aucun document n'est conservé : le résultat est supprimé dès qu'il est envoyé.
"""
import hmac
import ipaddress
import json
import re
import secrets
import sys
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote, unquote

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from . import __version__
from .config import Settings
from .runner import JobError, Runner
from .store import Store, StoreError

STATIC = Path(__file__).parent / "static"
OPERATIONS = {"convert", "merge", "split", "compress", "edit"}
CSP = ("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; "
       "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data: blob:; "
       "connect-src 'self' blob: data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")


# --- Données reçues --------------------------------------------------------
class Credentials(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(max_length=256)


class NewAccount(BaseModel):
    username: str = Field(pattern=r"^[A-Za-z0-9._@+-]{2,64}$")
    password: str = Field(min_length=12, max_length=256)


class Setup(NewAccount):
    code: str = Field(max_length=64)


class NewUser(NewAccount):
    is_admin: bool = False


class UserChange(BaseModel):
    password: str | None = Field(None, min_length=12, max_length=256)
    is_admin: bool | None = None
    disabled: bool | None = None


class PasswordChange(BaseModel):
    current: str = Field(max_length=256)
    password: str = Field(min_length=12, max_length=256)


class IdentityField(BaseModel):
    label: str = Field(max_length=60)
    value: str = Field(max_length=1000)


class Identity(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    kind: str = Field(pattern="^(person|company)$")
    fields: list[IdentityField] = Field(max_length=40)


# --- Protections -----------------------------------------------------------
class RateLimit:
    """Fenêtre glissante en mémoire (un seul processus web)."""

    def __init__(self, count: int, seconds: int):
        self.count, self.seconds = count, seconds
        self.hits: dict[str, deque] = defaultdict(deque)

    def full(self, key: str) -> bool:
        now = time.monotonic()
        if len(self.hits) > 10000:
            self.hits = defaultdict(deque, {k: v for k, v in self.hits.items() if v and v[-1] > now - self.seconds})
        hits = self.hits[key]
        while hits and hits[0] <= now - self.seconds:
            hits.popleft()
        return len(hits) >= self.count

    def add(self, key: str) -> None:
        self.hits[key].append(time.monotonic())


class Guard:
    """En-têtes de sécurité, protection CSRF et taille maximale des envois."""

    def __init__(self, app, upload: int, secure: bool):
        self.app, self.upload, self.secure = app, upload, secure

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path, headers = scope["path"], dict(scope["headers"])

        async def reply(message):
            if message["type"] == "http.response.start":
                extra = {
                    "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff",
                    "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex",
                    "Cache-Control": "no-store" if path.startswith("/api/") else "no-cache",
                }
                if self.secure:
                    extra["Strict-Transport-Security"] = "max-age=31536000"
                message["headers"] = [*message.get("headers", []),
                                      *((k.lower().encode(), v.encode()) for k, v in extra.items())]
            await send(message)

        async def refuse(status, text):
            await JSONResponse({"error": text}, status)(scope, receive, reply)

        # Un formulaire d'un autre site ne peut pas poser cet en-tête : protection CSRF.
        if scope["method"] not in ("GET", "HEAD") and headers.get(b"x-requested-with") != b"paperolle":
            return await refuse(403, "Requête refusée.")
        big = path.startswith("/api/tools/") or path.endswith("/images")
        limit = self.upload + 5 * 1024 * 1024 if big else 256 * 1024
        length = headers.get(b"content-length", b"0")
        if length.isdigit() and int(length) > limit:
            return await refuse(413, "Envoi trop volumineux.")
        seen = 0

        async def counted():
            # Compte aussi les envois sans Content-Length.
            nonlocal seen
            message = await receive()
            seen += len(message.get("body", b""))
            if seen > limit:
                raise HTTPException(413, "Envoi trop volumineux.")
            return message
        await self.app(scope, counted, reply)


def client_key(request: Request) -> str:
    host = request.client.host if request.client else "?"
    try:
        ip = ipaddress.ip_address(host)
        # Un abonné IPv6 dispose d'un /64 entier.
        return str(ipaddress.ip_network(f"{ip}/64", strict=False)) if ip.version == 6 else str(ip)
    except ValueError:
        return host


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    store = Store(settings.data_dir, settings.secret_key, settings.session_days)
    runner = Runner(settings)
    cookie = "__Host-session" if settings.cookie_secure else "session"
    by_ip, by_account = RateLimit(30, 900), RateLimit(8, 900)
    registrations, jobs = RateLimit(5, 3600), RateLimit(settings.jobs_per_hour, 3600)
    setup_code = "" if store.has_users() else secrets.token_hex(6)
    if setup_code:
        print(f"\n  Première installation : code = {setup_code}\n", file=sys.stderr, flush=True)

    worker = httpx.AsyncClient(
        transport=httpx.AsyncHTTPTransport(uds=settings.worker_socket), base_url="http://worker",
        timeout=httpx.Timeout(settings.job_timeout + 90, connect=5),
    ) if settings.worker_socket else None

    @asynccontextmanager
    async def lifespan(_):
        yield
        if worker:
            await worker.aclose()

    app = FastAPI(title=settings.app_name, docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    app.add_middleware(Guard, upload=settings.max_upload, secure=settings.cookie_secure)

    @app.exception_handler(HTTPException)
    async def http_error(_, e: HTTPException):
        return JSONResponse({"error": e.detail}, e.status_code)

    @app.exception_handler(StoreError)
    async def store_error(_, e: StoreError):
        return JSONResponse({"error": str(e)}, 400)

    @app.exception_handler(RequestValidationError)
    async def invalid(_, e: RequestValidationError):
        fields = {err["loc"][-1] for err in e.errors()}
        if "password" in fields:
            text = "Mot de passe : 12 caractères minimum."
        elif "username" in fields:
            text = "Nom d'utilisateur : 2 à 64 caractères, lettres, chiffres et . _ @ + -"
        else:
            text = "Données invalides."
        return JSONResponse({"error": text}, 422)

    # --- Session ---
    def logged_in(request: Request) -> dict:
        user = store.session_user(request.cookies.get(cookie, ""))
        if not user:
            raise HTTPException(401, "Connexion requise.")
        return user

    def current_user(user: dict = Depends(logged_in)) -> dict:
        if user["must_change"]:
            raise HTTPException(403, "Choisissez d'abord votre mot de passe.")
        return user

    def admin(user: dict = Depends(current_user)) -> dict:
        if not user["is_admin"]:
            raise HTTPException(403, "Réservé aux administrateurs.")
        return user

    def start_session(response: Response, user_id: int) -> dict:
        response.set_cookie(cookie, store.open_session(user_id), max_age=store.session_seconds,
                            httponly=True, secure=settings.cookie_secure, samesite="strict", path="/")
        return {"ok": True}

    def check_login(request: Request, username: str, password: str) -> dict:
        ip = client_key(request)
        account = f"{ip}|{username.lower()}"
        if by_ip.full(ip) or by_account.full(account):
            raise HTTPException(429, "Trop d'essais. Réessayez dans 15 minutes.")
        user = store.check_password(username, password)
        if not user:
            by_ip.add(ip)
            by_account.add(account)
            raise HTTPException(403, "Identifiant ou mot de passe incorrect.")
        return user

    @app.get("/api/state")
    def state(request: Request):
        user = store.session_user(request.cookies.get(cookie, ""))
        return {"app": settings.app_name, "version": __version__, "source": settings.source_url,
                "setup": not store.has_users(), "registration": settings.allow_registration,
                "max_upload_mb": settings.max_upload_mb, "max_files": settings.max_files,
                "user": user and {"id": user["id"], "username": user["username"], "admin": bool(user["is_admin"]),
                                  "must_change": bool(user["must_change"])}}

    @app.post("/api/setup")
    def setup(body: Setup, request: Request, response: Response):
        ip = client_key(request)
        if by_ip.full(ip):
            raise HTTPException(429, "Trop d'essais. Réessayez dans 15 minutes.")
        if not setup_code or not hmac.compare_digest(body.code.strip().encode(), setup_code.encode()):
            by_ip.add(ip)
            raise HTTPException(403, "Code d'installation incorrect (voir les journaux du serveur).")
        return start_session(response, store.create_user(body.username, body.password, True, first=True))

    @app.post("/api/login")
    def login(body: Credentials, request: Request, response: Response):
        return start_session(response, check_login(request, body.username, body.password)["id"])

    @app.post("/api/register")
    def register(body: NewAccount, request: Request, response: Response):
        if not settings.allow_registration or not store.has_users():
            raise HTTPException(403, "Les inscriptions sont fermées.")
        ip = client_key(request)
        if registrations.full(ip):
            raise HTTPException(429, "Trop d'inscriptions depuis cette adresse.")
        registrations.add(ip)
        return start_session(response, store.create_user(body.username, body.password))

    @app.post("/api/logout")
    def logout(request: Request, response: Response):
        store.close_session(request.cookies.get(cookie, ""))
        response.delete_cookie(cookie, path="/", secure=settings.cookie_secure, httponly=True, samesite="strict")
        return {"ok": True}

    @app.post("/api/password")
    def change_password(body: PasswordChange, request: Request, response: Response, user=Depends(logged_in)):
        check_login(request, user["username"], body.current)
        if body.password == body.current:
            raise HTTPException(400, "Choisissez un mot de passe différent.")
        store.update_user(user["id"], password=body.password)  # ferme aussi les autres sessions
        return start_session(response, user["id"])

    # --- Administration ---
    @app.get("/api/users")
    def users(_=Depends(admin)):
        return store.list_users()

    @app.post("/api/users")
    def add_user(body: NewUser, _=Depends(admin)):
        return {"id": store.create_user(body.username, body.password, body.is_admin, must_change=True)}

    @app.patch("/api/users/{user_id}")
    def change_user(user_id: int, body: UserChange, _=Depends(admin)):
        # Mot de passe provisoire : la personne devra choisir le sien.
        store.update_user(user_id, password=body.password, must_change=True,
                          is_admin=body.is_admin, disabled=body.disabled)
        return {"ok": True}

    @app.post("/api/users/{user_id}/logout")
    def logout_user(user_id: int, _=Depends(admin)):
        store.close_sessions(user_id)
        return {"ok": True}

    @app.delete("/api/users/{user_id}")
    def remove_user(user_id: int, _=Depends(admin)):
        store.delete_user(user_id)
        return {"ok": True}

    # --- Identités ---
    @app.get("/api/identities")
    def identities(user=Depends(current_user)):
        return store.list_identities(user["id"])

    @app.post("/api/identities")
    def add_identity(body: Identity, user=Depends(current_user)):
        return {"id": store.save_identity(user["id"], body.model_dump())}

    @app.put("/api/identities/{identity_id}")
    def change_identity(identity_id: int, body: Identity, user=Depends(current_user)):
        return {"id": store.save_identity(user["id"], body.model_dump(), identity_id)}

    @app.delete("/api/identities/{identity_id}")
    def remove_identity(identity_id: int, user=Depends(current_user)):
        store.delete_identity(user["id"], identity_id)
        return {"ok": True}

    @app.post("/api/identities/{identity_id}/images")
    async def add_image(identity_id: int, request: Request, user=Depends(current_user)):
        if not await run_in_threadpool(store.owns_identity, user["id"], identity_id):
            raise HTTPException(404, "Identité introuvable.")
        response = await run_job("image", request, user, max_files=1)
        if response.status_code != 200:
            return response
        png = b"".join([chunk async for chunk in response.body_iterator])
        if response.background:
            await response.background()
        name = re.sub(r"\.\w{1,5}$", "", unquote(request.headers.get("x-name", "")))[:60].strip() or "Signature"
        return {"id": await run_in_threadpool(store.add_image, user["id"], identity_id, name, png)}

    @app.get("/api/images/{image_id}")
    def get_image(image_id: int, user=Depends(current_user)):
        png = store.get_image(user["id"], image_id)
        if png is None:
            raise HTTPException(404, "Image introuvable.")
        return Response(png, media_type="image/png")

    @app.delete("/api/images/{image_id}")
    def remove_image(image_id: int, user=Depends(current_user)):
        store.delete_image(user["id"], image_id)
        return {"ok": True}

    # --- Outils ---
    async def run_job(op: str, request: Request, user: dict, max_files: int) -> Response:
        # Le formulaire n'est lu qu'ici, une fois l'utilisateur authentifié.
        key = str(user["id"])
        if jobs.full(key):
            raise HTTPException(429, "Trop de traitements en une heure. Réessayez plus tard.")
        jobs.add(key)
        async with request.form(max_files=max_files, max_fields=5, max_part_size=4 * 1024 * 1024) as form:
            uploads = [f for f in form.getlist("files") if not isinstance(f, str)]
            files = [(f.filename or "fichier", f.file) for f in uploads]
            raw = form.get("params", "{}")
            try:
                params = json.loads(raw)
                assert isinstance(params, dict)
            except (ValueError, TypeError, AssertionError):
                raise HTTPException(422, "Paramètres invalides.") from None
            if worker:
                return await relay(op, params, files)
            try:
                work, result = await runner.run(op, params, files)
            except JobError as e:
                return JSONResponse({"error": str(e)}, 422)
        return stream_file(work, result)

    def stream_file(work: Path, result: dict) -> StreamingResponse:
        path = work / "out" / result["file"]

        def chunks():
            with open(path, "rb") as f:
                while data := f.read(256 * 1024):
                    yield data
        return StreamingResponse(chunks(), media_type=result["media"],
                                 headers={"X-Result": quote(json.dumps(result)),
                                          "Content-Length": str(path.stat().st_size)},
                                 background=BackgroundTask(runner.cleanup, work))

    async def relay(op: str, params: dict, files: list) -> Response:
        try:
            upstream = await worker.send(worker.build_request(
                "POST", f"/jobs/{op}", data={"params": json.dumps(params)},
                files=[("files", (name, file)) for name, file in files] or [("none", ("", b""))]), stream=True)
        except httpx.HTTPError:
            raise HTTPException(503, "Service de traitement indisponible.") from None
        if upstream.status_code != 200:
            body = await upstream.aread()
            await upstream.aclose()
            if upstream.status_code == 422:
                return JSONResponse(json.loads(body), 422)
            raise HTTPException(502, "Le traitement a échoué.")
        return StreamingResponse(upstream.aiter_bytes(), media_type=upstream.headers["content-type"],
                                 headers={k: upstream.headers[k] for k in ("X-Result", "Content-Length")},
                                 background=BackgroundTask(upstream.aclose))

    @app.post("/api/tools/{op}")
    async def tool(op: str, request: Request, user=Depends(current_user)):
        if op not in OPERATIONS:
            raise HTTPException(404, "Outil inconnu.")
        return await run_job(op, request, user, settings.max_files)

    # --- Pages ---
    @app.get("/healthz")
    def health():
        return {"ok": True}

    @app.get("/")
    def index():
        return FileResponse(STATIC / "index.html")

    app.mount("/fonts", StaticFiles(directory=Path(__file__).parent / "fonts"))
    app.mount("/", StaticFiles(directory=STATIC))
    return app
