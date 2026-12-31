// Accueil : déposer des fichiers puis choisir quoi en faire, ou l'inverse.
import { fill, h, size } from "./ui.js";
import { closeFiles, state } from "./app.js";
import { dropZone } from "./tools.js";

const ACTIONS = {
  convert: ["Convertir", "Images, Word, Excel, e-mails, texte… en PDF"],
  merge: ["Assembler", "Plusieurs images, PDF ou documents en un seul PDF"],
  split: ["Découper", "Séparer un PDF ou en extraire des pages"],
  compress: ["Compresser", "Alléger un PDF pour l'envoyer"],
  edit: ["Modifier", "Texte, signature, images, rotation des pages"],
};

// Présentation écrite par le serveur dans la page d'une instance publique (seo.py) ; absente ailleurs.
const about = document.getElementById("about");

export function homeView(main) {
  const { files } = state;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  fill(main,
    h("h1", files.length ? "Que faire de ces fichiers ?" : about && !state.server.user ? "Outils PDF gratuits, sans compte" : "Que voulez-vous faire ?"),
    dropZone("puis choisissez une action, ou commencez par l'action"),
    files.length > 0 && h("p.muted", `${files.length} fichier${files.length > 1 ? "s" : ""} (${size(total)}) : ${files.map((f) => f.name).join(", ")} `,
      h("button.link", { onclick: () => closeFiles(files) }, "Tout fermer")),
    h("div.tiles", Object.entries(ACTIONS).map(([key, [title, text]]) =>
      h("a.tile", { href: `#${key}` }, h("strong", title), h("span", text)))),
    !state.server.user ? h("p.muted", "Modifier, assembler et découper se fait dans votre navigateur. Pour convertir un document ou compresser, le serveur le supprime dès le résultat envoyé. ",
      state.server.registration && [h("a", { href: "#register" }, "Créez un compte"), " pour garder vos identités et signatures."])
      : h("p", h("a", { href: "#identities" }, "Mes identités et signatures"), h("span.muted", " : à insérer d'un clic dans « Modifier ».")),
    !state.server.user && !files.length && about);
}
