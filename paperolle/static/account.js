// Identités et mot de passe.
import { actionButton, api, field, fill, h, toast } from "./ui.js";
import { start, state } from "./app.js";
import { enginePanel } from "./engine.js";
import { PRESETS, topicOf } from "./identity.js";

const KINDS = { person: "Personne", company: "Société" };

export const guarded = (action) => async (...args) => {
  try { await action(...args); } catch (e) { toast(e.message, true); }
};

// --- Identités ---
export function identitiesView(main) {
  const list = h("div");
  const refresh = async (openId) => {
    const items = await api("GET", "identities");
    list.replaceChildren(...items.map((i) => identityCard(i, refresh, i.id === openId)));
    if (!items.length) list.append(h("p.notice", "Aucune identité pour l'instant. Créez-en une pour vous, une autre pour votre société."));
  };
  const create = (kind) => guarded(async () => {
    const { id } = await api("POST", "identities", {
      name: kind === "person" ? "Moi" : "Ma société", kind, fields: PRESETS[kind].base.map((label) => ({ label, value: "" })),
    });
    await refresh(id);
  });
  fill(main, h("h1", "Identités"),
    h("p.muted", "Coordonnées et signatures à insérer d'un clic dans « Modifier ». Elles sont chiffrées sur le serveur et visibles de vous seul."),
    h("div.actions", h("button", { onclick: create("person") }, "+ Personne"), h("button", { onclick: create("company") }, "+ Société")), list);
  guarded(refresh)();
}

function identityCard(identity, refresh, open) {
  const name = h("input", { value: identity.name, maxLength: 80, required: true });
  const rows = h("div.fields");
  const addRow = ({ label, value }) => {
    const row = h("div.pair",
      h("input.key", { value: label, maxLength: 60, placeholder: "Libellé", ariaLabel: "Libellé" }),
      h("textarea.val", { value, maxLength: 1000, rows: Math.min(4, value.split("\n").length), placeholder: "Valeur", ariaLabel: label || "Valeur" }),
      h("button.icon", { type: "button", title: "Retirer", ariaLabel: `Retirer ${label}`, onclick: () => { row.remove(); suggest(); } }, "✕"));
    rows.append(row);
    return row;
  };
  // Informations courantes que cette identité n'a pas encore.
  const missing = h("div.chips");
  const suggest = () => {
    const known = new Set([...rows.children].map((r) => topicOf(r.querySelector(".key").value)));
    const { base, more } = PRESETS[identity.kind];
    missing.replaceChildren(...[...base, ...more].filter((label) => !known.has(topicOf(label))).map((label) => h("button", {
      type: "button", onclick: () => { addRow({ label, value: "" }).querySelector(".val").focus(); suggest(); },
    }, `+ ${label}`)));
  };
  identity.fields.forEach(addRow);
  rows.addEventListener("change", suggest);
  suggest();

  const clean = h("input", { type: "checkbox", checked: true });
  const upload = h("input", {
    type: "file", accept: "image/png,image/jpeg,image/webp", hidden: true,
    onchange: guarded(async () => {
      const file = upload.files[0];
      upload.value = "";
      if (!file) return;
      const form = new FormData();
      form.append("files", clean.checked ? await clearBackground(file) : file, "image.png");
      await persist();
      await api("POST", `identities/${identity.id}/images`, form, { "X-Name": encodeURIComponent(file.name) });
      toast("Image ajoutée");
      await refresh(identity.id);
    }),
  });
  const persist = () => api("PUT", `identities/${identity.id}`, {
    name: name.value.trim() || KINDS[identity.kind], kind: identity.kind,
    fields: [...rows.children].map((r) => ({ label: r.querySelector(".key").value.trim(), value: r.querySelector(".val").value.trim() }))
      .filter((f) => f.label || f.value),
  });

  return h("details.identity", { open },
    h("summary", h("strong", identity.name), h("span.muted", KINDS[identity.kind]),
      identity.images.length > 0 && h("img", { src: `/api/images/${identity.images[0].id}`, alt: "" })),
    field("Nom de l'identité", name), rows,
    h("button.link", { onclick: () => addRow({ label: "", value: "" }) }, "+ Autre information"), missing,
    h("h3", "Signatures, tampons, logos"),
    h("p.muted.small", "Le paraphe est dessiné avec les initiales du signataire. Pour utiliser le vôtre, ajoutez une image nommée « paraphe »."),
    h("div.signatures", identity.images.map((image) => h("figure",
      h("img", { src: `/api/images/${image.id}`, alt: image.name }), h("figcaption", image.name),
      h("button.icon", {
        title: "Supprimer", ariaLabel: `Supprimer ${image.name}`,
        onclick: guarded(async () => {
          if (!confirm(`Supprimer « ${image.name} » ?`)) return;
          await persist();
          await api("DELETE", `images/${image.id}`);
          await refresh(identity.id);
        }),
      }, "✕")))),
    h("div.actions", h("button", { onclick: () => upload.click() }, "+ Image"), upload,
      h("label.check", clean, "rendre le fond blanc transparent")),
    h("div.actions.end",
      actionButton("Enregistrer", async () => { await persist(); toast("Identité enregistrée"); await refresh(identity.id); }),
      h("button.danger", {
        onclick: guarded(async () => {
          if (!confirm(`Supprimer l'identité « ${identity.name} » et ses images ?`)) return;
          await api("DELETE", `identities/${identity.id}`);
          await refresh();
        }),
      }, "Supprimer")));
}

