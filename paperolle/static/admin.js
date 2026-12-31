// Administration : gestion des comptes.
import { actionButton, api, field, fill, h, size, toast } from "./ui.js";
import { guarded } from "./account.js";
import { start, state } from "./app.js";

const LETTERS = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sans l, I, O, 0, 1

function temporaryPassword() {
  const groups = [];
  while (groups.length < 4) {
    let group = "";
    while (group.length < 4) {
      const [n] = crypto.getRandomValues(new Uint8Array(1));
      if (n < 256 - (256 % LETTERS.length)) group += LETTERS[n % LETTERS.length]; // tirage sans biais
    }
    groups.push(group);
  }
  return groups.join("-");
}

const date = (seconds, empty) => (seconds
  ? new Date(seconds * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) : empty);

export function adminView(main) {
  const me = state.server.user;
  let users = [];
  const summary = h("p.muted");
  const search = h("input", { type: "search", placeholder: "Rechercher un compte", ariaLabel: "Rechercher un compte", oninput: () => draw() });
  const body = h("tbody");
  const secret = h("div"); // mot de passe provisoire, montré une seule fois

  const refresh = async () => {
    // SQLite renvoie 0 ou 1 : converti, sinon « 0 && … » afficherait un zéro.
    users = (await api("GET", "users")).map((u) => ({
      ...u, is_admin: Boolean(u.is_admin), disabled: Boolean(u.disabled), must_change: Boolean(u.must_change), can_store: Boolean(u.can_store), totp: Boolean(u.totp), vault: Boolean(u.vault),
    }));
    draw();
  };
  const act = (action, message) => guarded(async () => {
    if (await action() === false) return;
    if (message) toast(message);
    await refresh();
  });

  function reveal(username, password) {
    secret.replaceChildren(h("div.notice.secret",
      h("p", "Mot de passe provisoire de ", h("strong", username), " : ", h("code", password)),
      h("p", "À transmettre maintenant : il ne sera plus affiché. Un nouveau mot de passe sera demandé à la connexion."),
      h("div.actions",
        h("button", { onclick: guarded(async () => { await navigator.clipboard.writeText(password); toast("Copié"); }) }, "Copier"),
        h("button.link", { onclick: () => secret.replaceChildren() }, "Fermer"))));
    secret.scrollIntoView({ block: "nearest" });
  }

  function row(user) {
    const path = `users/${user.id}`;
    const self = user.id === me.id;
    const badges = [user.is_admin && h("span.badge", "administrateur"), user.disabled && h("span.badge.off", "désactivé"), user.totp && h("span.badge", "double authentification"), user.vault && h("span.badge", "coffre"),
      user.must_change && !user.disabled && h("span.badge.wait", "mot de passe provisoire")];
    return h("tr",
      h("td", h("strong", user.username), self && " (vous)", " ", badges),
      h("td", { "data-label": "Créé" }, date(user.created_at)),
      h("td", { "data-label": "Dernière connexion" }, date(user.last_login, "jamais")),
      h("td", { "data-label": "Sessions" }, String(user.sessions)),
      h("td", { "data-label": "Identités" }, String(user.identities)),
      h("td", { "data-label": "Fichiers" }, user.can_store || user.stored ? size(user.stored) : "non autorisés"),
      h("td", h("div.actions", h("button", {
        onclick: act(async () => {
          await api("PATCH", path, { can_store: !user.can_store });
          if (self) await start(); // l'onglet « Mes fichiers » apparaît aussitôt
        }, user.can_store ? "Ajout de fichiers arrêté, fichiers existants gardés" : "Stockage des fichiers autorisé"),
      }, user.can_store ? "Retirer le stockage" : "Autoriser le stockage"),
      self ? h("a", { href: "#account" }, "Mon compte") : [
        // Le mot de passe d'un coffre en est la clé : seul son propriétaire peut le changer.
        !user.vault && h("button", {
          onclick: act(async () => {
            if (!confirm(`Remplacer le mot de passe de « ${user.username} » et fermer ses sessions ?`)) return false;
            const password = temporaryPassword();
            await api("PATCH", path, { password });
            reveal(user.username, password);
          }),
        }, "Nouveau mot de passe"),
        h("button", { onclick: act(() => api("PATCH", path, { is_admin: !user.is_admin })) }, user.is_admin ? "Retirer admin" : "Rendre admin"),
        user.totp && h("button", {
          onclick: act(() => (confirm(`Retirer la double authentification de « ${user.username} » ? Son mot de passe suffira. Vérifiez d'abord que la demande vient bien de cette personne.`)
            ? api("PATCH", path, { remove_totp: true }) : false), "Double authentification retirée"),
        }, "Retirer la double authentification"),
        user.sessions > 0 && h("button", { onclick: act(() => api("POST", `${path}/logout`), "Sessions fermées") }, "Déconnecter"),
        h("button", { onclick: act(() => api("PATCH", path, { disabled: !user.disabled })) }, user.disabled ? "Réactiver" : "Désactiver"),
        h("button.danger", {
          onclick: act(() => (confirm(`Supprimer définitivement le compte « ${user.username} », ses identités, ses signatures et ses fichiers ?`)
            ? api("DELETE", path) : false)),
        }, "Supprimer")])));
  }

  function draw() {
    const wanted = search.value.trim().toLowerCase();
    const shown = users.filter((u) => u.username.toLowerCase().includes(wanted));
    body.replaceChildren(...shown.map(row));
    if (!shown.length) body.append(h("tr", h("td", { colSpan: 7 }, "Aucun compte trouvé.")));
    const off = users.filter((u) => u.disabled).length;
    summary.textContent = `${users.length} compte${users.length > 1 ? "s" : ""}, dont ${users.filter((u) => u.is_admin).length} administrateur(s)`
      + `${off ? ` et ${off} désactivé(s)` : ""}. Inscription libre : ${state.server.registration ? "ouverte" : "fermée"} (réglage ALLOW_REGISTRATION du serveur).`;
  }

  const username = h("input", { autocomplete: "off", autocapitalize: "none", spellcheck: false, maxLength: 64 });
  const isAdmin = h("input", { type: "checkbox" });
  fill(main, h("h1", "Administration"), summary,
    h("section.panel", h("h2", "Nouveau compte"),
      field("Nom d'utilisateur (ou adresse e-mail)", username),
      h("div.actions", actionButton("Créer le compte", async () => {
        const password = temporaryPassword();
        const name = username.value.trim();
        await api("POST", "users", { username: name, password, is_admin: isAdmin.checked });
        username.value = "";
        isAdmin.checked = false;
        reveal(name, password);
        await refresh();
      }), h("label.check", isAdmin, "administrateur")), secret),
    h("h2", "Comptes"), search,
    h("table.users", h("thead", h("tr", ["Compte", "Créé", "Dernière connexion", "Sessions", "Identités", "Fichiers", "Actions"].map((t) => h("th", { scope: "col" }, t)))), body),
    h("p.muted", "Les identités, signatures et fichiers des autres comptes ne sont pas consultables ici : seuls leur nombre ou leur taille sont affichés."));
  // Droits retirés entre-temps : l'état est relu.
  refresh().catch((e) => { toast(e.message, true); start(); });
}
