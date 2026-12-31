// Point d'entrée : connexion, navigation, liste de fichiers partagée entre les outils.
import { api, h, session, toast } from "./ui.js";
import { accountView, identitiesView } from "./account.js";
import { adminView } from "./admin.js";
import { homeView } from "./home.js";
import { compressView, convertView, mergeView, splitView } from "./tools.js";
import { editorView, forget, hasEdits, hasUnsaved } from "./editor.js";
import { filesView } from "./files.js";
import { isPdf, isPhoto } from "./pdf.js";
import { privacyView, termsView } from "./privacy.js";
import { close as closeVault, convert, login, ready, supported } from "./vault.js";
import { offerView, recoverView, unlockView } from "./vaultview.js";

const root = document.getElementById("app");
export const TOOLS = {
  convert: ["Convertir", convertView], merge: ["Assembler", mergeView], split: ["Découper", splitView],
  compress: ["Compresser", compressView], edit: ["Modifier", editorView],
};
const PAGES = { home: ["Accueil", homeView], ...TOOLS, admin: ["Administration", adminView], files: ["Mes fichiers", filesView], identities: ["Identités", identitiesView], account: ["Compte", accountView], privacy: ["Confidentialité et mentions légales", privacyView], terms: ["Conditions d'utilisation", termsView] };

// files : fichiers ouverts, un par onglet ; active : onglet affiché ; skipped : décochés dans les listes.
// offer : mot de passe tout juste saisi, le temps de proposer le coffre ; locked : coffre à ouvrir.
export const state = { offer: null, locked: false, server: null, files: [], active: null, skipped: new Set(), results: [] };
let cleanup = null;
let owner = null; // compte à qui appartiennent les fichiers ouverts
let expired = false; // session finie en cours de route : l'écran de connexion cache le travail ouvert
const SIGN = { login: "Se connecter", register: "Créer un compte" };
const tabs = h("div.tabs", { role: "group", ariaLabel: "Fichiers ouverts" });
const currentPage = () => location.hash.slice(1);

export const go = (page) => { if (location.hash === `#${page}`) render(); else location.hash = page; };

export function addFiles(list) {
  const { max_upload_mb: max, max_files: count } = state.server;
  const before = state.files.length;
  for (const file of list) {
    if (state.files.length >= count) { toast(`${count} fichiers maximum.`, true); break; }
    // Une photo trop lourde sera réduite à l'envoi.
    if (file.size > max * 1048576 && !isPhoto(file)) toast(`« ${file.name} » dépasse ${max} Mo.`, true);
    else state.files.push(file);
  }
  const added = state.files.length > before;
  if (added) state.active = state.files[before];
  render();
  return added;
}

/** Affiche un fichier : dans l'outil en cours s'il travaille sur un seul fichier, sinon dans l'éditeur. */
export function activate(file) {
  state.active = file;
  if (["edit", "split"].includes(currentPage())) render();
  else go("edit");
}

/** Remplace un fichier ouvert par sa version convertie, dans le même onglet. */
export function replaceFile(old, file) {
  const index = state.files.indexOf(old);
  if (index < 0) state.files.push(file); else state.files[index] = file;
  state.active = file;
  render();
}

export function closeFiles(files) {
  const edited = files.filter(hasUnsaved);
  if (edited.length && !confirm(`Fermer et perdre les modifications de ${edited.map((f) => `« ${f.name} »`).join(", ")} ?`)) return;
  const index = state.files.indexOf(state.active);
  files.forEach((file) => { forget(file); state.skipped.delete(file); });
  state.files = state.files.filter((f) => !files.includes(f));
  if (!state.files.includes(state.active)) state.active = state.files[Math.min(Math.max(index, 0), state.files.length - 1)] || null;
  render();
}

