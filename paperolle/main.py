"""Application web : comptes, identités et relais des tâches PDF.

Le résultat d'une tâche est supprimé dès qu'il est envoyé. Seuls les comptes autorisés peuvent conserver des fichiers.
"""
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import sys
import threading
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated
from urllib.parse import quote, unquote

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from . import __version__, ai, seo, totp
from .config import Settings
from .journal import Journal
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
    code: str = Field("", max_length=40)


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
    can_store: bool | None = None
    remove_totp: bool = False


class PasswordChange(BaseModel):
    current: str = Field(max_length=256)
    password: str = Field(min_length=12, max_length=256)


# Bloc chiffré par le navigateur, en base64 pour adresses web.
def _block(limit: int):
    return Annotated[str, Field(min_length=1, max_length=limit, pattern=r"^[A-Za-z0-9_-]+$")]


Proof = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{43}$")]  # 32 octets


class VaultKey(BaseModel):
    """Clé du coffre verrouillée par le mot de passe, et de quoi recalculer ce verrou."""
    salt: _block(64)
    iterations: int = Field(ge=600_000, le=10_000_000)
    key: _block(200)


class VaultPassword(VaultKey):
    current: str = Field(max_length=256)
    proof: Proof


class VaultRecovery(BaseModel):
    current: str = Field(max_length=256)
    recovery_key: _block(200)
    recovery_proof: Proof


class NewVault(VaultPassword, VaultRecovery):
    pass


class Username(BaseModel):
    username: str = Field(max_length=64)


class RecoveryStart(Username):
    recovery_proof: Proof


class RecoveryEnd(RecoveryStart, VaultKey):
    proof: Proof
    code: str = Field("", max_length=40)


class SealedIdentity(BaseModel):
    vault: _block(150_000)


class SealedImage(BaseModel):
    name: _block(1000)
    data: _block(12 * 1024 * 1024)


class AccountRemoval(BaseModel):
    password: str = Field(max_length=256)


class TotpCode(BaseModel):
    code: str = Field(max_length=40)


class TotpRemoval(TotpCode):
    password: str = Field(max_length=256)


class IdentityField(BaseModel):
    label: str = Field(max_length=60)
    value: str = Field(max_length=1000)


