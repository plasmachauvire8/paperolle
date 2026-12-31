"""Comptes, sessions, identités et signatures (SQLite).

Les identités et les images sont chiffrées (Fernet) avec une clé stockée hors de la base :
une copie de la base seule ne révèle ni coordonnées ni signatures.
Un compte avec coffre va plus loin : son navigateur chiffre tout avant l'envoi, avec une clé que le serveur n'a jamais.
Ces contenus sont rangés sous la forme {"vault": bloc opaque}.
"""
import base64
import hashlib
import json
import os
import secrets
import shutil
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError
from cryptography.fernet import Fernet

from . import files, totp

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login INTEGER,
  must_change INTEGER NOT NULL DEFAULT 0,
  can_store INTEGER NOT NULL DEFAULT 0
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
CREATE TABLE IF NOT EXISTS totp (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS vaults (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  complete INTEGER NOT NULL DEFAULT 0,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  disk_name TEXT NOT NULL UNIQUE,
  meta BLOB NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_user ON files(user_id);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS identities_user ON identities(user_id);
CREATE INDEX IF NOT EXISTS images_identity ON images(identity_id);
"""

class _Hasher(PasswordHasher):
    """Argon2 occupe 64 Mo par calcul : quatre à la fois au plus, les autres attendent leur tour."""
    _slots = threading.BoundedSemaphore(4)

    def hash(self, *args, **kwargs):
        with self._slots:
            return super().hash(*args, **kwargs)

    def verify(self, *args, **kwargs):
        with self._slots:
            return super().verify(*args, **kwargs)


_hasher = _Hasher()
# Vérifié quand le compte n'existe pas, pour que la réponse prenne le même temps.
_DUMMY_HASH = _hasher.hash(secrets.token_hex(16))


class StoreError(Exception):
    """Erreur destinée à l'utilisateur."""


# Mots de passe courants, une fois les chiffres et la ponctuation retirés.
_COMMON = {"", "password", "passwordpassword", "motdepasse", "monmotdepasse", "azerty", "azertyuiop", "qwerty", "qwertyuiop",
           "qwertzuiop", "azertyazerty", "qwertyqwerty", "admin", "adminadmin", "administrateur", "administrator", "abcdefghijkl",
           "iloveyou", "jetaime", "bonjour", "bonjourbonjour", "welcome", "bienvenue", "letmein", "changeme", "paperolle"}


def check_strength(username: str, password: str) -> None:
    """Refuse les mots de passe longs mais devinables. Aucune liste en ligne n'est consultée."""
    plain, name = password.lower(), username.lower()
    letters = "".join(c for c in plain if c.isalpha())
    guessable = letters in _COMMON and (letters or len(set(plain)) < 8 or plain in "0123456789" * 26
                                        or plain in "9876543210" * 26)
    if guessable or len(set(plain)) < 5 or (len(name) > 3 and len(plain.replace(name, "")) < 6):
        raise StoreError("Mot de passe trop facile à deviner : choisissez par exemple plusieurs mots sans rapport.")


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class Store:
    def __init__(self, data_dir: Path, secret_key: str = "", session_days: int = 14, quota: int = 500 * 1024 * 1024):
        data_dir.mkdir(parents=True, exist_ok=True)
        self.path = data_dir / "paperolle.db"
        self.session_seconds = session_days * 86400
        self.quota = quota
        self.files_dir = data_dir / "files"
        self.files_dir.mkdir(mode=0o700, exist_ok=True)
        key = self._load_key(data_dir / "secret.key", secret_key)
        self._fernet, self._file_key = Fernet(key), base64.urlsafe_b64decode(key)
        with self._db() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            # Bases créées par une version antérieure.
            columns = {row["name"] for row in db.execute("PRAGMA table_info(users)")}
            for name, kind in (("last_login", "INTEGER"), ("must_change", "INTEGER NOT NULL DEFAULT 0"),
                               ("can_store", "INTEGER NOT NULL DEFAULT 0")):
                if name not in columns:
                    db.execute(f"ALTER TABLE users ADD COLUMN {name} {kind}")
            known = {row["disk_name"] for row in db.execute("SELECT disk_name FROM files")}
        if os.name == "posix":
            os.chmod(self.path, 0o600)
        # Envois interrompus par un arrêt : aucun n'est en cours au démarrage.
        for path in self.files_dir.iterdir():
            if path.name not in known:
                path.unlink()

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
        check_strength(username, password)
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
                "SELECT id, username, is_admin, disabled, created_at, last_login, must_change, can_store, "
                "(SELECT COALESCE(SUM(size), 0) FROM files WHERE user_id=users.id) AS stored, "
                "(SELECT COUNT(*) FROM sessions WHERE user_id=users.id AND expires_at>?) AS sessions, "
                "EXISTS(SELECT 1 FROM totp WHERE user_id=users.id AND enabled=1) AS totp, "
                "EXISTS(SELECT 1 FROM vaults WHERE user_id=users.id) AS vault, "
                "(SELECT COUNT(*) FROM identities WHERE user_id=users.id) AS identities "
                "FROM users ORDER BY username COLLATE NOCASE", (int(time.time()),))
            return [dict(r) for r in rows]

    def user_exists(self, username: str) -> bool:
        with self._db() as db:
            return db.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone() is not None

    def check_password(self, username: str, password: str) -> dict | None:
        with self._db() as db:
            row = db.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
        try:
            _hasher.verify(row["password"] if row else _DUMMY_HASH, password)
        except (VerificationError, InvalidHashError):
            return None
        if not row or row["disabled"]:
            return None
        if _hasher.check_needs_rehash(row["password"]):  # réglages Argon2 renforcés depuis
            with self._db() as db:
                db.execute("UPDATE users SET password=? WHERE id=? AND password=?",
                           (_hasher.hash(password), row["id"], row["password"]))
        return dict(row)

    def update_user(self, user_id: int, *, password: str | None = None, must_change: bool = False,
                    is_admin: bool | None = None, disabled: bool | None = None,
                    can_store: bool | None = None) -> None:
        if password:
            with self._db() as db:
                row = db.execute("SELECT username FROM users WHERE id=?", (user_id,)).fetchone()
            check_strength(row["username"] if row else "", password)
        hashed = _hasher.hash(password) if password else None
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM users WHERE id=?", (user_id,)).fetchone():
                raise StoreError("Compte introuvable.")
            if hashed and db.execute("SELECT 1 FROM vaults WHERE user_id=?", (user_id,)).fetchone():
                raise StoreError("Ce compte a un coffre : seul son propriétaire peut changer le mot de passe, "
                                 "au besoin avec sa clé de récupération.")
            if hashed:
                db.execute("UPDATE users SET password=?, must_change=? WHERE id=?", (hashed, int(must_change), user_id))
            if is_admin is not None:
                db.execute("UPDATE users SET is_admin=? WHERE id=?", (int(is_admin), user_id))
            if can_store is not None:
                db.execute("UPDATE users SET can_store=? WHERE id=?", (int(can_store), user_id))
            if disabled is not None:
                db.execute("UPDATE users SET disabled=? WHERE id=?", (int(disabled), user_id))
            if hashed or disabled:
                db.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
            self._require_admin(db)

    def delete_user(self, user_id: int) -> None:
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            names = [r["disk_name"] for r in db.execute("SELECT disk_name FROM files WHERE user_id=?", (user_id,))]
            db.execute("DELETE FROM users WHERE id=?", (user_id,))
            self._require_admin(db)
        for name in names:
            (self.files_dir / name).unlink(missing_ok=True)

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
                "SELECT u.id, u.username, u.is_admin, u.must_change, u.can_store, "
                "EXISTS(SELECT 1 FROM totp WHERE user_id=u.id AND enabled=1) AS totp, "
                "EXISTS(SELECT 1 FROM vaults WHERE user_id=u.id) AS vault, "
                "EXISTS(SELECT 1 FROM vaults WHERE user_id=u.id AND complete=1) AS vault_complete, "
                "EXISTS(SELECT 1 FROM files WHERE user_id=u.id) AS has_files FROM sessions s JOIN users u ON u.id=s.user_id "
                "WHERE s.token_hash=? AND s.expires_at>? AND u.disabled=0",
                (_token_hash(token), int(time.time())),
            ).fetchone()
        return dict(row) if row else None

    def close_session(self, token: str) -> None:
        with self._db() as db:
            db.execute("DELETE FROM sessions WHERE token_hash=?", (_token_hash(token),))

    def close_sessions(self, user_id: int, keep: str = "") -> None:
        """Ferme les sessions du compte, sauf celle du jeton « keep »."""
        with self._db() as db:
            db.execute("DELETE FROM sessions WHERE user_id=? AND token_hash<>?", (user_id, _token_hash(keep)))

    # --- Double authentification --------------------------------------------
    def has_totp(self, user_id: int) -> bool:
        with self._db() as db:
            return db.execute("SELECT 1 FROM totp WHERE user_id=? AND enabled=1", (user_id,)).fetchone() is not None

    def start_totp(self, user_id: int) -> str:
        """Prépare un secret, sans effet tant qu'un premier code ne l'a pas confirmé."""
        secret = totp.new_secret()
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM totp WHERE user_id=? AND enabled=1", (user_id,)).fetchone():
                raise StoreError("La double authentification est déjà active.")
            db.execute("INSERT OR REPLACE INTO totp VALUES (?,0,?)",
                       (user_id, self._seal({"secret": secret, "last": 0, "recovery": []})))
        return secret

    def enable_totp(self, user_id: int, code: str) -> list[str]:
        """Codes de secours, montrés une seule fois."""
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM totp WHERE user_id=? AND enabled=0", (user_id,)).fetchone()
            if not row:
                raise StoreError("Recommencez l'activation.")
            data = self._unseal(row["data"])
            step = totp.matching_step(data["secret"], code, data["last"])
            if step is None:
                raise StoreError("Code incorrect. Vérifiez l'heure de votre téléphone.")
            codes = totp.recovery_codes()
            data |= {"last": step, "recovery": [totp.recovery_hash(c) for c in codes]}
            db.execute("UPDATE totp SET enabled=1, data=? WHERE user_id=?", (self._seal(data), user_id))
        return codes

    def use_code(self, user_id: int, code: str) -> bool:
        """Vérifie un code de l'application ou de secours, qui ne pourra plus resservir."""
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM totp WHERE user_id=? AND enabled=1", (user_id,)).fetchone()
            if not row:
                return False
            data, recovery = self._unseal(row["data"]), totp.recovery_hash(code)
            step = totp.matching_step(data["secret"], code, data["last"])
            if step is not None:
                data["last"] = step
            elif recovery in data["recovery"]:
                data["recovery"].remove(recovery)
            else:
                return False
            db.execute("UPDATE totp SET data=? WHERE user_id=?", (self._seal(data), user_id))
        return True

    def remove_totp(self, user_id: int) -> None:
        with self._db() as db:
            db.execute("DELETE FROM totp WHERE user_id=?", (user_id,))

    # --- Coffre -------------------------------------------------------------
    # data : salt et iterations (dérivation du mot de passe), key et recovery_key (clé du coffre, verrouillée par le mot
    # de passe et par la clé de récupération), recovery_hash (empreinte de la preuve de récupération).
    def get_vault(self, user_id: int) -> dict | None:
        with self._db() as db:
            row = db.execute("SELECT data FROM vaults WHERE user_id=?", (user_id,)).fetchone()
        return self._unseal(row["data"]) if row else None

    def find_vault(self, username: str) -> tuple[int, dict] | None:
        with self._db() as db:
            row = db.execute("SELECT v.user_id, v.data FROM vaults v JOIN users u ON u.id=v.user_id "
                             "WHERE u.username=? AND u.disabled=0", (username,)).fetchone()
        return (row["user_id"], self._unseal(row["data"])) if row else None

    def create_vault(self, user_id: int, proof: str, data: dict) -> None:
        """Le mot de passe est remplacé par la preuve calculée dans le navigateur : le serveur ne le reçoit plus."""
        hashed = _hasher.hash(proof)
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM vaults WHERE user_id=?", (user_id,)).fetchone():
                raise StoreError("Le coffre est déjà actif.")
            db.execute("INSERT INTO vaults VALUES (?,0,?)", (user_id, self._seal(data)))
            db.execute("UPDATE users SET password=? WHERE id=?", (hashed, user_id))
            db.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))

    def change_vault(self, user_id: int, changes: dict, proof: str | None = None) -> None:
        """Nouveau mot de passe (proof) ou nouvelle clé de récupération ; la clé du coffre ne change pas."""
        hashed = _hasher.hash(proof) if proof else None
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM vaults WHERE user_id=?", (user_id,)).fetchone()
            if not row:
                raise StoreError("Ce compte n'a pas de coffre.")
            db.execute("UPDATE vaults SET data=? WHERE user_id=?", (self._seal(self._unseal(row["data"]) | changes), user_id))
            if hashed:
                db.execute("UPDATE users SET password=? WHERE id=?", (hashed, user_id))
                db.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))

    def complete_vault(self, user_id: int) -> None:
        """Fin de la conversion : refusée s'il reste un contenu que le serveur saurait lire."""
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            blobs = [r[0] for r in db.execute(
                "SELECT data FROM identities WHERE user_id=:u UNION ALL SELECT meta FROM files WHERE user_id=:u UNION ALL "
                "SELECT i.name FROM images i JOIN identities p ON p.id=i.identity_id WHERE p.user_id=:u", {"u": user_id})]
            if not all(self.is_vault(self._unseal(b)) for b in blobs):
                raise StoreError("Conversion du coffre inachevée.")
            db.execute("UPDATE vaults SET complete=1 WHERE user_id=?", (user_id,))

    @staticmethod
    def is_vault(value) -> bool:
        return isinstance(value, dict) and set(value) == {"vault"}

    # --- Fichiers conservés ------------------------------------------------
    def list_files(self, user_id: int) -> list[dict]:
        with self._db() as db:
            rows = db.execute("SELECT id, meta, size, created_at FROM files WHERE user_id=? ORDER BY id DESC",
                              (user_id,)).fetchall()
        return [{"id": r["id"], **self._unseal(r["meta"]), "size": r["size"], "created_at": r["created_at"]} for r in rows]

    def new_file(self) -> files.Writer:
        if shutil.disk_usage(self.files_dir).free < 512 * 1024 * 1024:
            raise StoreError("Le disque du serveur est presque plein.")
        return files.Writer(self.files_dir, self._file_key)

    def keep_file(self, user_id: int, meta: dict, writer: files.Writer, replaces: int | None = None) -> int:
        """Enregistre un envoi terminé. En cas de refus, rien ne reste sur le disque.

        replaces : fichier du même compte dont celui-ci prend la place (conversion vers le coffre)."""
        path = writer.finish()
        try:
            with self._db() as db:
                db.execute("BEGIN IMMEDIATE")
                old, created = None, int(time.time())
                if replaces is not None:
                    old = db.execute("DELETE FROM files WHERE id=? AND user_id=? RETURNING disk_name, created_at",
                                     (replaces, user_id)).fetchone()
                    if not old:
                        raise StoreError("Fichier introuvable.")
                    created = old["created_at"]
                used, count = db.execute("SELECT COALESCE(SUM(size), 0), COUNT(*) FROM files WHERE user_id=?",
                                         (user_id,)).fetchone()
                if old is None and used + writer.size > self.quota:
                    raise StoreError(f"Espace personnel plein ({self.quota // 1048576} Mo) : supprimez des fichiers.")
                if count >= 2000:
                    raise StoreError("2000 fichiers maximum.")
                file_id = db.execute(
                    "INSERT INTO files(user_id, disk_name, meta, size, created_at) VALUES (?,?,?,?,?)",
                    (user_id, path.name, self._seal(meta), writer.size, created),
                ).lastrowid
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        if old:
            (self.files_dir / old["disk_name"]).unlink(missing_ok=True)
        return file_id

    def open_file(self, user_id: int, file_id: int):
        """(taille, contenu déchiffré au fil de l'eau) ou None."""
        with self._db() as db:
            row = db.execute("SELECT disk_name, size FROM files WHERE id=? AND user_id=?", (file_id, user_id)).fetchone()
        return (row["size"], files.read(self.files_dir / row["disk_name"], self._file_key)) if row else None

    def delete_file(self, user_id: int, file_id: int) -> None:
        with self._db() as db:
            row = db.execute("DELETE FROM files WHERE id=? AND user_id=? RETURNING disk_name", (file_id, user_id)).fetchone()
        if row:
            (self.files_dir / row["disk_name"]).unlink(missing_ok=True)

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
            "images": [{"id": i["id"], **self._image_name(i["name"])} for i in images if i["identity_id"] == r["id"]],
        } for r in rows]

    def _image_name(self, blob: bytes) -> dict:
        name = self._unseal(blob)
        return name if self.is_vault(name) else {"name": name}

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

    def add_image(self, user_id: int, identity_id: int, name: str | dict, png: bytes) -> int:
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM identities WHERE id=? AND user_id=?",
                              (identity_id, user_id)).fetchone():
                raise StoreError("Identité introuvable.")
            if db.execute("SELECT COUNT(*) FROM images WHERE identity_id=?", (identity_id,)).fetchone()[0] >= 10:
                raise StoreError("10 images maximum par identité.")
            return db.execute("INSERT INTO images(identity_id, name, data) VALUES (?,?,?)",
                              (identity_id, self._seal(name), self._fernet.encrypt(png))).lastrowid

    def seal_image(self, user_id: int, image_id: int, name: dict, data: bytes) -> None:
        """Remplace une image par sa version chiffrée dans le navigateur."""
        with self._db() as db:
            if not db.execute("UPDATE images SET name=?, data=? WHERE id=? AND identity_id IN "
                              "(SELECT id FROM identities WHERE user_id=?)",
                              (self._seal(name), self._fernet.encrypt(data), image_id, user_id)).rowcount:
                raise StoreError("Image introuvable.")

    def get_image(self, user_id: int, image_id: int) -> bytes | None:
        with self._db() as db:
            row = db.execute("SELECT i.data FROM images i JOIN identities p ON p.id=i.identity_id "
                             "WHERE i.id=? AND p.user_id=?", (image_id, user_id)).fetchone()
        return self._fernet.decrypt(row["data"]) if row else None

    def delete_image(self, user_id: int, image_id: int) -> None:
        with self._db() as db:
            db.execute("DELETE FROM images WHERE id=? AND identity_id IN "
                       "(SELECT id FROM identities WHERE user_id=?)", (image_id, user_id))
