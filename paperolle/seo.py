"""Référencement d'une instance publique (PUBLIC_URL + ALLOW_GUESTS) : page d'accueil, robots.txt, sitemap.xml, llms.txt.

Sans ces réglages, la page reste neutre et le serveur demande de ne pas être indexé. Les textes doivent rester
fidèles à ce que fait le serveur.
"""
import json
from html import escape
from pathlib import Path
from urllib.parse import urlsplit

from .config import Settings

INDEX = Path(__file__).parent / "static" / "index.html"
HEAD, BODY = "<!-- référencement -->", "<!-- présentation -->"
# Seules adresses proposées à l'indexation ; les autres gardent « noindex ».
INDEXED = {"/", "/llms.txt", "/og.png", "/icon-180.png", "/icon.svg"}

TOOLS = [
    ("convert", "Convertir en PDF", "images, Word, Excel, PowerPoint, LibreOffice, HTML, Markdown, e-mails et texte"),
    ("merge", "Assembler", "plusieurs images, PDF et documents réunis en un seul PDF, dans l'ordre et le sens voulus"),
    ("split", "Découper", "un PDF séparé par plages ou toutes les N pages, ou certaines pages extraites"),
    ("compress", "Compresser", "un PDF allégé pour l'envoyer, avec trois niveaux au choix"),
    ("edit", "Modifier", "texte, signature ou image ajoutés ; pages tournées, déplacées ou supprimées"),
]


def public(settings: Settings) -> bool:
    return bool(settings.public_url and settings.allow_guests)


def _base(settings: Settings) -> str:
    parts = urlsplit(settings.public_url)
    if parts.scheme not in ("http", "https") or not parts.netloc or parts.path.strip("/") or parts.query or parts.fragment:
        raise ValueError("PUBLIC_URL : adresse complète et sans chemin attendue, par exemple https://pdf.example.org")
    return f"{parts.scheme}://{parts.netloc}/"


def _description(settings: Settings) -> str:
    return ("Convertissez, assemblez, découpez, compressez et modifiez vos PDF en ligne. Gratuit, sans compte ni "
            "publicité : l'essentiel se fait dans votre navigateur, sans envoyer vos documents.")


def _questions(settings: Settings) -> list[tuple[str, str]]:
    limit = min(settings.guest_upload_mb, settings.max_upload_mb)
    rows = [
        ("Faut-il créer un compte ?", "Non, les cinq outils fonctionnent sans compte."
         + (" Un compte gratuit, sans adresse e-mail, sert à garder ses coordonnées et ses signatures, et à utiliser le "
            "remplissage par IA avec son propre jeton." if settings.allow_registration else "")),
        ("Que deviennent mes documents ?", "Modifier, assembler et découper des PDF et des photos se fait dans votre "
         "navigateur : rien n'est envoyé. La conversion d'autres formats et la compression passent par le serveur, qui "
         "supprime le document dès le résultat envoyé. Seul un compte autorisé par l'administrateur peut choisir d'en conserver, chiffrés."),
        ("Quelle est la taille maximale ?", f"{limit} Mo par envoi sans compte"
         + (f", {settings.max_upload_mb} Mo avec un compte." if settings.allow_registration else ".")),
        ("La signature a-t-elle une valeur certifiée ?", "Non. La signature insérée est une image, pas une signature "
         "électronique certifiée."),
    ]
    if settings.source_url:
        rows.append(("Peut-on installer l'outil chez soi ?", "Oui. Le code source est public et s'installe avec Docker. "
                     "L'usage est gratuit, y compris au sein d'une entreprise ; la revente est interdite."))
    return rows


