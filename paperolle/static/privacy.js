// Confidentialité et mentions légales d'une instance ouverte à tous. Doit rester fidèle à ce que fait le serveur.
import { fill, h } from "./ui.js";
import { state } from "./app.js";

const list = (...items) => h("ul", items.filter(Boolean).map((item) => h("li", item)));

export function privacyView(main) {
  const { user, legal } = state.server;
  const { name, contact, host, log_days: logs, backup_days: backups, session_days: days, registration, journal } = legal;
  fill(main, h("h1", "Confidentialité et mentions légales"),
    (name || contact || host) && [h("h2", "Mentions légales"), list(
      name && `Éditeur et responsable des données : ${name}`,
      contact && `Contact : ${contact}`,
      host && `Hébergeur : ${host}`)],

    h("h2", "Vos documents"),
    h("p", "Un document envoyé à un outil sert seulement à produire le résultat demandé. Lui et son résultat sont supprimés du serveur dès l'envoi du résultat. Ils ne sont ni lus, ni analysés à d'autres fins, ni transmis."),
    h("p", "Exception : un compte autorisé par l'administrateur peut choisir de conserver des fichiers. Ils sont alors chiffrés et restent jusqu'à leur suppression."),

    h("h2", "Données d'un compte"),
    list("Nom d'utilisateur, date de création et de dernière connexion.",
      "Mot de passe, sous forme d'empreinte : il ne peut pas être relu.",
      "Identités, signatures et images que vous enregistrez, chiffrées.",
      "Réglages et jeton du moteur IA, chiffrés, si vous en configurez un."),
    h("p", "Ces données servent uniquement à faire fonctionner votre compte et sont gardées tant qu'il existe. Elles ne sont ni vendues, ni cédées. La personne qui administre le serveur détient la clé de chiffrement : elle peut techniquement les lire."),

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
