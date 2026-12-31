// Espace personnel : fichiers conservés sur le serveur, pour les comptes autorisés.
import { actionButton, api, download, fill, h, size, toast } from "./ui.js";
import { guarded } from "./account.js";
import { addFiles, activate, state } from "./app.js";
import { hasUnsaved } from "./editor.js";
import { fetchFile as readFile, keepFile, listFiles } from "./vault.js";

const origins = new WeakMap(); // fichier ouvert → son numéro dans l'espace personnel

export const canStore = () => Boolean(state.server.user?.can_store);

export async function keep(file) {
  if (origins.has(file)) return toast(`« ${file.name} » est déjà dans vos fichiers`);
  const { id } = await keepFile(state.server.user, file);
  origins.set(file, id);
  state.server.user.has_files = true;
  toast(`« ${file.name} » conservé dans « Mes fichiers »`);
}

export const keepButton = (file) => canStore() && actionButton("Conserver", () => keep(file), "secondary");

async function fetchFile(entry) {
  const file = await readFile(entry);
  origins.set(file, entry.id);
  return file;
}

export function filesView(main) {
  const list = h("div");
  const usage = h("p.muted");
  const refresh = async () => {
    const { files, quota } = await listFiles();
    const used = files.reduce((sum, f) => sum + f.size, 0);
    usage.textContent = `${size(used)} utilisés sur ${size(quota)}. Fichiers chiffrés ${state.server.user.vault ? "dans votre navigateur" : "sur le serveur"}.`;
    list.replaceChildren(files.length ? h("div.rows", files.map(row)) : h("p.notice", "Aucun fichier conservé pour l'instant."));
  };
  const row = (entry) => h("div.row",
    h("span.name", entry.name),
    h("span.muted", `${size(entry.size)} · ${new Date(entry.created_at * 1000).toLocaleDateString("fr-FR")}`),
    actionButton("Ouvrir", async () => {
      const open = state.files.find((f) => origins.get(f) === entry.id);
      if (open) activate(open);
      else {
        const file = await fetchFile(entry);
        if (addFiles([file])) activate(file);
      }
    }, "secondary"),
    actionButton("Télécharger", async () => download(await readFile(entry)), "secondary"),
    h("button.danger", {
      onclick: guarded(async () => {
        if (!confirm(`Supprimer définitivement « ${entry.name} » ?`)) return;
        await api("DELETE", `files/${entry.id}`);
        for (const file of state.files) if (origins.get(file) === entry.id) origins.delete(file);
        await refresh();
      }),
    }, "Supprimer"));

  const waiting = state.files.filter((f) => !origins.has(f));
  fill(main, h("h1", "Mes fichiers"), usage,
    canStore()
      ? waiting.length > 0 && h("section.panel", h("h2", "Ouverts, pas encore conservés"),
        waiting.map((file) => {
          const line = h("div.row", h("span.name", file.name),
            hasUnsaved(file) && h("span.muted", "sans les modifications en cours"),
            actionButton("Conserver", async () => { await keep(file); line.remove(); await refresh(); }, "secondary"));
          return line;
        }))
      : h("p.notice", "L'ajout de fichiers n'est plus autorisé pour votre compte. Ceux déjà conservés restent accessibles."),
    list);
  guarded(refresh)();
}
