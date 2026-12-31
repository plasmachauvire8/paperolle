// Confidentialité, mentions légales et conditions d'utilisation d'une instance ouverte à tous. Doit rester fidèle à ce que fait le serveur.
import { fill, h } from "./ui.js";
import { state } from "./app.js";

const list = (...items) => h("ul", items.filter(Boolean).map((item) => h("li", item)));

export function privacyView(main) {
  const { user, legal } = state.server;
  const { name, contact, host, log_days: logs, backup_days: backups, session_days: days, registration, journal } = legal;
  const secure = location.protocol === "https:";
  fill(main, h("h1", "Confidentialité et mentions légales"),
    (name || contact || host) && [h("h2", "Mentions légales"), list(
      name && `Éditeur et responsable des données : ${name}`,
      contact && `Contact : ${contact}`,
      host && `Hébergeur : ${host}`)],

    h("h2", "Vos documents"),
    h("p", "« Modifier », « Assembler », « Découper » et la conversion de photos JPEG, PNG ou WebP travaillent dans votre navigateur : le document, le texte et les signatures que vous y ajoutez ne sont pas envoyés."),
    h("p", "Passent par le serveur : « Compresser », la conversion des autres formats (Word, Excel, e-mails, HEIC, TIFF…), y compris au sein d'un assemblage, et les pages que vous faites analyser par IA. Si votre navigateur n'arrive pas à traiter un PDF, l'envoi vous est proposé et rien ne part sans votre accord."),
    h("p", "Un document envoyé sert seulement à produire le résultat demandé. Lui et son résultat sont supprimés du serveur dès l'envoi du résultat. Ils ne sont ni lus, ni analysés à d'autres fins, ni transmis."),
    h("p", "Exception : un compte autorisé par l'administrateur peut choisir de conserver des fichiers. Ils sont alors chiffrés, dans son navigateur s'il a activé le coffre, et restent jusqu'à leur suppression."),
    h("p", "Voir aussi les ", h("a", { href: "#terms" }, "conditions d'utilisation"), "."),

    h("h2", "Données d'un compte"),
    list("Nom d'utilisateur, date de création et de dernière connexion.",
      "Mot de passe, sous forme d'empreinte : il ne peut pas être relu.",
      "Identités, signatures et images que vous enregistrez, chiffrées.",
      "Réglages et jeton du moteur IA, chiffrés, si vous en configurez un."),
    h("p", "Ces données servent uniquement à faire fonctionner votre compte et sont gardées tant qu'il existe. Elles ne sont ni vendues, ni cédées. Sans coffre, la personne qui administre le serveur détient la clé de chiffrement : elle peut techniquement les lire. Avec le coffre, elle ne peut lire ni vos identités, ni vos signatures, ni vos fichiers conservés."),
    h("p", "Un IBAN, un numéro de pièce d'identité ou une signature sont sensibles : n'enregistrez que ce qui vous est utile."),

    h("h2", "Sécurité"),
    list(secure && "Échanges avec le serveur : chiffrés (HTTPS).",
      "Coffre, facultatif, proposé à la connexion : votre navigateur chiffre identités, signatures et fichiers conservés avant l'envoi (AES-256). La clé est protégée par votre mot de passe et par votre clé de récupération ; une fois le coffre activé, le serveur ne reçoit aucune des trois. Un mot de passe faible affaiblit cette protection.",
      "Sans coffre : ces mêmes données sont chiffrées par le serveur, qui en détient la clé.",
      "Ce que le coffre ne couvre pas : le jeton du moteur IA, chiffré par le serveur qui s'en sert ; les documents que vous envoyez au serveur (voir « Vos documents »), lus le temps du traitement ; un serveur piraté, qui pourrait vous envoyer une page modifiée.",
      "Ce qui a été enregistré avant l'activation du coffre peut subsister, sous son ancienne forme, dans les sauvegardes du serveur jusqu'à leur remplacement.",
      "Nom d'utilisateur, dates, nombre d'identités et d'images, taille des fichiers conservés et droits du compte : visibles de l'administrateur.",
      "Mot de passe : empreinte Argon2, jamais le mot de passe lui-même. Avec le coffre, il ne quitte plus votre navigateur. Les essais de connexion sont limités.",
      "Double authentification facultative, dans « Compte ». Son secret est chiffré, les codes de secours sont gardés sous forme d'empreintes.",
      "Session : jeton aléatoire, inaccessible aux scripts de la page. Changer de mot de passe ferme les autres sessions.",
      "Documents envoyés au serveur : traités en clair dans un espace temporaire, par un service séparé des comptes."),
    h("p", "Aucun système n'est infaillible. En cas de violation de données présentant un risque, la CNIL est prévenue dans les 72 heures et l'information est publiée sur ce site, puisqu'aucune adresse e-mail n'est demandée.",
      contact && " Pour signaler une faille ou un accès suspect, écrivez au contact ci-dessus."),

    h("h2", "Remplissage par IA"),
    h("p", "Si vous l'utilisez, l'image et le texte des pages analysées partent chez le fournisseur que vous avez choisi, avec les libellés de votre identité mais jamais leurs valeurs. Ses propres conditions s'appliquent, y compris pour un transfert hors de l'Union européenne. Rien n'est envoyé sans votre demande."),

    h("h2", "Cookie et journaux"),
    list(`Un seul cookie, nécessaire à la connexion, valable ${days} jours. Il n'est posé que si vous vous connectez.`,
      "Aucune publicité, aucun service tiers dans les pages.",
      `Adresse IP, date, page demandée, page de provenance et navigateur sont journalisés pour la sécurité et le suivi du site${logs ? `, pendant ${logs} jours environ` : ""}.`,
      journal && "Les actions le sont aussi : connexion, outil utilisé, nombre et taille des fichiers, durée, résultat et nom du compte. Jamais le contenu ni le nom des fichiers."),

    h("h2", "Vos droits"),
    h("p", "Vous pouvez consulter, corriger et supprimer vos données vous-même. ",
      user ? [h("a", { href: "#account" }, "La suppression du compte"), " efface"] : "La suppression du compte, dans « Compte », efface",
      ` aussitôt tout son contenu. Des copies peuvent subsister dans les sauvegardes du serveur${backups ? `, ${backups} jours au plus` : " jusqu'à leur remplacement"}.`),
    h("p", `Ces traitements reposent sur l'exécution du service que vous demandez et, pour les journaux, sur l'intérêt légitime à protéger le site et à suivre son usage. ${contact ? "Pour toute autre demande (accès, limitation, opposition, portabilité), écrivez au contact ci-dessus. " : ""}Vous pouvez aussi adresser une réclamation à la CNIL (cnil.fr).`),
    !user && registration && h("p", h("a", { href: "#register" }, "Créer un compte")));
}

