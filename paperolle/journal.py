"""Journal d'activité facultatif (EVENT_LOG) : une ligne JSON par action, pour un outil de supervision.

Jamais de contenu, de nom de fichier, de libellé, de jeton ni de mot de passe, même en cas d'erreur.
"""
import json
import logging
import logging.handlers
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

# Route -> nom de l'action. Toute route absente d'ici n'est pas journalisée.
EVENTS = {
    ("GET", "/api/state"): "visit",
    ("POST", "/api/setup"): "setup",
    ("POST", "/api/login"): "login",
    ("POST", "/api/register"): "register",
    ("POST", "/api/logout"): "logout",
    ("POST", "/api/password"): "password_change",
    ("POST", "/api/sessions/close"): "sessions_close",
    ("POST", "/api/vault"): "vault_create",
    ("POST", "/api/vault/password"): "password_change",
    ("POST", "/api/vault/recovery"): "vault_recovery_change",
    ("POST", "/api/recover/start"): "recover_start",
    ("POST", "/api/recover/finish"): "recover",
    ("POST", "/api/vault/identities"): "identity_create",
    ("PUT", "/api/vault/identities/{identity_id}"): "identity_change",
    ("POST", "/api/vault/identities/{identity_id}/images"): "image_create",
    ("POST", "/api/totp/enable"): "totp_enable",
    ("POST", "/api/totp/disable"): "totp_disable",
    ("POST", "/api/account/delete"): "account_delete",
    ("POST", "/api/users"): "admin_user_create",
    ("PATCH", "/api/users/{user_id}"): "admin_user_change",
    ("POST", "/api/users/{user_id}/logout"): "admin_user_logout",
    ("DELETE", "/api/users/{user_id}"): "admin_user_delete",
    ("POST", "/api/identities"): "identity_create",
    ("PUT", "/api/identities/{identity_id}"): "identity_change",
    ("DELETE", "/api/identities/{identity_id}"): "identity_delete",
    ("POST", "/api/identities/{identity_id}/images"): "image_create",
    ("DELETE", "/api/images/{image_id}"): "image_delete",
    ("POST", "/api/files"): "file_keep",
    ("GET", "/api/files/{file_id}"): "file_open",
    ("DELETE", "/api/files/{file_id}"): "file_delete",
    ("PUT", "/api/ai"): "ai_engine_change",
    ("DELETE", "/api/ai"): "ai_engine_delete",
    ("POST", "/api/ai/page"): "ai_page",
    ("POST", "/api/tools/{op}"): "tool",
}


class Journal:
    """Middleware : écrit l'action une fois la réponse envoyée. Les routes complètent request.state.details."""

    def __init__(self, app, path: str, instance: str):
        self.app, self.instance = app, instance
        self.log = logging.Logger("paperolle.journal")
        try:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            # Rouvre le fichier après une rotation faite par logrotate.
            self.log.addHandler(logging.handlers.WatchedFileHandler(path, encoding="utf-8"))
        except OSError as e:
            # Un journal impossible à écrire ne doit pas arrêter le site.
            self.log.addHandler(logging.NullHandler())
            print(f"journal d'activité indisponible : {e}", file=sys.stderr, flush=True)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        start, status, size, answered = time.monotonic(), 500, 0, None

        async def reply(message):
            nonlocal status, size, answered
            if message["type"] == "http.response.start":
                status, answered = message["status"], time.monotonic()
            elif message["type"] == "http.response.body":
                size += len(message.get("body", b""))
            await send(message)

        try:
            await self.app(scope, receive, reply)
        finally:
            route = getattr(scope.get("route"), "path", None)
            event = EVENTS.get((scope["method"], route))
            if not event and scope["path"].startswith("/api/") and route is None and status in (403, 413):
                event = "refused"  # arrêté par Guard avant d'atteindre une route
            if event:
                self.write(event, scope, status, size, (answered or time.monotonic()) - start)

    def write(self, event: str, scope, status: int, size: int, seconds: float) -> None:
        headers, state = dict(scope["headers"]), scope.get("state", {})
        length = headers.get(b"content-length", b"")
        line = {"time": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                "instance": self.instance, "event": event, "status": status, "ok": status < 400,
                "ip": scope["client"][0] if scope.get("client") else "", "user": state.get("account", ""),
                "ua": headers.get(b"user-agent", b"").decode("latin-1")[:300],
                "duration_ms": round(seconds * 1000)}
        if event in ("tool", "file_keep", "image_create", "ai_page"):
            line["bytes_in"] = int(length) if length.isdigit() else 0
        if event in ("tool", "file_open"):
            line["bytes_out"] = size
        self.log.info(json.dumps(line | state.get("details", {}), ensure_ascii=False))
