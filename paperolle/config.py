"""Configuration, lue uniquement dans l'environnement (voir .env.example)."""
import os
from dataclasses import dataclass, field
from pathlib import Path


def _bool(name: str, default: bool) -> bool:
    return os.environ.get(name, str(default)).strip().lower() in ("1", "true", "yes", "on")


def _int(name: str, default: int) -> int:
    return int(os.environ.get(name) or default)


@dataclass
class Settings:
    app_name: str = field(default_factory=lambda: os.environ.get("APP_NAME") or "Paperolle")
    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("DATA_DIR") or "data"))
    # Clé de chiffrement des identités et signatures. Vide : générée dans DATA_DIR/secret.key.
    secret_key: str = field(default_factory=lambda: os.environ.get("SECRET_KEY", ""))
    # Socket Unix du conteneur de traitement. Vide : traitement en local (développement).
    worker_socket: str = field(default_factory=lambda: os.environ.get("WORKER_SOCKET", ""))
    allow_registration: bool = field(default_factory=lambda: _bool("ALLOW_REGISTRATION", False))
    # Outils PDF utilisables sans compte ; identités, mode vision et fichiers conservés restent réservés aux comptes.
    allow_guests: bool = field(default_factory=lambda: _bool("ALLOW_GUESTS", False))
    guest_upload_mb: int = field(default_factory=lambda: _int("GUEST_UPLOAD_MB", 50))
    guest_jobs_per_hour: int = field(default_factory=lambda: _int("GUEST_JOBS_PER_HOUR", 40))
    cookie_secure: bool = field(default_factory=lambda: _bool("COOKIE_SECURE", True))
    session_days: int = field(default_factory=lambda: _int("SESSION_DAYS", 14))
    max_upload_mb: int = field(default_factory=lambda: _int("MAX_UPLOAD_MB", 200))
    max_files: int = field(default_factory=lambda: _int("MAX_FILES", 100))
    max_pages: int = field(default_factory=lambda: _int("MAX_PAGES", 2000))
    job_timeout: int = field(default_factory=lambda: _int("JOB_TIMEOUT", 180))
    job_memory_mb: int = field(default_factory=lambda: _int("JOB_MEMORY_MB", 4096))
    max_jobs: int = field(default_factory=lambda: _int("MAX_JOBS", 3))
    jobs_per_hour: int = field(default_factory=lambda: _int("JOBS_PER_HOUR", 300))
    # Moteurs IA du réseau local (Ollama…). Fermé par défaut : un compte pourrait sonder le réseau du serveur.
    ai_allow_private: bool = field(default_factory=lambda: _bool("AI_ALLOW_PRIVATE", False))
    # Espace personnel de chaque compte autorisé par un administrateur
    storage_quota_mb: int = field(default_factory=lambda: _int("STORAGE_QUOTA_MB", 500))
    # Instance ouverte à tous : page « Confidentialité et mentions légales »
    legal_name: str = field(default_factory=lambda: os.environ.get("LEGAL_NAME", "").strip())
    legal_contact: str = field(default_factory=lambda: os.environ.get("LEGAL_CONTACT", "").strip())
    legal_host: str = field(default_factory=lambda: os.environ.get("LEGAL_HOST", "").strip())
    log_days: int = field(default_factory=lambda: _int("LOG_DAYS", 0))
    backup_days: int = field(default_factory=lambda: _int("BACKUP_DAYS", 0))
    # Journal d'activité (JSON Lines) pour un outil de supervision. Vide : aucun.
    event_log: str = field(default_factory=lambda: os.environ.get("EVENT_LOG", "").strip())
    event_instance: str = field(default_factory=lambda: os.environ.get("EVENT_INSTANCE", "").strip())
    # Adresse publique : avec ALLOW_GUESTS, ouvre la page d'accueil aux moteurs de recherche (voir seo.py).
    public_url: str = field(default_factory=lambda: os.environ.get("PUBLIC_URL", "").strip())
    source_url: str = field(default_factory=lambda: os.environ.get("SOURCE_URL", ""))

    @property
    def max_upload(self) -> int:
        return self.max_upload_mb * 1024 * 1024
