# Paperolle

Outils PDF simples et rapides, à héberger chez soi.

- **Convertir** : images, Word, Excel, PowerPoint, LibreOffice, HTML, Markdown, e-mails, texte…
- **Assembler** : images, PDF et documents mélangés en un seul PDF, avec ordre et rotation
- **Découper** : par plages, par extraction de pages ou toutes les N pages
- **Compresser** : trois niveaux
- **Modifier** : ajouter du texte, une signature ou une image, les tourner ; tourner, déplacer, supprimer des pages
- **Onglets** : plusieurs fichiers ouverts à la fois
- **Mes fichiers** : espace personnel chiffré, pour les comptes autorisés par l'administrateur
- **Identités** : coordonnées, signatures et tampons de chaque personne ou société, insérés d'un clic

*Self-hosted PDF tools (French UI). Source-available: free to use, also inside a company; no resale. See [License](#licence).*

## Installation

Il faut Docker avec Compose 2.24 ou plus récent. Compter 1,1 Go pour l'image.

```sh
cp .env.example .env      # puis adapter
docker compose up -d --build
docker compose logs app   # affiche le code de première installation
```

Ouvrir ensuite http://localhost:8080, saisir le code et créer l'administrateur, qui gère les autres comptes dans
« Administration ». Ailleurs que sur `localhost`, la connexion exige HTTPS. Exemple avec nginx :

```nginx
server {
    listen 443 ssl;
    server_name pdf.example.org;
    # ssl_certificate …

    client_max_body_size 210m;   # un peu plus que MAX_UPLOAD_MB
    proxy_read_timeout 300s;     # plus que JOB_TIMEOUT

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Renseigner `FORWARDED_ALLOW_IPS` avec l'adresse du proxy vue par le conteneur. Sans cela, tous les visiteurs
partagent la même limite d'essais de connexion.

Tous les réglages sont décrits dans [.env.example](.env.example). Pour une instance ouverte à tous :
`ALLOW_REGISTRATION=true` (page d'inscription) et `ALLOW_GUESTS=true` (outils PDF sans compte), les mentions légales (`LEGAL_NAME`, `LEGAL_CONTACT`,
`LEGAL_HOST`, `LOG_DAYS`, `BACKUP_DAYS`), l'adresse publique pour le référencement (`PUBLIC_URL`)
et des limites (`MAX_UPLOAD_MB`, `JOBS_PER_HOUR`…) adaptées à la machine.

### Journal d'activité

`EVENT_LOG` écrit une ligne JSON par action (connexion, outil, analyse IA, administration…) : date, adresse IP, compte,
navigateur, outil, tailles, durée et résultat. Ni contenu ni nom de fichier. Rien n'est écrit par défaut.

### Téléphone et codes de secours perdus

« Administration » retire la double authentification d'un compte. Si c'est celui du seul administrateur :

```sh
docker compose exec app python -c "import sqlite3; d = sqlite3.connect('/data/paperolle.db'); d.execute('DELETE FROM totp WHERE user_id=(SELECT id FROM users WHERE username=?)', ('admin',)); d.commit()"
```

### Fichiers temporaires du proxy

nginx peut écrire en clair sur le disque, le temps d'une requête, les envois et les résultats volumineux. Pour l'éviter :
`client_body_temp_path` vers un dossier en mémoire (tmpfs) et `proxy_max_temp_file_size 0`.

### Sauvegarde

Le volume `data` contient la base (`paperolle.db`), les fichiers conservés (`files/`) et, si `SECRET_KEY` est vide, la clé `secret.key`. Sans la clé,
les identités, signatures et fichiers sont illisibles : la sauvegarder, de préférence à part.

## Mode vision (IA, facultatif)

Dans « Modifier », un moteur d'IA repère les zones à remplir : celles que l'identité choisie connaît sont remplies, les
autres sont surlignées et se remplissent d'un clic (`Tab` passe à la suivante). Une case se coche et se décoche au clic, sa
zone reste en place. Changer d'identité met à jour les zones sans nouvelle analyse. Une signature ou un paraphe n'est
jamais posé sans clic ; le paraphe est dessiné avec les initiales du signataire, sauf si l'identité a une image nommée
« paraphe ».
« Fait à … » reçoit la ville de l'identité et « le … » la date du jour. Le nombre de tokens et le coût en dollars
s'affichent après chaque analyse. Le coût est celui donné par le moteur (OpenRouter), sinon une estimation d'après le
tarif du modèle : saisi dans « Compte » ou, à défaut, lu dans la liste publique d'OpenRouter, sans rien lui transmettre.

Rien n'est actif par défaut. Chaque compte choisit son moteur dans « Compte » (Claude, OpenAI, Mistral, Gemini,
OpenRouter ou adresse personnalisée) et saisit son jeton. Pour un moteur du réseau local comme Ollama :
`AI_ALLOW_PRIVATE=true`.

## Sécurité et confidentialité

- « Modifier », « Assembler », « Découper » et la conversion de photos se font dans le navigateur : rien n'est envoyé. Une
  page retirée disparaît vraiment du fichier. Le serveur ne sert qu'à compresser, à convertir les autres formats et, avec
  l'accord de la personne, à traiter un PDF que le navigateur ne sait pas lire. Ces documents y sont supprimés dès le
  résultat envoyé. Seul un compte autorisé peut en conserver, par un choix
  explicite, dans « Mes fichiers » : ils sont chiffrés sur le disque (AES-256-GCM), dans la limite de
  `STORAGE_QUOTA_MB` par compte.
- Les fichiers sont traités dans un conteneur sans réseau, sans accès aux comptes ni aux identités, chaque tâche dans
  un processus limité en temps et en mémoire.
- Identités et signatures sont chiffrées en base et visibles de leur seul propriétaire dans l'application. La
  personne qui administre le serveur détient la clé : elle peut techniquement les lire, sauf si le compte a un coffre.
- **Coffre**, facultatif, proposé à la connexion : le navigateur chiffre identités, signatures et fichiers conservés avant
  l'envoi. Mot de passe → PBKDF2 (un million de tours) → une preuve, seule envoyée au serveur, et un verrou qui protège la
  clé du coffre. Une clé de récupération la protège aussi ; les deux perdus, les données le sont. L'administrateur ne peut
  pas réinitialiser le mot de passe d'un tel compte. Non couverts : le jeton IA, les documents envoyés au serveur, un
  serveur piraté qui enverrait une page modifiée. HTTPS nécessaire.
- Mots de passe hachés avec Argon2, mots de passe devinables refusés, double authentification
  facultative (application d'authentification et codes de secours), essais de connexion limités, inscriptions et accès sans compte fermés par défaut.
- Le mode vision envoie au moteur choisi l'image et le texte des pages analysées, ainsi que les libellés de l'identité,
  jamais leurs valeurs. Le jeton est chiffré en base et ne ressort pas de l'API.
- Chacun peut supprimer son compte et tout son contenu dans « Compte ». Les sauvegardes du serveur ne sont pas
  concernées : à la personne qui administre de les renouveler.
- Une signature insérée est une image, pas une signature électronique certifiée.

Pour signaler une faille : onglet « Security » du dépôt GitHub, pas de ticket public.

## Développement

```sh
python -m venv .venv
.venv/bin/pip install -r requirements-dev.txt     # Windows : .venv\Scripts\pip
.venv/bin/python -m pytest -n auto
COOKIE_SECURE=false .venv/bin/uvicorn paperolle.main:create_app --factory --reload
```

Sans `WORKER_SOCKET`, les fichiers sont traités sans isolation réseau : à réserver au développement. Les conversions
bureautiques demandent LibreOffice, les tests des outils du navigateur Node.js ; ils sont ignorés s'il est absent.

| Fichier | Rôle |
|---|---|
| `paperolle/main.py` | API web, sessions, protections |
| `paperolle/store.py` | Base SQLite, chiffrement |
| `paperolle/static/local.js` | PDF traités dans le navigateur ; même rendu que `jobs.py`, à changer ensemble |
| `paperolle/static/vault.js` | Coffre : chiffrement dans le navigateur |
| `paperolle/totp.py` | Double authentification |
| `paperolle/files.py` | Chiffrement des fichiers conservés |
| `paperolle/runner.py`, `worker.py` | Lancement isolé des tâches |
| `paperolle/jobs.py` | Opérations sur les fichiers |
| `paperolle/seo.py` | Référencement d'une instance publique |
| `paperolle/ai.py` | Mode vision : appel du moteur d'IA |
| `paperolle/static/` | Interface, sans étape de construction |

## Licence

Le code est public, l'auteur garde ses droits. Ce n'est pas une licence « open source » au sens de l'OSI.

- **Application** : [Sustainable Use License](LICENSE_USE.md)
  - permis : l'utiliser et la modifier gratuitement, chez soi, en association ou **au sein de son entreprise** ;
    la partager gratuitement à des fins non commerciales ;
  - interdit sans accord de l'auteur : **la vendre**, la proposer comme service payant, l'intégrer à une offre
    commerciale.
- **Modules pour entreprises** (dossier `paperolle_license/`, vide pour l'instant) :
  [Licence Paperolle](LICENSE_PAPEROLLE.md), code lisible, abonnement obligatoire en production.
- **Nom et logo** : [réservés](TRADEMARK.md).

Le texte de la licence fait foi. Détail : [LICENSE.md](LICENSE.md). Composants tiers : [THIRD_PARTY.md](THIRD_PARTY.md).