class Identity(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    kind: str = Field(pattern="^(person|company)$")
    fields: list[IdentityField] = Field(max_length=40)


class Engine(BaseModel):
    provider: str = Field(max_length=20)
    format: str = Field("openai", pattern="^(openai|anthropic)$")
    url: str = Field("", max_length=300)
    model: str = Field("", max_length=200)
    token: str = Field("", max_length=1000, pattern=r"^[\x21-\x7e]*$")
    # Dollars par million de tokens
    price_in: float | None = Field(None, ge=0, le=100000, allow_inf_nan=False)
    price_out: float | None = Field(None, ge=0, le=100000, allow_inf_nan=False)


class PageImage(BaseModel):
    image: str = Field(max_length=10 * 1024 * 1024, pattern="^[A-Za-z0-9+/]+=*$")  # JPEG en base64
    width: int = Field(gt=0, le=4000)
    height: int = Field(gt=0, le=4000)
    texts: str = Field("", max_length=100000)
    labels: list[Annotated[str, Field(max_length=60)]] = Field(max_length=40)
    kind: str = Field(pattern="^(person|company)$")
    hint: str = Field("", max_length=500)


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

    def refund(self, key: str) -> None:
        if self.hits.get(key):
            self.hits[key].pop()


class CodeNeeded(Exception):
    """Mot de passe juste, code de double authentification attendu."""


class Guard:
    """En-têtes de sécurité, protection CSRF et taille maximale des envois."""

    def __init__(self, app, upload: int, secure: bool, indexed: frozenset = frozenset()):
        self.app, self.upload, self.secure, self.indexed = app, upload, secure, indexed

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path, headers = scope["path"], dict(scope["headers"])

        async def reply(message):
            if message["type"] == "http.response.start":
                extra = {
                    "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff",
                    "Referrer-Policy": "no-referrer",
                    "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin",
                    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
                    "Cache-Control": "no-store" if path.startswith("/api/") else "no-cache",
                }
                if path not in self.indexed:
                    extra["X-Robots-Tag"] = "noindex"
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
        big = path.startswith(("/api/tools/", "/api/vault/images/")) or path.endswith("/images") or path == "/api/files"
        limit = self.upload + 5 * 1024 * 1024 if big else 256 * 1024
        if path == "/api/ai/page":
            limit = 12 * 1024 * 1024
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
    store = Store(settings.data_dir, settings.secret_key, settings.session_days, settings.storage_quota_mb * 1024 * 1024)
    runner = Runner(settings)
    cookie = "__Host-session" if settings.cookie_secure else "session"
    by_ip, by_account = RateLimit(30, 900), RateLimit(8, 900)
    # Toutes adresses confondues : assez haut pour qu'un tiers ait du mal à bloquer un compte.
    by_name = RateLimit(200, 3600)
    login_lock = threading.Lock()
    registrations, jobs = RateLimit(5, 3600), RateLimit(settings.jobs_per_hour, 3600)
    guest_jobs = RateLimit(settings.guest_jobs_per_hour, 3600)
    running: dict[str, int] = defaultdict(int)  # traitements en cours par compte ou par visiteur
    guest_upload_mb = min(settings.guest_upload_mb, settings.max_upload_mb)
    ai_calls = RateLimit(settings.jobs_per_hour, 3600)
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

    app.add_middleware(Guard, upload=settings.max_upload, secure=settings.cookie_secure,
                       indexed=frozenset(seo.INDEXED if seo.public(settings) else ()))
    if settings.event_log:
        app.add_middleware(Journal, path=settings.event_log, instance=settings.event_instance)

    def note(request: Request, **details) -> None:
        """Précisions pour le journal d'activité : jamais de contenu ni de nom de fichier."""
        request.state.details = getattr(request.state, "details", {}) | details

    @app.exception_handler(HTTPException)
    async def http_error(_, e: HTTPException):
        return JSONResponse({"error": e.detail}, e.status_code)

    @app.exception_handler(StoreError)
    async def store_error(_, e: StoreError):
        return JSONResponse({"error": str(e)}, 400)

    @app.exception_handler(CodeNeeded)
    async def code_needed(request: Request, _):
        note(request, totp="required")
        return JSONResponse({"error": "Saisissez le code de votre application d'authentification.", "totp": True}, 403)

    @app.exception_handler(ai.AiError)
    async def ai_error(_, e: ai.AiError):
        return JSONResponse({"error": str(e), "usage": e.usage}, 422)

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
        request.state.account = user["username"]
        return user

    def current_user(user: dict = Depends(logged_in)) -> dict:
        if user["must_change"]:
            raise HTTPException(403, "Choisissez d'abord votre mot de passe.")
        return user

    def visitor(request: Request) -> dict | None:
        """Compte connecté, ou None pour un visiteur sans compte si le serveur l'autorise."""
        if settings.allow_guests and not store.session_user(request.cookies.get(cookie, "")):
            return None
        return current_user(logged_in(request))

    def admin(user: dict = Depends(current_user)) -> dict:
        if not user["is_admin"]:
            raise HTTPException(403, "Réservé aux administrateurs.")
        return user

    def start_session(response: Response, user_id: int) -> dict:
        response.set_cookie(cookie, store.open_session(user_id), max_age=store.session_seconds,
                            httponly=True, secure=settings.cookie_secure, samesite="strict", path="/")
        return {"ok": True}

    def check_login(request: Request, username: str, password: str, code: str = "", second: bool = False,
                    check=store.check_password) -> dict:
        """second : exige aussi un code si le compte a la double authentification."""
        ip = client_key(request)
        account = f"{ip}|{username.lower()}"
        if store.user_exists(username):
            # Un nom inconnu n'est pas journalisé : ce peut être un mot de passe tapé dans la mauvaise case.
            request.state.account = username
        limits = ((by_ip, ip), (by_account, account), (by_name, username.lower()))
        # L'essai est compté avant la vérification, qui est lente : des essais simultanés passeraient tous sinon.
        with login_lock:
            if any(limit.full(key) for limit, key in limits):
                raise HTTPException(429, "Trop d'essais. Réessayez dans 15 minutes.")
            for limit, key in limits:
                limit.add(key)
        user = check(username, password)
        if not user:
            raise HTTPException(403, "Identifiant ou mot de passe incorrect.")
        asked = second and store.has_totp(user["id"])
        if asked and code and not store.use_code(user["id"], code):
            raise HTTPException(403, "Code incorrect ou déjà utilisé.")
        with login_lock:
            for limit, key in limits:
                limit.refund(key)
        if asked and not code:
            raise CodeNeeded()
        return user

    def check_recovery(username: str, proof: str) -> dict | None:
        found = store.find_vault(username)
        hashed = hashlib.sha256(proof.encode()).hexdigest()
        if found and hmac.compare_digest(found[1]["recovery_hash"], hashed):
            return {"id": found[0], "vault": found[1]}
        return None

    def vault_user(user: dict = Depends(current_user)) -> dict:
        if not user["vault"]:
            raise HTTPException(400, "Ce compte n'a pas de coffre.")
        return user

    def plain_user(user: dict = Depends(current_user)) -> dict:
        # Un onglet ouvert avant l'activation ne doit pas renvoyer de contenu lisible.
        if user["vault"]:
            raise HTTPException(400, "Votre coffre est actif : rechargez la page.")
        return user

    @app.get("/api/state")
    def state(request: Request):
        user = store.session_user(request.cookies.get(cookie, ""))
        request.state.account = user["username"] if user else ""
        return {"app": settings.app_name, "version": __version__, "source": settings.source_url,
                "setup": not store.has_users(), "registration": settings.allow_registration,
                "guests": settings.allow_guests,
                # Page de confidentialité : seulement si des inconnus peuvent utiliser le serveur.
                "legal": {"name": settings.legal_name, "contact": settings.legal_contact, "host": settings.legal_host,
                          "log_days": settings.log_days, "backup_days": settings.backup_days,
                          "session_days": settings.session_days, "journal": bool(settings.event_log),
                          "guests": settings.allow_guests, "registration": settings.allow_registration}
                if settings.allow_guests or settings.allow_registration else None,
                "max_upload_mb": settings.max_upload_mb if user else guest_upload_mb, "max_files": settings.max_files,
                "user": user and {"id": user["id"], "username": user["username"], "admin": bool(user["is_admin"]),
                                  "must_change": bool(user["must_change"]),
                                  "totp": bool(user["totp"]), "vault": bool(user["vault"]),
                                  "vault_complete": bool(user["vault_complete"]), "can_store": bool(user["can_store"]), "has_files": bool(user["has_files"])}}

    @app.post("/api/setup")
    def setup(body: Setup, request: Request, response: Response):
        ip = client_key(request)
        if by_ip.full(ip):
            raise HTTPException(429, "Trop d'essais. Réessayez dans 15 minutes.")
        if not setup_code or not hmac.compare_digest(body.code.strip().encode(), setup_code.encode()):
            by_ip.add(ip)
            raise HTTPException(403, "Code d'installation incorrect (voir les journaux du serveur).")
        user_id = store.create_user(body.username, body.password, True, first=True)
        request.state.account = body.username
        return start_session(response, user_id)

    @app.post("/api/login")
    def login(body: Credentials, request: Request, response: Response):
        return start_session(response, check_login(request, body.username, body.password, body.code, second=True)["id"])

    @app.post("/api/login/params")
    def login_params(body: Username):
        """De quoi calculer la preuve d'un compte avec coffre. Révèle qu'il existe, comme le fait déjà l'inscription."""
        found = store.find_vault(body.username)
        return {"vault": bool(found), **({k: found[1][k] for k in ("salt", "iterations")} if found else {})}

    @app.post("/api/register")
    def register(body: NewAccount, request: Request, response: Response):
        if not settings.allow_registration or not store.has_users():
            raise HTTPException(403, "Les inscriptions sont fermées.")
        ip = client_key(request)
        if registrations.full(ip):
            raise HTTPException(429, "Trop d'inscriptions depuis cette adresse.")
        registrations.add(ip)
        user_id = store.create_user(body.username, body.password)
        request.state.account = body.username
        return start_session(response, user_id)

    @app.post("/api/logout")
    def logout(request: Request, response: Response):
        token = request.cookies.get(cookie, "")
        request.state.account = (store.session_user(token) or {}).get("username", "")
        store.close_session(token)
        response.delete_cookie(cookie, path="/", secure=settings.cookie_secure, httponly=True, samesite="strict")
        return {"ok": True}

    @app.post("/api/sessions/close")
    def close_other_sessions(request: Request, user=Depends(current_user)):
        store.close_sessions(user["id"], keep=request.cookies.get(cookie, ""))
        return {"ok": True}

    # --- Coffre ---
    @app.get("/api/vault")
    def get_vault(user=Depends(vault_user)):
        return {k: v for k, v in store.get_vault(user["id"]).items() if k in ("salt", "iterations", "key")}

    @app.post("/api/vault")
    def create_vault(body: NewVault, request: Request, response: Response, user=Depends(plain_user)):
        check_login(request, user["username"], body.current)
        store.create_vault(user["id"], body.proof, {
            **body.model_dump(include={"salt", "iterations", "key", "recovery_key"}),
            "recovery_hash": hashlib.sha256(body.recovery_proof.encode()).hexdigest()})
        return start_session(response, user["id"])

    @app.post("/api/vault/complete")
    def complete_vault(user=Depends(vault_user)):
        store.complete_vault(user["id"])
        return {"ok": True}

    @app.post("/api/vault/password")
    def change_vault_password(body: VaultPassword, request: Request, response: Response, user=Depends(vault_user)):
        check_login(request, user["username"], body.current)
        store.change_vault(user["id"], body.model_dump(include={"salt", "iterations", "key"}), body.proof)
        return start_session(response, user["id"])

    @app.post("/api/vault/recovery")
    def change_recovery(body: VaultRecovery, request: Request, user=Depends(vault_user)):
        check_login(request, user["username"], body.current)
        store.change_vault(user["id"], {"recovery_key": body.recovery_key,
                                        "recovery_hash": hashlib.sha256(body.recovery_proof.encode()).hexdigest()})
        return {"ok": True}

    @app.post("/api/recover/start")
    def start_recovery(body: RecoveryStart, request: Request):
        found = check_login(request, body.username, body.recovery_proof, check=check_recovery)
        return {"recovery_key": found["vault"]["recovery_key"]}

    @app.post("/api/recover/finish")
    def finish_recovery(body: RecoveryEnd, request: Request, response: Response):
        found = check_login(request, body.username, body.recovery_proof, body.code, second=True, check=check_recovery)
        store.change_vault(found["id"], body.model_dump(include={"salt", "iterations", "key"}), body.proof)
        return start_session(response, found["id"])

    @app.post("/api/vault/identities")
    def add_sealed_identity(body: SealedIdentity, user=Depends(vault_user)):
        return {"id": store.save_identity(user["id"], body.model_dump())}

    @app.put("/api/vault/identities/{identity_id}")
    def change_sealed_identity(identity_id: int, body: SealedIdentity, user=Depends(vault_user)):
        return {"id": store.save_identity(user["id"], body.model_dump(), identity_id)}

    def unpack(block: str) -> bytes:
        try:
            return base64.urlsafe_b64decode(block + "=" * (-len(block) % 4))
        except ValueError:
            raise HTTPException(422, "Données invalides.") from None

    @app.post("/api/vault/identities/{identity_id}/images")
    def add_sealed_image(identity_id: int, body: SealedImage, user=Depends(vault_user)):
        return {"id": store.add_image(user["id"], identity_id, {"vault": body.name}, unpack(body.data))}

    @app.put("/api/vault/images/{image_id}")
    def change_sealed_image(image_id: int, body: SealedImage, user=Depends(vault_user)):
        store.seal_image(user["id"], image_id, {"vault": body.name}, unpack(body.data))
        return {"ok": True}

    @app.post("/api/password")
    def change_password(body: PasswordChange, request: Request, response: Response, user=Depends(logged_in)):
        check_login(request, user["username"], body.current)
        if body.password == body.current:
            raise HTTPException(400, "Choisissez un mot de passe différent.")
        store.update_user(user["id"], password=body.password)  # ferme aussi les autres sessions
        return start_session(response, user["id"])

    @app.post("/api/account/delete")
    def delete_account(body: AccountRemoval, request: Request, response: Response, user=Depends(logged_in)):
        """Suppression par son propriétaire : identités, images, moteur IA, fichiers et sessions partent avec le compte."""
        check_login(request, user["username"], body.password)
        store.delete_user(user["id"])
        response.delete_cookie(cookie, path="/", secure=settings.cookie_secure, httponly=True, samesite="strict")
        return {"ok": True}

    # --- Double authentification ---
    @app.post("/api/totp/start")
    def start_totp(body: AccountRemoval, request: Request, user=Depends(current_user)):
        check_login(request, user["username"], body.password)
        secret = store.start_totp(user["id"])
        return {"secret": secret, "qr": totp.qr_svg(totp.address(settings.app_name, user["username"], secret))}

    @app.post("/api/totp/enable")
    def enable_totp(body: TotpCode, request: Request, user=Depends(current_user)):
        codes = store.enable_totp(user["id"], body.code)
        store.close_sessions(user["id"], keep=request.cookies.get(cookie, ""))
        return {"recovery": codes}

    @app.post("/api/totp/disable")
    def disable_totp(body: TotpRemoval, request: Request, user=Depends(current_user)):
        check_login(request, user["username"], body.password, body.code, second=True)
        store.remove_totp(user["id"])
        return {"ok": True}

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
                          is_admin=body.is_admin, disabled=body.disabled, can_store=body.can_store)
        if body.remove_totp:  # téléphone et codes de secours perdus
            store.remove_totp(user_id)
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
    def add_identity(body: Identity, user=Depends(plain_user)):
        return {"id": store.save_identity(user["id"], body.model_dump())}

    @app.put("/api/identities/{identity_id}")
    def change_identity(identity_id: int, body: Identity, user=Depends(plain_user)):
        return {"id": store.save_identity(user["id"], body.model_dump(), identity_id)}

    @app.delete("/api/identities/{identity_id}")
    def remove_identity(identity_id: int, user=Depends(current_user)):
        store.delete_identity(user["id"], identity_id)
        return {"ok": True}

    @app.post("/api/identities/{identity_id}/images")
    async def add_image(identity_id: int, request: Request, user=Depends(plain_user)):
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

    # --- Fichiers conservés ---
    @app.get("/api/files")
    def list_files(user=Depends(current_user)):
        return {"files": store.list_files(user["id"]), "quota": store.quota, "can_store": bool(user["can_store"])}

    @app.post("/api/files")
    async def keep_file(request: Request, replaces: int | None = None, user=Depends(current_user)):
        sealed = request.headers.get("x-vault", "")
        if bool(sealed) != bool(user["vault"]):
            raise HTTPException(400, "Rechargez la page.")
        if sealed and not re.fullmatch(r"[A-Za-z0-9_-]{1,2000}", sealed):
            raise HTTPException(422, "Données invalides.")
        # Convertir un fichier déjà conservé reste permis après le retrait de l'autorisation.
        if not user["can_store"] and not (sealed and replaces is not None):
            raise HTTPException(403, "Votre compte n'est pas autorisé à conserver des fichiers.")
        name = re.sub(r"[\x00-\x1f\x7f/\\\\]", "", unquote(request.headers.get("x-name", ""))).strip()[:200] or "document"
        media = request.headers.get("content-type", "")[:100]
        writer = await run_in_threadpool(store.new_file)
        try:
            async for chunk in request.stream():
                if writer.size + len(chunk) > min(settings.max_upload, store.quota):
                    raise HTTPException(413, "Fichier trop volumineux.")
                await run_in_threadpool(writer.write, chunk)
            if not writer.size:
                raise HTTPException(422, "Fichier vide.")
            return {"id": await run_in_threadpool(store.keep_file, user["id"],
                                                  {"vault": sealed} if sealed else {"name": name, "type": media},
                                                  writer, replaces)}
        except BaseException:
            writer.abort()
            raise

    @app.get("/api/files/{file_id}")
    def get_file(file_id: int, user=Depends(current_user)):
        found = store.open_file(user["id"], file_id)
        if not found:
            raise HTTPException(404, "Fichier introuvable.")
        size, content = found
        return StreamingResponse(content, media_type="application/octet-stream",
                                 headers={"Content-Length": str(size), "Content-Disposition": "attachment"})

    @app.delete("/api/files/{file_id}")
    def remove_file(file_id: int, user=Depends(current_user)):
        store.delete_file(user["id"], file_id)
        return {"ok": True}

    # --- Mode vision ---
    def engine_from(body: Engine, user: dict) -> dict:
        preset = next((p for p in ai.PRESETS if p["id"] == body.provider), None)
        if not preset and body.provider != "custom":
            raise HTTPException(422, "Moteur IA inconnu.")
        engine = {"provider": body.provider, "format": (preset or {}).get("format", body.format),
                  "url": preset["url"] if preset else ai.check_url(body.url),
                  "model": body.model.strip(), "token": body.token,
                  "price_in": body.price_in, "price_out": body.price_out}
        if not engine["token"]:
            # Jeton gardé seulement pour la même adresse : il ne part jamais vers un autre serveur.
            saved = store.get_engine(user["id"])
            if saved and (saved["url"], saved["format"]) == (engine["url"], engine["format"]):
                engine["token"] = saved["token"]
        if preset and not engine["token"]:
            raise HTTPException(422, "Saisissez le jeton du moteur IA.")
        return engine

    def tokens(usage: dict | None) -> dict:
        return {f"tokens_{k}" if k != "cost" else "cost_usd": usage[k]
                for k in ("input", "output", "cost") if usage and usage.get(k) is not None}

    def count_ai_call(user: dict) -> None:
        if ai_calls.full(str(user["id"])):
            raise HTTPException(429, "Trop d'analyses en une heure. Réessayez plus tard.")
        ai_calls.add(str(user["id"]))

    @app.get("/api/ai")
    def get_engine(user=Depends(current_user)):
        engine = store.get_engine(user["id"])
        if engine:
            engine["has_token"] = bool(engine.pop("token"))  # le jeton ne ressort jamais
        return {"presets": ai.PRESETS, "engine": engine}

    @app.put("/api/ai")
    def set_engine(body: Engine, user=Depends(current_user)):
        engine = engine_from(body, user)
        if not engine["model"]:
            raise HTTPException(422, "Choisissez un modèle.")
        store.save_engine(user["id"], engine)
        return {"ok": True}

    @app.delete("/api/ai")
    def remove_engine(user=Depends(current_user)):
        store.save_engine(user["id"], None)
        return {"ok": True}

    @app.post("/api/ai/price")
    async def price(user=Depends(current_user)):
        """Complète le tarif du moteur enregistré, s'il manque et s'il est public."""
        engine = await run_in_threadpool(store.get_engine, user["id"])
        if engine and None in (engine.get("price_in"), engine.get("price_out")):
            found = await ai.find_price(engine["provider"], engine["model"])
            if found:
                engine["price_in"], engine["price_out"] = found
                await run_in_threadpool(store.save_engine, user["id"], engine)
        known = (engine or {}).get("price_in"), (engine or {}).get("price_out")
        return {"price_in": known[0], "price_out": known[1]}

    @app.post("/api/ai/models")
    async def models(body: Engine, user=Depends(current_user)):
        count_ai_call(user)
        engine = await run_in_threadpool(engine_from, body, user)
        return {"models": await ai.list_models(engine, settings.ai_allow_private)}

    @app.post("/api/ai/page")
    async def analyse_page(body: PageImage, request: Request, user=Depends(current_user)):
        engine = await run_in_threadpool(store.get_engine, user["id"])
        if not engine:
            raise HTTPException(400, "Configurez d'abord un moteur IA dans « Compte ».")
        count_ai_call(user)
        note(request, provider=engine["provider"], model=engine["model"])
        try:
            zones, usage = await ai.find_zones(engine, body.model_dump(), settings.ai_allow_private)
        except ai.AiError as e:
            note(request, **tokens(e.usage))
            raise
        note(request, zones=len(zones), **tokens(usage))
        return {"zones": zones, "usage": usage}

    # --- Outils ---
    async def run_job(op: str, request: Request, user: dict | None, max_files: int) -> Response:
        # Le formulaire n'est lu qu'ici, une fois l'utilisateur authentifié ou le visiteur compté.
        key, quota = (str(user["id"]), jobs) if user else (client_key(request), guest_jobs)
        if not user:
            length = request.headers.get("content-length", "")
            if not length.isdigit() or int(length) > (guest_upload_mb + 5) * 1024 * 1024:
                raise HTTPException(413, f"Sans compte, l'envoi est limité à {guest_upload_mb} Mo.")
        if quota.full(key):
            raise HTTPException(429, "Trop de traitements en une heure. Réessayez plus tard.")
        if running[key] >= 3:
            raise HTTPException(429, "Trop de traitements en même temps. Attendez la fin des précédents.")
        quota.add(key)
        running[key] += 1
        try:
            return await process(op, request, max_files)
        finally:
            running[key] -= 1
            if not running[key]:
                del running[key]

    async def process(op: str, request: Request, max_files: int) -> Response:
        async with request.form(max_files=max_files, max_fields=5, max_part_size=4 * 1024 * 1024) as form:
            uploads = [f for f in form.getlist("files") if not isinstance(f, str)]
            files = [(f.filename or "fichier", f.file) for f in uploads]
            note(request, op=op, files=len(files))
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
    async def tool(op: str, request: Request, user=Depends(visitor)):
        if op not in OPERATIONS:
            raise HTTPException(404, "Outil inconnu.")
        note(request, op=op)
        return await run_job(op, request, user, settings.max_files)

    # --- Pages ---
    @app.get("/healthz")
    def health():
        return {"ok": True}

    index_html, text_pages = seo.index_page(settings), seo.text_pages(settings)

    @app.api_route("/", methods=["GET", "HEAD"])
    @app.api_route("/index.html", methods=["GET", "HEAD"])
    def index():
        return HTMLResponse(index_html)

    @app.api_route("/robots.txt", methods=["GET", "HEAD"])
    @app.api_route("/sitemap.xml", methods=["GET", "HEAD"])
    @app.api_route("/llms.txt", methods=["GET", "HEAD"])
    def text_page(request: Request):
        if request.url.path not in text_pages:
            raise HTTPException(404, "Page introuvable.")
        media, content = text_pages[request.url.path]
        return Response(content, media_type=media)

    app.mount("/fonts", StaticFiles(directory=Path(__file__).parent / "fonts"))
    app.mount("/", StaticFiles(directory=STATIC))
    return app