def _structured(settings: Settings, base: str) -> str:
    data = {"@context": "https://schema.org", "@graph": [
        {"@type": "WebSite", "@id": base + "#site", "url": base, "name": settings.app_name, "inLanguage": "fr"},
        {"@type": "WebApplication", "@id": base + "#app", "url": base, "name": settings.app_name,
         "description": _description(settings), "applicationCategory": "UtilitiesApplication", "operatingSystem": "Web",
         "browserRequirements": "JavaScript", "inLanguage": "fr", "isAccessibleForFree": True, "image": base + "og.png",
         "featureList": [f"{title} : {text}" for _, title, text in TOOLS],
         "offers": {"@type": "Offer", "price": "0", "priceCurrency": "EUR"}},
        {"@type": "FAQPage", "@id": base + "#faq", "inLanguage": "fr", "mainEntity": [
            {"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a}}
            for q, a in _questions(settings)]},
    ]}
    # « < » échappé : un réglage ne peut pas fermer la balise script.
    return json.dumps(data, ensure_ascii=False).replace("<", "\\u003c")


def index_page(settings: Settings) -> str:
    page, name = INDEX.read_text(encoding="utf-8"), escape(settings.app_name)
    if not public(settings):
        return page.replace(HEAD, f"<title>{name}</title>").replace(BODY, "")
    base, text = escape(_base(settings)), escape(_description(settings))
    title = f"{name} – Outils PDF gratuits en ligne, sans compte"
    head = f"""<title>{title}</title>
<meta name="description" content="{text}">
<link rel="canonical" href="{base}">
<link rel="apple-touch-icon" href="icon-180.png">
<meta property="og:type" content="website">
<meta property="og:locale" content="fr_FR">
<meta property="og:site_name" content="{name}">
<meta property="og:title" content="{title}">
<meta property="og:description" content="{text}">
<meta property="og:url" content="{base}">
<meta property="og:image" content="{base}og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">{_structured(settings, _base(settings))}</script>"""
    tools = "".join(f'<li><a href="#{key}">{escape(title)}</a> : {escape(detail)}.</li>' for key, title, detail in TOOLS)
    questions = "".join(f"<h3>{escape(q)}</h3><p>{escape(a)}</p>" for q, a in _questions(settings))
    source = (f'<p><a href="{escape(settings.source_url)}" rel="noreferrer">Code source et installation</a></p>'
              if settings.source_url else "")
    # Présent dès le HTML pour les robots sans JavaScript ; l'accueil le reprend ensuite sous les outils.
    body = f"""<main><h1>Outils PDF gratuits, sans compte</h1>
<section id="about"><h2>Tout pour vos PDF, au même endroit</h2><p>{text}</p><ul>{tools}</ul>
<h2>Questions fréquentes</h2>{questions}{source}</section></main>"""
    return page.replace(HEAD, head).replace(BODY, body)


def text_pages(settings: Settings) -> dict[str, tuple[str, str]]:
    """Adresse → (type, contenu). Vide pour une instance privée."""
    if not public(settings):
        return {}
    base, name = _base(settings), settings.app_name
    # /api/state est nécessaire à l'affichage de la page par les moteurs qui exécutent le JavaScript.
    robots = f"User-agent: *\nAllow: /api/state\nDisallow: /api/\n\nSitemap: {base}sitemap.xml\n"
    sitemap = ('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
               f"<url><loc>{escape(base)}</loc></url>\n</urlset>\n")
    lines = [f"# {name}", "", f"> {_description(settings)}", "",
             f"Application web en français : {base}", "", "## Outils", "",
             *(f"- [{title}]({base}#{key}) : {text}." for key, title, text in TOOLS), "", "## Questions fréquentes", "",
             *(f"- {q} {a}" for q, a in _questions(settings)), "", "## Liens", "",
             f"- [Confidentialité et mentions légales]({base}#privacy)", f"- [Conditions d'utilisation]({base}#terms)",
             *([f"- [Code source]({settings.source_url})"] if settings.source_url else [])]
    return {"/robots.txt": ("text/plain", robots), "/sitemap.xml": ("application/xml", sitemap),
            "/llms.txt": ("text/plain", "\n".join(lines) + "\n")}
