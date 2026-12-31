// Convertir, assembler, découper, compresser.
import { actionButton, choice, download, field, fill, h, runTool, size, toast } from "./ui.js";
import { fitUpload } from "./shrink.js";
import { imageToPdf, merge, orServer, split, stem } from "./local.js";
import { zip } from "./zip.js";
import { drawPage, isImage, isPdf, isPhoto, lazy, openPdf } from "./pdf.js";
import { addFiles, closeFiles, go, render, replaceFile, state } from "./app.js";
import { keepButton } from "./files.js";

const options = { pageMode: "a4", level: "medium", split: "ranges", every: 1, ranges: "" };
const rotations = new WeakMap(); // rotation choisie pour chaque fichier à assembler

export function dropZone(hint) {
  const input = h("input", { type: "file", multiple: true, hidden: true, onchange: () => addFiles(input.files) });
  const empty = !state.files.length;
  const zone = h("button.drop" + (empty ? "" : ".small"), {
    type: "button", onclick: () => input.click(),
    ondragover: () => zone.classList.add("over"), ondragleave: () => zone.classList.remove("over"),
  }, empty ? [h("strong", "Déposez vos fichiers ici"), h("span", hint)] : "+ Ajouter des fichiers");
  return h("div", zone, input);
}

function deliver({ file, info }, note = "") {
  download(file);
  state.results.unshift({ file, note });
  state.results.length = Math.min(state.results.length, 5);
  toast(`${file.name} téléchargé`);
  render();
}

function results() {
  if (!state.results.length) return null;
  const reuse = (file, page) => {
    if (!state.files.includes(file)) state.files.push(file);
    state.active = file;
    // « Compresser » porte sur la liste : seul ce fichier y reste coché.
    if (page === "compress") state.skipped = new Set(state.files.filter((f) => f !== file));
    go(page);
  };
  return h("section.results", h("h2", "Résultats"), state.results.map(({ file, note }) =>
    h("div.row", h("span.name", file.name), h("span.muted", note || size(file.size)),
      h("button", { onclick: () => download(file) }, "Télécharger"), keepButton(file),
      isPdf(file) && [
        h("button", { onclick: () => reuse(file, "edit") }, "Modifier"),
        h("button", { onclick: () => reuse(file, "compress") }, "Compresser")])));
}

const some = (files) => {
  if (!files.length) throw new Error("Cochez au moins un fichier.");
  return files;
};
const progress = (say) => (p) => say(p < 1 ? `Envoi ${Math.round(p * 100)} %` : "Traitement…");

/** Convertit ou assemble, en réduisant d'abord les photos si l'envoi dépasse la limite. */
async function send(op, files, params, say) {
  return runTool(op, await fitUpload(files, state.server.max_upload_mb, say), params, progress(say));
}

/** Convertit : les photos ici, les autres formats sur le serveur. */
async function convert(files, say) {
  const mode = options.pageMode;
  const photos = files.filter(isPhoto);
  const others = files.filter((file) => !isPhoto(file));
  const done = [];
  for (const [i, file] of photos.entries()) {
    say(`Conversion ${i + 1}/${photos.length}…`);
    done.push(await imageToPdf(file, mode));
  }
  const results = done.length > 1 ? [{ file: await zip(done, "images.zip") }] : done.map((file) => ({ file }));
  if (others.length) results.push(await send("convert", others, { page_mode: mode }, say));
  return results;
}

/** Assemble ici. Seuls les fichiers que le navigateur ne sait pas lire passent par le serveur, un par un. */
async function assemble(files, name, say) {
  const turns = files.map((file) => rotations.get(file) || 0);
  const parts = [];
  for (const [i, file] of files.entries()) {
    const readable = isPdf(file) || isPhoto(file);
    const part = readable ? file : (await send("convert", [file], { page_mode: options.pageMode }, say)).file;
    parts.push({ file: part, turn: turns[i], pdf: isPdf(part) });
  }
  return orServer(async () => ({ file: await merge(parts, name, options.pageMode, say) }), () => send("merge", files, {
    name, page_mode: options.pageMode, rotations: turns.map((turn) => ((turn % 360) + 360) % 360),
  }, say));
}

const remote = (files) => files.filter((file) => !isPdf(file) && !isPhoto(file)).length;
/** Dit ce qui part au serveur, et ce qui reste ici. */
const notice = (count) => h("p.muted.small", count
  ? `${count} fichier${count > 1 ? "s passent" : " passe"} par le serveur pour être converti${count > 1 ? "s" : ""}, puis en ${count > 1 ? "sont supprimés" : "est supprimé"}. Le reste est traité dans votre navigateur.`
  : "Traité dans votre navigateur : rien n'est envoyé.");

const remove = (file) => closeFiles([file]);
const chosen = (files) => files.filter((f) => !state.skipped.has(f));

const tick = (file) => h("input", {
  type: "checkbox", checked: !state.skipped.has(file), ariaLabel: `Inclure ${file.name}`, title: "Inclure",
  onchange: (e) => { if (e.target.checked) state.skipped.delete(file); else state.skipped.add(file); render(); },
});

