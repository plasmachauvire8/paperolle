"""Service de traitement : reçoit les tâches sur un socket Unix, sans aucun accès réseau.

Lancé avec : uvicorn paperolle.worker:app --uds /run/paperolle/worker.sock
"""
import json
from urllib.parse import quote

from starlette.applications import Starlette
from starlette.background import BackgroundTask
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Route

from .config import Settings
from .runner import JobError, Runner

settings = Settings()
runner = Runner(settings)


async def job(request: Request):
    # +1 : les paramètres voyagent aussi dans le formulaire.
    async with request.form(max_files=settings.max_files + 1, max_part_size=4 * 1024 * 1024) as form:
        files = [(f.filename or "", f.file) for f in form.getlist("files")]
        try:
            work, result = await runner.run(request.path_params["op"], json.loads(form["params"]), files)
        except JobError as e:
            return JSONResponse({"error": str(e)}, 422)
    return FileResponse(work / "out" / result["file"], media_type=result["media"],
                        headers={"X-Result": quote(json.dumps(result))},
                        background=BackgroundTask(runner.cleanup, work))


async def health(request: Request):
    return JSONResponse({"ok": True})


app = Starlette(routes=[Route("/jobs/{op}", job, methods=["POST"]), Route("/healthz", health)])
