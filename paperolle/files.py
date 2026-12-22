"""Fichiers conservés par les comptes autorisés, chiffrés par morceaux sur le disque.

Format : sel (16 octets), puis des morceaux AES-256-GCM. Chaque fichier a sa propre clé, dérivée de la clé du
serveur et du sel. Le numéro du morceau sert de nonce, et le dernier morceau est marqué : un fichier tronqué,
réordonné ou modifié est refusé à la lecture.
"""
import os
import secrets
from collections.abc import Iterator
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CHUNK = 1024 * 1024
TAG = 16


def _cipher(key: bytes, salt: bytes) -> AESGCM:
    return AESGCM(HKDF(SHA256(), 32, salt, b"paperolle files v1").derive(key))


class Writer:
    """Chiffre au fil de l'eau : le contenu en clair ne touche jamais le disque."""

    def __init__(self, folder: Path, key: bytes):
        self.name = secrets.token_hex(16)
        self.path = folder / f"{self.name}.part"
        self.size = 0
        salt = secrets.token_bytes(16)
        self._cipher, self._count, self._buffer = _cipher(key, salt), 0, bytearray()
        self._file = os.fdopen(os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600), "wb")
        self._file.write(salt)

    def write(self, data: bytes) -> None:
        self.size += len(data)
        self._buffer += data
        # Un morceau plein attend la suite : lui seul ne dit pas s'il est le dernier.
        while len(self._buffer) > CHUNK:
            self._seal(bytes(self._buffer[:CHUNK]), b"")
            del self._buffer[:CHUNK]

    def _seal(self, data: bytes, mark: bytes) -> None:
        self._file.write(self._cipher.encrypt(self._count.to_bytes(12, "big"), data, mark))
        self._count += 1

    def finish(self) -> Path:
        self._seal(bytes(self._buffer), b"fin")
        self._file.close()
        final = self.path.with_suffix("")
        self.path.replace(final)
        return final

    def abort(self) -> None:
        self._file.close()
        self.path.unlink(missing_ok=True)


def read(path: Path, key: bytes) -> Iterator[bytes]:
    with open(path, "rb") as f:
        cipher, count = _cipher(key, f.read(16)), 0
        block = f.read(CHUNK + TAG)
        while block:
            following = f.read(CHUNK + TAG)
            yield cipher.decrypt(count.to_bytes(12, "big"), block, b"" if following else b"fin")
            block, count = following, count + 1