/** Un outil qui travaille sur un PDF reçoit un autre type de fichier : proposer de le convertir. */
export function offerConversion(main, file) {
  fill(main, h("p.notice", `« ${file.name} » n'est pas un PDF.`), h("div.actions",
    actionButton("Le convertir en PDF", async (say) => {
      const [{ file: pdf }] = await convert([file], say);
      replaceFile(file, pdf);
    })));
}

function fileRows(files) {
  return h("div.rows", files.map((file) => h("div.row",
    files.length > 1 && tick(file), h("span.name", file.name), h("span.muted", size(file.size)),
    h("button.icon", { onclick: () => remove(file), ariaLabel: `Retirer ${file.name}`, title: "Retirer" }, "✕"))));
}

const pageMode = () => field("Pages créées à partir d'images",
  choice("page-mode", { a4: "A4", image: "Taille de l'image" }, options.pageMode, (v) => { options.pageMode = v; }));

const clearButton = () => h("button.link", { onclick: () => closeFiles(state.files) }, "Tout fermer");

// --- Convertir ---
export function convertView(main) {
  const { files } = state;
  const picked = chosen(files);
  fill(main, h("h1", "Convertir en PDF"),
    dropZone("Images, Word, Excel, PowerPoint, LibreOffice, HTML, Markdown, e-mails, texte…"),
    !files.length ? "" : [fileRows(files), pageMode(), h("div.actions",
      actionButton(picked.length > 1 ? `Convertir ${picked.length} fichiers` : "Convertir", async (say) =>
        (await convert(some(picked), say)).forEach((result) => deliver(result))),
      picked.length > 1 && h("button", { onclick: () => go("merge") }, "Plutôt un seul PDF"), clearButton()), picked.length > 0 && notice(picked.filter((f) => !isPhoto(f)).length)],
    results() || "");
}