export function termsView(main) {
  const { legal } = state.server;
  const { contact, registration } = legal;
  fill(main, h("h1", "Conditions d'utilisation"),
    h("p", `Utiliser ce site${registration ? " ou y créer un compte" : ""} vaut acceptation de ces conditions. Le traitement des données est décrit dans `,
      h("a", { href: "#privacy" }, "Confidentialité et mentions légales"), "."),

    h("h2", "Service"),
    h("p", "Outils PDF gratuits, fournis en l'état, sans garantie de disponibilité ni de résultat. Vérifiez chaque document produit avant de l'utiliser, en particulier les zones remplies par IA. Des limites de taille et de nombre s'appliquent."),

    h("h2", "Compte et mot de passe"),
    list("Choisissez un mot de passe propre à ce site et ne le communiquez pas : les actions faites avec votre compte sont présumées les vôtres, sauf preuve contraire.",
      "Aucune adresse e-mail n'est demandée : un mot de passe perdu ne peut pas être récupéré sans clé de récupération.",
      "Avec le coffre, gardez votre clé de récupération en lieu sûr. Si vous perdez à la fois le mot de passe et cette clé, vos identités, signatures et fichiers conservés sont définitivement perdus : ni l'administrateur ni l'éditeur ne peuvent les rétablir.",
      "La double authentification est facultative et conseillée si vous enregistrez un IBAN ou une signature. Gardez les codes de secours à part : sans eux ni téléphone, seul l'administrateur peut rouvrir le compte.",
      "Sur un ordinateur partagé, déconnectez-vous. En cas de doute, changez de mot de passe : les autres sessions sont fermées.",
      "L'identité du titulaire d'un compte n'est pas vérifiée."),

    h("h2", "Signatures et identités"),
    list("Une signature, un paraphe ou un tampon inséré est une image. Ce n'est pas une signature électronique avancée ou qualifiée au sens du règlement européen eIDAS : elle ne garantit ni l'identité du signataire, ni que le document n'a pas été modifié ensuite. Le site n'en conserve aucune preuve.",
      "Si un acte exige une signature certifiée, passez par un prestataire de confiance qualifié.",
      "N'enregistrez et n'utilisez que votre propre identité et votre propre signature, ou celles d'une personne ou société qui vous y a autorisé. Usurper une identité ou imiter une signature est puni par la loi.",
      "Toute personne qui reçoit un document signé peut en copier l'image de signature."),

    h("h2", "Vos documents"),
    list("Ils restent les vôtres. Vous devez avoir le droit de les traiter, y compris les données d'autres personnes qu'ils contiennent.",
      "Gardez toujours vos originaux. « Mes fichiers » n'est pas une sauvegarde : son contenu peut être perdu en cas de panne.",
      "Le remplissage par IA envoie les pages analysées à un fournisseur extérieur, choisi par vous et avec votre jeton : ne l'utilisez pas pour un document qui ne doit pas sortir."),

    h("h2", "Usages interdits"),
    list("Contenu ou usage illicite, faux documents, usurpation d'identité.",
      "Accès au compte d'autrui, contournement des limites, perturbation du service, envoi de fichiers malveillants."),
    h("p", "Un compte qui enfreint ces règles peut être suspendu ou supprimé."),

    h("h2", "Responsabilité"),
    h("p", "Dans les limites permises par la loi, l'éditeur ne répond pas des dommages dus à une perte de document, à une interruption, à un mot de passe divulgué ou à un document utilisé sans vérification. Rien ici ne limite les droits que la loi reconnaît aux consommateurs, ni ceux sur vos données personnelles."),
    h("p", "Ces conditions peuvent évoluer ; la version en ligne s'applique. Droit français.", contact && ` Contact : ${contact}`));
}