export function drawTabs() {
  tabs.hidden = !state.files.length;
  const single = ["edit", "split"].includes(currentPage());
  const picker = h("input", { type: "file", multiple: true, hidden: true, onchange: () => addFiles(picker.files) });
  tabs.replaceChildren(...state.files.map((file) => {
    const edited = hasUnsaved(file);
    return h("div.tab" + (file === state.active && single ? ".on" : ""),
      h("button.open", { type: "button", title: edited ? `${file.name} (modifié)` : file.name, "aria-current": file === state.active && single ? "true" : undefined,
        onclick: () => activate(file), onauxclick: (e) => { if (e.button === 1) closeFiles([file]); } },
      edited && h("span.dot", { ariaLabel: "modifié", role: "img" }, "●"), h("span", file.name)),
      h("button.close", { type: "button", title: "Fermer", ariaLabel: `Fermer ${file.name}`, onclick: () => closeFiles([file]) }, "✕"));
  }), h("button.add", { type: "button", title: "Ouvrir des fichiers", ariaLabel: "Ouvrir des fichiers", onclick: () => picker.click() }, "+"), picker);
  tabs.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function render() {
  cleanup?.();
  cleanup = null;
  const wanted = currentPage();
  const { user, guests, registration, legal } = state.server;
  const reading = ["privacy", "terms"].includes(wanted) && legal && !expired;
  if (!user && !reading && (!guests || expired || Object.hasOwn(SIGN, wanted) || wanted === "recover")) {
    return root.replaceChildren(wanted === "recover" && !expired ? recoverView() : loginView());
  }
  if (user?.must_change) return root.replaceChildren(firstPasswordView());
  if (state.locked) return root.replaceChildren(unlockView());
  if (user && !user.vault && state.offer) return root.replaceChildren(offerView());
  // Sans compte : les outils seulement.
  const allowed = user ? { privacy: legal, terms: legal, admin: user.admin, files: user.can_store || user.has_files }
    : { privacy: legal, terms: legal, admin: false, files: false, identities: false, account: false };
  const current = Object.hasOwn(PAGES, wanted) && (allowed[wanted] ?? true) ? wanted : "home";
  const link = ([key, [label]]) => h("a", { href: `#${key}`, "aria-current": key === current ? "page" : undefined }, label);
  const main = h("main");
  root.replaceChildren(
    h("header",
      h("a.brand", { href: "#home", title: "Accueil", "aria-current": current === "home" ? "page" : undefined }, h("img", { src: "icon.svg", alt: "", width: 24, height: 24 }), state.server.app),
      h("nav", { ariaLabel: "Outils" }, Object.entries(TOOLS).map(link)),
      h("nav.side", { ariaLabel: "Compte" }, user
        ? [allowed.files && "files", "identities", user.admin && "admin", "account"].filter(Boolean).map((k) => link([k, PAGES[k]]))
        : ["login", registration && "register"].filter(Boolean).map((k) => link([k, [SIGN[k]]])))),
    tabs, main,
    h("footer", `${state.server.app} ${state.server.version} · ${allowed.files ? "seuls les fichiers de « Mes fichiers » sont conservés" : "aucun document conservé"} sur le serveur`,
      legal && [" · ", h("a", { href: "#privacy" }, PAGES.privacy[0]), " · ", h("a", { href: "#terms" }, PAGES.terms[0])],
      state.server.source && [" · ", h("a", { href: state.server.source, rel: "noreferrer" }, "code source")]));
  drawTabs();
  cleanup = PAGES[current][1](main) || null;
}

function loginView() {
  const { setup, registration, guests, legal, app } = state.server;
  const mode = setup ? "setup" : registration && currentPage() === "register" ? "register" : "login";
  const text = { setup: "Créer l'administrateur", ...SIGN }[mode];
  // Page quittée après une session expirée : le travail du compte ne reste pas ouvert pour le suivant.
  const asGuest = (e) => { if (expired) { e.preventDefault(); history.replaceState(null, "", "#home"); location.reload(); } };
  const username = h("input", { autocomplete: "username", required: true, autocapitalize: "none", spellcheck: false });
  const password = h("input", { type: "password", required: true, autocomplete: mode === "login" ? "current-password" : "new-password" });
  const again = h("input", { type: "password", required: true, autocomplete: "new-password" });
  if (mode !== "login") password.minLength = 12;
  const code = h("input", { required: true, autocomplete: "off" });
  const button = h("button.primary", text);
  const second = h("input", { autocomplete: "one-time-code", autocapitalize: "none", spellcheck: false, maxLength: 40 });
  const secondField = h("label.field", { hidden: true }, h("span", "Code de l'application, ou code de secours"), second);
  return h("div.login", h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      if (mode !== "login" && again.value !== password.value) return toast("Les deux mots de passe sont différents.", true);
      button.disabled = true;
      try {
        if (mode === "login") await login(username.value.trim(), password.value, second.value);
        else await api("POST", mode, { username: username.value.trim(), password: password.value, ...(mode === "setup" ? { code: code.value } : {}) });
        state.offer = supported ? password.value : null;
        if (Object.hasOwn(SIGN, currentPage())) history.replaceState(null, "", "#home");
        await start();
      } catch (error) {
        if (error.data?.totp) { secondField.hidden = false; second.required = true; second.focus(); } else { second.value = ""; toast(error.message, true); }
        button.disabled = false;
      }
    },
  },
    h("h1", h("img", { src: "icon.svg", alt: "", width: 32, height: 32 }), mode === "register" ? text : app),
    mode === "register" && h("p.muted", "Gratuit, sans adresse e-mail. Le compte garde vos identités et signatures, chiffrées, et permet le remplissage par IA avec votre propre jeton."),
    mode === "setup" && [h("p", "Première installation. Le code est affiché dans les journaux du serveur."), h("label.field", h("span", "Code d'installation"), code)],
    h("label.field", h("span", "Nom d'utilisateur"), username),
    h("label.field", h("span", mode === "login" ? "Mot de passe" : "Mot de passe (12 caractères minimum)"), password),
    mode === "login" && secondField,
    mode !== "login" && h("label.field", h("span", "Mot de passe, une seconde fois"), again),
    mode === "register" && h("p.muted.small", "Notez bien ce mot de passe : aucun e-mail ne permet de le retrouver. Une clé de récupération vous sera proposée ensuite."),
    mode === "register" && legal && h("p.muted.small", "En créant un compte, vous acceptez les ", h("a", { href: "#terms" }, "conditions d'utilisation"), "."),
    button,
    h("p.links",
      !setup && registration && (mode === "login" ? h("a", { href: "#register" }, "Créer un compte") : h("a", { href: "#login" }, "J'ai déjà un compte")),
      guests && h("a", { href: "#home", onclick: asGuest }, "Continuer sans compte"),
      mode === "login" && !expired && h("a", { href: "#recover" }, "Mot de passe perdu"),
      legal && !expired && h("a", { href: "#privacy" }, "Confidentialité"),
      legal && !expired && h("a", { href: "#terms" }, "Conditions"))));
}

