// Écrans du coffre : proposition après connexion, ouverture, récupération, réglages.
import { actionButton, api, field, h, toast } from "./ui.js";
import { start, state } from "./app.js";
import { convert, prepare, recover, renewRecovery, supported, unlock } from "./vault.js";

const secretInput = (autocomplete) => h("input", { type: "password", autocomplete, required: true });
const submit = (action) => async (e) => {
  e.preventDefault();
  const button = e.target.querySelector("button.primary");
  button.disabled = true;
  try { await action(); } catch (error) { toast(error.message, true); } finally { button.disabled = false; }
};

/** Clé de récupération à noter, puis à ressaisir avant que quoi que ce soit ne change. */
function recoveryStep(prepared, label, done) {
  const typed = h("input", { autocomplete: "off", autocapitalize: "characters", spellcheck: false, required: true });
  return h("form", { onsubmit: submit(async () => {
    if (!prepared.matches(typed.value)) throw new Error("Ce n'est pas la clé affichée : vérifiez votre copie.");
    await prepared.activate();
    await done();
  }) },
    h("div.notice.secret", h("p", h("strong", "Votre clé de récupération")), h("p.recovery", h("code", prepared.recovery)),
      h("p", "Notez-la hors de cet appareil : papier, gestionnaire de mots de passe. Sans elle ni mot de passe, vos données sont perdues pour toujours, même pour l'administrateur."),
      h("div.actions", h("button", { type: "button", onclick: () => navigator.clipboard.writeText(prepared.recovery).then(() => toast("Copiée"), (e) => toast(e.message, true)) }, "Copier"))),
    field("Ressaisissez la clé que vous avez notée", typed), h("button.primary", label));
}

const activation = (prepared, say) => recoveryStep(prepared, "Activer le coffre", async () => {
  say("Chiffrement de vos données…");
  try { await convert({ ...state.server.user, vault: true }, say); } catch (e) { toast(`Conversion à reprendre : ${e.message}`, true); }
  state.offer = null;
  await start();
  toast("Coffre activé");
});

/** Après une connexion sans coffre : le mot de passe vient d'être saisi, il ne manque que la clé de récupération. */
export function offerView() {
  const later = async () => { state.offer = null; await start(); };
  const box = h("div");
  const say = (message) => box.replaceChildren(h("p", message), h("p.muted", "Gardez cette page ouverte."));
  try { box.append(activation(prepare(state.server.user, state.offer), say)); } catch (e) {
    box.append(h("p.notice", `${e.message} Changez-le dans « Compte », puis activez-y le coffre.`));
  }
  return h("div.login.wide", h("section",
    h("h1", "Protégez vos données"),
    h("p", "Avec le coffre, votre navigateur chiffre vos identités, signatures et fichiers conservés avant de les envoyer. Ni l'administrateur, ni une personne qui copierait le serveur ne peut les lire."),
    box, h("p.links", h("button.link", { type: "button", onclick: later }, "Plus tard"))));
}

/** Session ouverte, mais clé absente de ce navigateur. */
export function unlockView() {
  const password = secretInput("current-password");
  const user = state.server.user;
  return h("div.login", h("form", { onsubmit: submit(async () => { await unlock(user, password.value); await start(); }) },
    h("h1", "Coffre fermé"), h("p", `Connecté : ${user.username}. Votre mot de passe ouvre le coffre dans ce navigateur.`),
    field("Mot de passe", password), h("button.primary", "Ouvrir"),
    h("p.links", h("button.link", { type: "button", onclick: () => api("POST", "logout").then(start, (e) => toast(e.message, true)) }, "Se déconnecter"))));
}

export function recoverView() {
  const username = h("input", { autocomplete: "username", autocapitalize: "none", spellcheck: false, required: true });
  const key = h("input", { autocomplete: "off", autocapitalize: "characters", spellcheck: false, required: true });
  const [fresh, again] = [secretInput("new-password"), secretInput("new-password")];
  const code = h("input", { autocomplete: "one-time-code", autocapitalize: "none", spellcheck: false, maxLength: 40 });
  const codeField = h("label.field", { hidden: true }, h("span", "Code de l'application, ou code de secours"), code);
  return h("div.login", h("form", { onsubmit: submit(async () => {
    if (fresh.value !== again.value) throw new Error("Les deux mots de passe sont différents.");
    try { await recover(username.value.trim(), key.value, fresh.value, code.value); } catch (e) {
      if (e.data?.totp) { codeField.hidden = false; code.required = true; code.focus(); return; }
      code.value = "";
      throw e;
    }
    history.replaceState(null, "", "#home");
    await start();
    toast("Mot de passe changé, coffre rouvert");
  }) },
    h("h1", "Mot de passe perdu"), h("p.muted", "Réservé aux comptes avec coffre : la clé de récupération a été affichée à son activation."),
    field("Nom d'utilisateur", username), field("Clé de récupération", key),
    field("Nouveau mot de passe (12 caractères minimum)", fresh), field("Une seconde fois", again), codeField,
    h("button.primary", "Choisir ce mot de passe"), h("p.links", h("a", { href: "#login" }, "Retour à la connexion"))));
}

/** Dans « Compte ». */
export function vaultPanel() {
  const { user } = state.server;
  const box = h("div");
  const password = h("input", { type: "password", autocomplete: "current-password" });
  const say = (message) => box.replaceChildren(h("p", message), h("p.muted", "Gardez cette page ouverte."));
  if (!supported) box.append(h("p.notice", "Ce navigateur ne sait pas ouvrir un coffre (HTTPS nécessaire)."));
  else if (user.vault) {
    box.append(h("p.muted", "Actif : vos identités, signatures et fichiers conservés sont chiffrés dans ce navigateur. Le serveur ne peut pas les lire."),
      h("div.columns", field("Mot de passe", password)),
      actionButton("Nouvelle clé de récupération", async () => {
        const prepared = await renewRecovery(password.value);
        box.replaceChildren(recoveryStep(prepared, "Remplacer l'ancienne clé", async () => { toast("Clé de récupération remplacée"); await start(); }));
      }, "secondary"));
  } else {
    box.append(h("p.muted", "Votre navigateur chiffre vos identités, signatures et fichiers conservés avant de les envoyer : ni l'administrateur, ni une personne qui copierait le serveur ne peut les lire."),
      h("div.columns", field("Mot de passe", password)),
      actionButton("Activer", async () => {
        box.replaceChildren(activation(prepare(user, password.value), say));
      }));
  }
  return h("section", h("h2", "Coffre"), box);
}
