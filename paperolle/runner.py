"""Lance une opération dans un sous-processus jetable, avec délai et mémoire limités.

Les fichiers reçus ne sont jamais analysés dans le processus web : un fichier piégé ne fait
tomber que sa propre tâche.
"""
import asyncio
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import BinaryIO

from .config import Settings


class JobError(Exception):
    """Erreur destinée à l'utilisateur."""


class Runner:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._slots = threading.BoundedSemaphore(settings.max_jobs)

    async def run(self, op: str, params: dict, files: list[tuple[str, BinaryIO]]) -> tuple[Path, dict]:
        """Renvoie (dossier de travail, résultat). L'appelant supprime le dossier avec cleanup()."""
        return await asyncio.to_thread(self._run, op, params, files)

    def _run(self, op, params, files):
        if not self._slots.acquire(timeout=60):
            raise JobError("Serveur occupé, réessayez dans un instant.")
        work = Path(tempfile.mkdtemp(prefix="ppl-"))
        try:
            names = []
            (work / "in").mkdir()
            for i, (name, src) in enumerate(files):
                with open(work / "in" / str(i), "wb") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)
                names.append(name)
            job = {"op": op, "params": params, "names": names,
                   "max_pages": self.settings.max_pages, "memory_mb": self.settings.job_memory_mb}
            (work / "job.json").write_text(json.dumps(job), encoding="utf-8")
            self._spawn(work)
            result = json.loads((work / "result.json").read_text(encoding="utf-8"))
            if "error" in result:
                raise JobError(result["error"])
            return work, result
        except BaseException:
            self.cleanup(work)
            raise
        finally:
            self._slots.release()

    def _spawn(self, work: Path) -> None:
        # Environnement réduit : aucun secret de l'application n'est transmis à la tâche.
        keep = ("PATH", "SYSTEMROOT", "LANG", "LC_ALL", "PYTHONPATH", "LD_LIBRARY_PATH")
        env = {k: os.environ[k] for k in keep if k in os.environ}
        env |= {"HOME": str(work), "TMPDIR": str(work), "TEMP": str(work), "TMP": str(work),
                "PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1"}
        proc = subprocess.Popen(
            [sys.executable, "-m", "paperolle.jobs", str(work)],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            cwd=Path(__file__).resolve().parent.parent, start_new_session=True,
        )
        try:
            _, err = proc.communicate(timeout=self.settings.job_timeout)
        except subprocess.TimeoutExpired:
            raise JobError("Traitement trop long, interrompu.") from None
        finally:
            self._kill(proc)
        if not (work / "result.json").exists():
            # Le détail reste dans les journaux ; il ne contient pas le nom des fichiers.
            print(f"tâche en échec (code {proc.returncode}) : {err.decode(errors='replace')[-800:]}", file=sys.stderr)
            raise JobError("Le fichier n'a pas pu être traité (abîmé ou trop lourd).")

    @staticmethod
    def _kill(proc: subprocess.Popen) -> None:
        # Tue aussi les processus enfants (LibreOffice).
        try:
            if os.name == "posix":
                os.killpg(proc.pid, signal.SIGKILL)
            elif proc.poll() is None:
                proc.kill()
        except (ProcessLookupError, PermissionError):
            pass
        proc.wait()

    @staticmethod
    def cleanup(work: Path) -> None:
        shutil.rmtree(work, ignore_errors=True)
