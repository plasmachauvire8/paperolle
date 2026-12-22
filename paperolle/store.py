"""Comptes, sessions, identités et signatures (SQLite).

Les identités et les images sont chiffrées (Fernet) avec une clé stockée hors de la base :
une copie de la base seule ne révèle ni coordonnées ni signatures.
"""
import base64
import hashlib
import json
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError
from cryptography.fernet import Fernet

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login INTEGER,
  must_change INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS identities (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY,
  identity_id INTEGER NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
  name BLOB NOT NULL,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS engines (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS identities_user ON identities(user_id);
CREATE INDEX IF NOT EXISTS images_identity ON images(identity_id);
"""

_hasher = PasswordHasher()
# Vérifié quand le compte n'existe pas, pour que la réponse prenne le même temps.
_DUMMY_HASH = _hasher.hash(secrets.token_hex(16))


class StoreError(Exception):
    """Erreur destinée à l'utilisateur."""


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class Store:
    def __init__(self, data_dir: Path, secret_key: str = "", session_days: int = 14):
        data_dir.mkdir(parents=True, exist_ok=True)
        self.path = data_dir / "paperolle.db"
        self.session_seconds = session_days * 86400
        self._fernet = Fernet(self._load_key(data_dir / "secret.key", secret_key))
        with self._db() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            # Bases créées avant la version 0.3.
            columns = {row["name"] for row in db.execute("PRAGMA table_info(users)")}
            for name, kind in (("last_login", "INTEGER"), ("must_change", "INTEGER NOT NULL DEFAULT 0")):
                if name not in columns:
                    db.execute(f"ALTER TABLE users ADD COLUMN {name} {kind}")
        if os.name == "posix":
            os.chmod(self.path, 0o600)

    @staticmethod
    def _load_key(path: Path, secret_key: str) -> bytes:
        if secret_key:
            if len(secret_key) < 32:
                raise SystemExit("SECRET_KEY trop courte : 32 caractères minimum.")
            return base64.urlsafe_b64encode(hashlib.sha256(secret_key.encode()).digest())
        if not path.exists():
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(Fernet.generate_key())
        return path.read_bytes().strip()

    @contextmanager
    def _db(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA secure_delete=ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    # --- Comptes -----------------------------------------------------------
    def has_users(self) -> bool:
        with self._db() as db:
            return db.execute("SELECT 1 FROM users LIMIT 1").fetchone() is not None

    def create_user(self, username: str, password: str, is_admin: bool = False, first: bool = False,
                    must_change: bool = False) -> int:
        hashed = _hasher.hash(password)
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if first and db.execute("SELECT 1 FROM users LIMIT 1").fetchone():
                raise StoreError("L'installation est déjà faite.")
            try:
                return db.execute(
                    "INSERT INTO users(username, password, is_admin, created_at, must_change) VALUES (?,?,?,?,?)",
                    (username, hashed, int(is_admin), int(time.time()), int(must_change)),
                ).lastrowid
            except sqlite3.IntegrityError:
                raise StoreError("Ce nom d'utilisateur existe déjà.") from None

    def list_users(self) -> list[dict]:
        with self._db() as db:
            rows = db.execute(
                "SELECT id, username, is_admin, disabled, created_at, last_login, must_change, "
                "(SELECT COUNT(*) FROM sessions WHERE user_id=users.id AND expires_at>?) AS sessions, "
                "(SELECT COUNT(*) FROM identities WHERE user_id=users.id) AS identities "
                "FROM users ORDER BY username COLLATE NOCASE", (int(time.time()),))
            return [dict(r) for r in rows]

    def check_password(self, username: str, password: str) -> dict | None:
        with self._db() as db:
            row = db.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
        try:
            _hasher.verify(row["password"] if row else _DUMMY_HASH, password)
        except (VerificationError, InvalidHashError):
            return None
        return dict(row) if row and not row["disabled"] else None

    def update_user(self, user_id: int, *, password: str | None = None, must_change: bool = False,
                    is_admin: bool | None = None, disabled: bool | None = None) -> None:
        hashed = _hasher.hash(password) if password else None
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM users WHERE id=?", (user_id,)).fetchone():
                raise StoreError("Compte introuvable.")
            if hashed:
                db.execute("UPDATE users SET password=?, must_change=? WHERE id=?", (hashed, int(must_change), user_id))
            if is_admin is not None:
                db.execute("UPDATE users SET is_admin=? WHERE id=?", (int(is_admin), user_id))
            if disabled is not None:
                db.execute("UPDATE users SET disabled=? WHERE id=?", (int(disabled), user_id))
            if hashed or disabled:
                db.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
            self._require_admin(db)

    def delete_user(self, user_id: int) -> None:
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM users WHERE id=?", (user_id,))
            self._require_admin(db)

    @staticmethod
    def _require_admin(db) -> None:
        # Levée dans la transaction : la modification est annulée.
        if not db.execute("SELECT 1 FROM users WHERE is_admin=1 AND disabled=0").fetchone():
            raise StoreError("Il doit rester au moins un administrateur actif.")

    # --- Sessions ----------------------------------------------------------
    def open_session(self, user_id: int) -> str:
        token, now = secrets.token_urlsafe(32), int(time.time())
        with self._db() as db:
            db.execute("DELETE FROM sessions WHERE expires_at<?", (now,))
            db.execute("INSERT INTO sessions VALUES (?,?,?)",
                       (_token_hash(token), user_id, now + self.session_seconds))
            db.execute("UPDATE users SET last_login=? WHERE id=?", (now, user_id))
        return token

    def session_user(self, token: str) -> dict | None:
        with self._db() as db:
            row = db.execute(
                "SELECT u.id, u.username, u.is_admin, u.must_change FROM sessions s JOIN users u ON u.id=s.user_id "
                "WHERE s.token_hash=? AND s.expires_at>? AND u.disabled=0",
                (_token_hash(token), int(time.time())),
            ).fetchone()
        return dict(row) if row else None

    def close_session(self, token: str) -> None:
        with self._db() as db:
            db.execute("DELETE FROM sessions WHERE token_hash=?", (_token_hash(token),))

    def close_sessions(self, user_id: int) -> None:
        with self._db() as db:
            db.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))

    # --- Moteur IA ---------------------------------------------------------
    def get_engine(self, user_id: int) -> dict | None:
        with self._db() as db:
            row = db.execute("SELECT data FROM engines WHERE user_id=?", (user_id,)).fetchone()
        return self._unseal(row["data"]) if row else None

    def save_engine(self, user_id: int, engine: dict | None) -> None:
        with self._db() as db:
            if engine is None:
                db.execute("DELETE FROM engines WHERE user_id=?", (user_id,))
            else:
                db.execute("INSERT OR REPLACE INTO engines VALUES (?,?)", (user_id, self._seal(engine)))

    # --- Identités ---------------------------------------------------------
    def _seal(self, value) -> bytes:
        return self._fernet.encrypt(json.dumps(value).encode())

    def _unseal(self, blob: bytes):
        return json.loads(self._fernet.decrypt(blob))

    def list_identities(self, user_id: int) -> list[dict]:
        with self._db() as db:
            rows = db.execute("SELECT id, data FROM identities WHERE user_id=? ORDER BY id", (user_id,)).fetchall()
            images = db.execute(
                "SELECT i.id, i.identity_id, i.name FROM images i JOIN identities p ON p.id=i.identity_id "
                "WHERE p.user_id=? ORDER BY i.id", (user_id,)).fetchall()
        return [{
            "id": r["id"], **self._unseal(r["data"]),
            "images": [{"id": i["id"], "name": self._unseal(i["name"])} for i in images if i["identity_id"] == r["id"]],
        } for r in rows]

    def save_identity(self, user_id: int, data: dict, identity_id: int | None = None) -> int:
        with self._db() as db:
            if identity_id is None:
                if db.execute("SELECT COUNT(*) FROM identities WHERE user_id=?", (user_id,)).fetchone()[0] >= 50:
                    raise StoreError("50 identités maximum.")
                return db.execute("INSERT INTO identities(user_id, data) VALUES (?,?)",
                                  (user_id, self._seal(data))).lastrowid
            if not db.execute("UPDATE identities SET data=? WHERE id=? AND user_id=?",
                              (self._seal(data), identity_id, user_id)).rowcount:
                raise StoreError("Identité introuvable.")
            return identity_id

    def delete_identity(self, user_id: int, identity_id: int) -> None:
        with self._db() as db:
            db.execute("DELETE FROM identities WHERE id=? AND user_id=?", (identity_id, user_id))

    def owns_identity(self, user_id: int, identity_id: int) -> bool:
        with self._db() as db:
            return db.execute("SELECT 1 FROM identities WHERE id=? AND user_id=?",
                              (identity_id, user_id)).fetchone() is not None

    def add_image(self, user_id: int, identity_id: int, name: str, png: bytes) -> int:
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM identities WHERE id=? AND user_id=?",
                              (identity_id, user_id)).fetchone():
                raise StoreError("Identité introuvable.")
            if db.execute("SELECT COUNT(*) FROM images WHERE identity_id=?", (identity_id,)).fetchone()[0] >= 10:
                raise StoreError("10 images maximum par identité.")
            return db.execute("INSERT INTO images(identity_id, name, data) VALUES (?,?,?)",
                              (identity_id, self._seal(name), self._fernet.encrypt(png))).lastrowid

    def get_image(self, user_id: int, image_id: int) -> bytes | None:
        with self._db() as db:
            row = db.execute("SELECT i.data FROM images i JOIN identities p ON p.id=i.identity_id "
                             "WHERE i.id=? AND p.user_id=?", (image_id, user_id)).fetchone()
        return self._fernet.decrypt(row["data"]) if row else None

    def delete_image(self, user_id: int, image_id: int) -> None:
        with self._db() as db:
            db.execute("DELETE FROM images WHERE id=? AND identity_id IN "
                       "(SELECT id FROM identities WHERE user_id=?)", (image_id, user_id))
