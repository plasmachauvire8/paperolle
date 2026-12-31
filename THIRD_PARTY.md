# Composants tiers

Ces composants gardent leur propre licence ; celle de Paperolle (`LICENSE.md`) ne s'y applique pas.

## Inclus dans ce dépôt

| Composant | Emplacement | Licence |
|---|---|---|
| pdf.js 6.5.438 (Mozilla) | `paperolle/static/vendor/pdfjs/` | Apache 2.0 (`LICENSE`), et licences des sous-dossiers `cmaps`, `standard_fonts`, `wasm`, `iccs` |
| @cantoo/pdf-lib 2.11.1, @pdf-lib/fontkit 1.1.1 | `paperolle/static/vendor/pdf-lib/` | MIT (`LICENSE`) |
| Liberation Sans 2, Tinos, Cousine, Caveat | `paperolle/fonts/` | SIL OFL 1.1 (`OFL.txt`) |

## Installés à la construction

FastAPI, Starlette, Pydantic, argon2-cffi, Markdown (MIT / BSD), Uvicorn, HTTPX, ReportLab, pillow-heif (BSD),
libheif (LGPL), Pillow (MIT-CMU), cryptography (Apache 2.0 / BSD), python-multipart (Apache 2.0),
pikepdf (MPL 2.0), qpdf (Apache 2.0), LibreOffice (MPL 2.0, programme séparé).