/** Compte créé ou réinitialisé par un administrateur : le mot de passe provisoire doit être remplacé. */
function firstPasswordView() {
  const old = h("input", { type: "password", required: true, autocomplete: "current-password" });
  const fresh = h("input", { type: "password", required: true, minLength: 12, autocomplete: "new-password" });
  const attempt = (action) => async (e) => {
    e.preventDefault();
    try { await action(); await start(); } catch (error) { toast(error.message, true); }
  };
  return h("div.login", h("form", { onsubmit: attempt(async () => {
    await api("POST", "password", { current: old.value, password: fresh.value });
    state.offer = supported ? fresh.value : null;
  }) },
    h("h1", "Choisissez votre mot de passe"),
    h("p", `Bienvenue ${state.server.user.username}. Votre mot de passe actuel est provisoire.`),
    h("label.field", h("span", "Mot de passe provisoire"), old),
    h("label.field", h("span", "Nouveau mot de passe (12 caractères minimum)"), fresh),
    h("button.primary", "Continuer"),
    h("button.link", { type: "button", onclick: attempt(() => api("POST", "logout")) }, "Se déconnecter")));
}

export async function start() {
  state.server = await api("GET", "state");
  const { user } = state.server;
  // Session expirée puis autre compte dans la même page : ses prédécesseurs ne lui laissent rien.
  if (user && owner !== null && owner !== user.id) {
    state.files.forEach(forget);
    Object.assign(state, { files: [], active: null, skipped: new Set(), results: [] });
  }
  if (user) { owner = user.id; expired = false; }
  if (!user || user.vault) state.offer = null;
  if (!user) await closeVault();
  state.locked = Boolean(user?.vault) && !(await ready(user.id));
  render();
  // Activation interrompue : la conversion reprend où elle en était.
  if (user?.vault && !user.vault_complete && !state.locked) {
    await convert(user).then(render, (e) => toast(`Conversion du coffre à reprendre : ${e.message}`, true));
  }
}

session.onExpired = () => { if (state.server?.user) { state.server.user = null; expired = true; state.locked = false; closeVault(); render(); } };

window.addEventListener("hashchange", render);
window.addEventListener("beforeunload", (e) => { if (hasEdits()) e.preventDefault(); });
// Un fichier lâché à côté de la zone ne doit pas remplacer la page.
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  if (!e.dataTransfer.files.length) return;
  e.preventDefault();
  if (state.server?.user || (state.server?.guests && !expired)) addFiles(e.dataTransfer.files);
});
start().catch((e) => toast(e.message, true));
