"""Double authentification : codes à usage unique (TOTP, RFC 6238), codes de secours et QR code."""
import base64
import hashlib
import hmac
import re
import secrets
import time
from urllib.parse import quote

STEP = 30


def new_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode()


def code_at(secret: str, step: int) -> str:
    digest = hmac.new(base64.b32decode(secret), step.to_bytes(8, "big"), hashlib.sha1).digest()
    start = digest[-1] & 15
    return f"{(int.from_bytes(digest[start:start + 4], 'big') & 0x7FFFFFFF) % 1_000_000:06d}"


def matching_step(secret: str, code: str, after: int) -> int | None:
    """Période du code, à 30 secondes près, si elle suit « after » : un code ne sert qu'une fois."""
    code, now = re.sub(r"\s", "", code), int(time.time()) // STEP
    if not re.fullmatch(r"[0-9]{6}", code):
        return None
    return next((s for s in (now - 1, now, now + 1) if s > after and hmac.compare_digest(code_at(secret, s), code)), None)


def recovery_codes() -> list[str]:
    raw = [base64.b32encode(secrets.token_bytes(10)).decode().lower() for _ in range(10)]
    return ["-".join(r[i:i + 4] for i in range(0, 16, 4)) for r in raw]


def recovery_hash(code: str) -> str:
    # 80 bits tirés au hasard : une empreinte rapide suffit.
    return hashlib.sha256(re.sub(r"[\s-]", "", code).lower().encode()).hexdigest()


def address(app: str, username: str, secret: str) -> str:
    return f"otpauth://totp/{quote(app, safe='')}:{quote(username, safe='')}?secret={secret}&issuer={quote(app, safe='')}"


def qr_svg(text: str) -> str:
    """QR code en SVG, dessiné ici : le secret ne passe par aucun service extérieur."""
    from reportlab.graphics.barcode.qrencoder import QRCode, QRErrorCorrectLevel
    qr = QRCode(None, QRErrorCorrectLevel.M)
    qr.addData(text)
    qr.make()
    count = qr.getModuleCount()
    dots = "".join(f"M{x + 4} {y + 4}h1v1h-1z" for y in range(count) for x in range(count) if qr.isDark(y, x))
    side = count + 8
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {side} {side}" shape-rendering="crispEdges">'
            f'<path fill="#fff" d="M0 0h{side}v{side}H0z"/><path d="{dots}"/></svg>')