// --- Assembler ---
export function mergeView(main) {
  const { files } = state;
  const name = h("input", { value: "assemblage", maxLength: 100 });
  const grid = h("div.grid");
  let dragged = null;
  const move = (from, to) => {
    if (to < 0 || to >= files.length || from === to) return;
    files.splice(to, 0, ...files.splice(from, 1));
    render();
  };
  files.forEach((file, i) => {
    const turn = rotations.get(file) || 0;
    const preview = h("div.preview", { style: { transform: `rotate(${turn}deg)` } });
    thumbnail(file, preview);
    const rotate = (by) => {
      const value = (rotations.get(file) || 0) + by;
      rotations.set(file, value);
      preview.style.transform = `rotate(${value}deg)`;
    };
    const card = h("div.card" + (state.skipped.has(file) ? ".off" : ""), {
      draggable: true,
      ondragstart: (e) => { dragged = i; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", file.name); },
      ondragover: () => dragged !== null && card.classList.add("over"),
      ondragleave: () => card.classList.remove("over"),
      ondragend: () => { dragged = null; },
      ondrop: (e) => { if (dragged === null) return; e.preventDefault(); e.stopPropagation(); move(dragged, i); },
    },
    h("div.frame", preview), h("label.caption", { title: file.name }, files.length > 1 && tick(file), ` ${i + 1}. ${file.name}`),
    h("div.tools",
      h("button.icon", { onclick: () => move(i, i - 1), disabled: !i, ariaLabel: "Avancer", title: "Avancer" }, "←"),
      h("button.icon", { onclick: () => rotate(-90), ariaLabel: "Tourner à gauche", title: "Tourner à gauche" }, "↺"),
      h("button.icon", { onclick: () => rotate(90), ariaLabel: "Tourner à droite", title: "Tourner à droite" }, "↻"),
      h("button.icon", { onclick: () => remove(file), ariaLabel: `Retirer ${file.name}`, title: "Retirer" }, "✕"),
      h("button.icon", { onclick: () => move(i, i + 1), disabled: i === files.length - 1, ariaLabel: "Reculer", title: "Reculer" }, "→")));
    grid.append(card);
  });
  fill(main, h("h1", "Assembler en un seul PDF"), dropZone("Images, PDF et documents, mélangés si besoin"),
    !files.length ? "" : [h("p.muted", "Glissez les vignettes pour changer l'ordre."), grid,
      h("div.columns", field("Nom du PDF", name), pageMode()),
      h("div.actions", actionButton("Assembler", async (say) => deliver(await assemble(some(chosen(files)),
        `${stem(`${name.value.trim() || "assemblage"}.pdf`)}.pdf`, say))), clearButton()), notice(remote(chosen(files)))],
    results() || "");
}

async function thumbnail(file, box) {
  if (isImage(file)) {
    const url = URL.createObjectURL(file);
    return box.append(h("img", { src: url, alt: "", draggable: false, onload: () => URL.revokeObjectURL(url) }));
  }
  if (isPdf(file)) {
    try {
      const canvas = h("canvas");
      await drawPage(await (await openPdf(file)).getPage(1), canvas, 150);
      return box.append(canvas);
    } catch { /* aperçu impossible : on montre l'extension */ }
  }
  box.append(h("span.ext", file.name.split(".").pop().slice(0, 5)));
}

// --- Découper ---
let splitFile = null;

export function splitView(main) {
  const file = state.active;
  if (file !== splitFile) { splitFile = file; options.ranges = ""; }
  fill(main, h("h1", "Découper un PDF"), dropZone("Un fichier PDF"));
  if (file && !isPdf(file)) offerConversion(main, file);
  if (!file || !isPdf(file)) return void fill(main, results());

  const grid = h("div.grid.pages");
  const ranges = h("input", { value: options.ranges, placeholder: "1-3, 5, 8-", oninput: () => { options.ranges = ranges.value; mark(); } });
  const every = h("input", { type: "number", min: 1, value: options.every, oninput: () => { options.every = Number(every.value); } });
  const settings = h("div");
  const help = {
    ranges: "Un PDF par plage : « 1-3, 5, 8- » donne trois fichiers.",
    extract: "Un seul PDF avec les pages choisies, dans l'ordre indiqué.",
    every: "Un PDF tous les N pages.",
  };
  let count = 0;

  const selected = () => {
    const pages = new Set();
    for (const part of ranges.value.split(/[,;]/)) {
      const m = part.trim().match(/^(\d+)\s*(?:(-)\s*(\d+)?)?$/);
      if (!m) continue;
      const last = m[3] ? +m[3] : m[2] ? count : +m[1];
      for (let p = Math.max(1, +m[1]); p <= Math.min(last, count); p++) pages.add(p);
    }
    return pages;
  };
  function mark() {
    const pages = options.split === "every" ? new Set() : selected();
    [...grid.children].forEach((card, i) => {
      card.classList.toggle("on", pages.has(i + 1));
      card.setAttribute("aria-pressed", pages.has(i + 1));
    });
  }
  const toggle = (n) => {
    if (options.split === "every") return;
    const pages = selected();
    if (!pages.delete(n)) pages.add(n);
    // Regroupe les pages voisines : 1,2,3,5 → 1-3, 5
    const groups = [];
    for (const p of [...pages].sort((a, b) => a - b)) {
      const last = groups.at(-1);
      if (last && last[1] === p - 1) last[1] = p; else groups.push([p, p]);
    }
    ranges.value = options.ranges = groups.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(", ");
    mark();
  };
  const draw = () => {
    settings.replaceChildren(h("p.muted", help[options.split]),
      options.split === "every" ? field("Pages par fichier", every) : field("Pages (ou cliquez sur les vignettes)", ranges));
    mark();
  };

  fill(main, ...[choice("split-mode", { ranges: "Par plages", extract: "Extraire des pages", every: "Toutes les N pages" }, options.split,
      (v) => { options.split = v; draw(); }), settings,
    h("div.actions", actionButton("Découper", async (say) => {
      const params = { mode: options.split, ranges: options.ranges, every: options.every };
      deliver(await orServer(async () => ({ file: await split(file, params, say) }), () => runTool("split", [file], params, progress(say))));
    })), notice(0),
    grid, results() || ""]);
  draw();

  const observer = lazy(async (card) => {
    const pdf = await openPdf(file);
    drawPage(await pdf.getPage(+card.dataset.page), card.querySelector("canvas"), 130).catch(() => {});
  });
  openPdf(file).then((pdf) => {
    count = pdf.numPages;
    for (let n = 1; n <= count; n++) {
      const card = h("button.card", { type: "button", onclick: () => toggle(n), ariaLabel: `Page ${n}` }, h("div.frame", h("canvas")), h("div.caption", n));
      card.dataset.page = n;
      grid.append(card);
      observer.observe(card);
    }
    mark();
  }).catch((e) => toast(e.message, true));
  return () => observer.disconnect();
}

// --- Compresser ---
export function compressView(main) {
  const files = state.files.filter(isPdf);
  const ignored = state.files.length - files.length;
  fill(main, h("h1", "Compresser"), dropZone("Un ou plusieurs PDF"),
    ignored ? h("p.notice", `${ignored} fichier(s) non PDF ignoré(s) : convertissez-les d'abord.`) : "",
    !files.length ? "" : [fileRows(files),
      choice("level", { light: "Légère (impression)", medium: "Équilibrée", strong: "Forte (écran)" }, options.level, (v) => { options.level = v; }),
      h("div.actions", actionButton("Compresser", async (say) => {
        const result = await runTool("compress", some(chosen(files)), { level: options.level }, progress(say));
        const { before, after } = result.info;
        deliver(result, after < before
          ? `${size(before)} → ${size(after)} (−${Math.round((1 - after / before) * 100)} %)`
          : "Déjà optimisé, fichier inchangé");
      }), clearButton()), h("p.muted.small", "Les PDF passent par le serveur, qui les supprime dès le résultat envoyé.")], results() || "");
}