/** Le papier clair devient transparent, avec une transition douce autour des traits. */
async function clearBackground(file) {
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error("Image illisible."); });
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = h("canvas", { width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) });
  const context = canvas.getContext("2d");
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    const dark = Math.min(d[i], d[i + 1], d[i + 2]); // une encre de couleur garde une composante basse
    d[i + 3] = Math.min(d[i + 3], Math.max(0, Math.min(255, (235 - dark) * 4.5)));
  }
  context.putImageData(image, 0, 0);
  return new Promise((resolve) => { canvas.toBlob(resolve, "image/png"); });
}

// --- Compte ---
export function accountView(main) {
  const { user } = state.server;
  const old = h("input", { type: "password", autocomplete: "current-password" });
  const fresh = h("input", { type: "password", autocomplete: "new-password", minLength: 12 });
  fill(main, h("h1", "Compte"),
    h("div.actions", h("span", "Connecté : ", h("strong", user.username)),
      h("button", { onclick: guarded(async () => { await api("POST", "logout"); location.reload(); }) }, "Se déconnecter"),
      actionButton("Déconnecter les autres appareils", async () => {
        await api("POST", "sessions/close");
        toast("Autres sessions fermées");
      }, "secondary")),
    h("h2", "Changer le mot de passe"),
    h("div.columns", field("Mot de passe actuel", old), field("Nouveau (12 caractères minimum)", fresh)),
    actionButton("Changer", async () => {
      await api("POST", "password", { current: old.value, password: fresh.value });
      old.value = fresh.value = "";
      toast("Mot de passe changé, autres sessions fermées");
    }),
    totpPanel(),
    enginePanel(),
    removalPanel());
}

/** Double authentification : un code du téléphone est demandé en plus du mot de passe. */
function totpPanel() {
  const password = h("input", { type: "password", autocomplete: "current-password" });
  const code = h("input", { autocomplete: "one-time-code", autocapitalize: "none", spellcheck: false, maxLength: 40 });
  const steps = h("div");
  if (state.server.user.totp) {
    fill(steps, h("p.muted", "Active : un code est demandé à chaque connexion."),
      h("div.columns", field("Mot de passe", password), field("Code de l'application, ou code de secours", code)),
      actionButton("Désactiver", async () => {
        await api("POST", "totp/disable", { password: password.value, code: code.value });
        toast("Double authentification désactivée");
        await start();
      }, "danger"));
  } else {
    fill(steps, h("p.muted", "Protège vos identités et signatures même si votre mot de passe est volé. Il faut une application d'authentification sur votre téléphone."),
      h("div.columns", field("Mot de passe", password)),
      actionButton("Activer", async () => {
        const { secret, qr } = await api("POST", "totp/start", { password: password.value });
        steps.replaceChildren(h("p", "Scannez ce code avec votre application, puis saisissez le nombre à six chiffres qu'elle affiche."),
          h("img.qr", { src: `data:image/svg+xml,${encodeURIComponent(qr)}`, alt: "QR code de la double authentification" }),
          h("p.muted.small.secret", "Ou saisissez cette clé : ", h("code", secret)),
          h("div.columns", field("Code à six chiffres", code)),
          actionButton("Confirmer", async () => {
            const { recovery } = await api("POST", "totp/enable", { code: code.value });
            steps.replaceChildren(h("div.notice.secret",
              h("p", h("strong", "Notez ces codes de secours maintenant : ils ne seront plus affichés.")),
              h("p", "Chacun remplace une fois le téléphone. Sans téléphone ni code de secours, seul l'administrateur peut rouvrir votre compte."),
              h("p.codes", recovery.map((r) => h("code", r))),
              h("div.actions",
                h("button", { onclick: guarded(async () => { await navigator.clipboard.writeText(recovery.join("\n")); toast("Copié"); }) }, "Copier"),
                h("button", { onclick: guarded(start) }, "C'est noté"))));
          }));
      }));
  }
  return h("section", h("h2", "Double authentification"), steps);
}

/** Suppression du compte par son propriétaire, confirmée par le mot de passe. */
function removalPanel() {
  const password = h("input", { type: "password", autocomplete: "current-password" });
  return h("section", h("h2", "Supprimer le compte"),
    h("p.muted", "Efface définitivement le compte, ses identités, signatures, réglages et fichiers conservés."),
    h("div.columns", field("Mot de passe", password)),
    actionButton("Supprimer mon compte", async () => {
      if (!password.value) throw new Error("Saisissez votre mot de passe.");
      if (!confirm("Supprimer définitivement votre compte et tout son contenu ?")) return;
      await api("POST", "account/delete", { password: password.value });
      history.replaceState(null, "", "#home");
      location.reload();
    }, "danger"));
}
