// Point d'entrée : connexion, navigation, liste de fichiers partagée entre les outils.
import { api, h, session, toast } from "./ui.js";
import { accountView, identitiesView } from "./account.js";
import { adminView } from "./admin.js";
import { homeView } from "./home.js";
import { compressView, convertView, mergeView, splitView } from "./tools.js";
import { editorView, hasEdits } from "./editor.js";

const root = document.getElementById("app");
export const TOOLS = {
  convert: ["Convertir", convertView], merge: ["Assembler", mergeView], split: ["Découper", splitView],
  compress: ["Compresser", compressView], edit: ["Modifier", editorView],
};
const PAGES = { home: ["Accueil", homeView], ...TOOLS, admin: ["Administration", adminView], identities: ["Identités", identitiesView], account: ["Compte", accountView] };

export const state = { server: null, files: [], results: [] };
let cleanup = null;

export const go = (page) => { if (location.hash === `#${page}`) render(); else location.hash = page; };

export function addFiles(list) {
  const { max_upload_mb: max, max_files: count } = state.server;
  for (const file of list) {
    if (state.files.length >= count) { toast(`${count} fichiers maximum.`, true); break; }
    if (file.size > max * 1048576) toast(`« ${file.name} » dépasse ${max} Mo.`, true);
    else state.files.push(file);
  }
  render();
}

export function render() {
  cleanup?.();
  cleanup = null;
  if (!state.server.user) return root.replaceChildren(loginView());
  if (state.server.user.must_change) return root.replaceChildren(firstPasswordView());
  const { admin } = state.server.user;
  const wanted = location.hash.slice(1);
  const current = Object.hasOwn(PAGES, wanted) && (wanted !== "admin" || admin) ? wanted : "home";
  const link = ([key, [label]]) => h("a", { href: `#${key}`, "aria-current": key === current ? "page" : undefined }, label);
  const main = h("main");
  root.replaceChildren(
    h("header",
      h("a.brand", { href: "#home", title: "Accueil", "aria-current": current === "home" ? "page" : undefined }, h("img", { src: "icon.svg", alt: "", width: 24, height: 24 }), state.server.app),
      h("nav", { ariaLabel: "Outils" }, Object.entries(TOOLS).map(link)),
      h("nav.side", { ariaLabel: "Compte" }, ["identities", admin && "admin", "account"].filter(Boolean).map((k) => link([k, PAGES[k]])))),
    main,
    h("footer", `${state.server.app} ${state.server.version} · aucun document conservé sur le serveur`,
      state.server.source && [" · ", h("a", { href: state.server.source, rel: "noreferrer" }, "code source")]));
  cleanup = PAGES[current][1](main) || null;
}

function loginView() {
  const { setup, registration, app } = state.server;
  let mode = setup ? "setup" : "login";
  const box = h("div.login");
  const draw = () => {
    const text = { setup: "Créer l'administrateur", login: "Se connecter", register: "Créer un compte" }[mode];
    const username = h("input", { autocomplete: "username", required: true, autocapitalize: "none", spellcheck: false });
    const password = h("input", { type: "password", required: true, autocomplete: mode === "login" ? "current-password" : "new-password" });
    if (mode !== "login") password.minLength = 12;
    const code = h("input", { required: true, autocomplete: "off" });
    const button = h("button.primary", text);
    box.replaceChildren(h("form", {
      onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        try {
          await api("POST", mode, { username: username.value.trim(), password: password.value, ...(mode === "setup" ? { code: code.value } : {}) });
          await start();
        } catch (error) {
          toast(error.message, true);
          button.disabled = false;
        }
      },
    },
    h("h1", h("img", { src: "icon.svg", alt: "", width: 32, height: 32 }), app),
    mode === "setup" && [h("p", "Première installation. Le code est affiché dans les journaux du serveur."), h("label.field", h("span", "Code d'installation"), code)],
    h("label.field", h("span", "Nom d'utilisateur"), username),
    h("label.field", h("span", mode === "login" ? "Mot de passe" : "Mot de passe (12 caractères minimum)"), password),
    button,
    !setup && registration && h("button.link", { type: "button", onclick: () => { mode = mode === "login" ? "register" : "login"; draw(); } },
      mode === "login" ? "Créer un compte" : "J'ai déjà un compte")));
  };
  draw();
  return box;
}

/** Compte créé ou réinitialisé par un administrateur : le mot de passe provisoire doit être remplacé. */
function firstPasswordView() {
  const old = h("input", { type: "password", required: true, autocomplete: "current-password" });
  const fresh = h("input", { type: "password", required: true, minLength: 12, autocomplete: "new-password" });
  const attempt = (action) => async (e) => {
    e.preventDefault();
    try { await action(); await start(); } catch (error) { toast(error.message, true); }
  };
  return h("div.login", h("form", { onsubmit: attempt(() => api("POST", "password", { current: old.value, password: fresh.value })) },
    h("h1", "Choisissez votre mot de passe"),
    h("p", `Bienvenue ${state.server.user.username}. Votre mot de passe actuel est provisoire.`),
    h("label.field", h("span", "Mot de passe provisoire"), old),
    h("label.field", h("span", "Nouveau mot de passe (12 caractères minimum)"), fresh),
    h("button.primary", "Continuer"),
    h("button.link", { type: "button", onclick: attempt(() => api("POST", "logout")) }, "Se déconnecter")));
}

export async function start() {
  state.server = await api("GET", "state");
  document.title = state.server.app;
  render();
}

session.onExpired = () => { if (state.server?.user) { state.server.user = null; render(); } };

window.addEventListener("hashchange", render);
window.addEventListener("beforeunload", (e) => { if (hasEdits()) e.preventDefault(); });
// Un fichier lâché à côté de la zone ne doit pas remplacer la page.
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  if (!e.dataTransfer.files.length) return;
  e.preventDefault();
  if (state.server?.user) addFiles(e.dataTransfer.files);
});
start().catch((e) => toast(e.message, true));
