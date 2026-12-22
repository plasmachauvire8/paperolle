// Convertir, assembler, découper, compresser.
import { actionButton, choice, download, field, fill, h, runTool, size, toast } from "./ui.js";
import { drawPage, isImage, isPdf, lazy, openPdf } from "./pdf.js";
import { addFiles, go, render, state } from "./app.js";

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
  const reuse = (file, page) => { state.files = [file]; go(page); };
  return h("section.results", h("h2", "Résultats"), state.results.map(({ file, note }) =>
    h("div.row", h("span.name", file.name), h("span.muted", note || size(file.size)),
      h("button", { onclick: () => download(file) }, "Télécharger"),
      isPdf(file) && [
        h("button", { onclick: () => reuse(file, "edit") }, "Modifier"),
        h("button", { onclick: () => reuse(file, "compress") }, "Compresser")])));
}

const progress = (say) => (p) => say(p < 1 ? `Envoi ${Math.round(p * 100)} %` : "Traitement…");

function remove(file) {
  state.files = state.files.filter((f) => f !== file);
  render();
}

function fileRows(files) {
  return h("div.rows", files.map((file) => h("div.row",
    h("span.name", file.name), h("span.muted", size(file.size)),
    h("button.icon", { onclick: () => remove(file), ariaLabel: `Retirer ${file.name}`, title: "Retirer" }, "✕"))));
}

const pageMode = () => field("Pages créées à partir d'images",
  choice("page-mode", { a4: "A4", image: "Taille de l'image" }, options.pageMode, (v) => { options.pageMode = v; }));

const clearButton = () => h("button.link", { onclick: () => { state.files = []; render(); } }, "Tout retirer");

// --- Convertir ---
export function convertView(main) {
  const { files } = state;
  fill(main, h("h1", "Convertir en PDF"),
    dropZone("Images, Word, Excel, PowerPoint, LibreOffice, HTML, Markdown, e-mails, texte…"),
    !files.length ? "" : [fileRows(files), pageMode(), h("div.actions",
      actionButton(files.length > 1 ? `Convertir ${files.length} fichiers` : "Convertir", async (say) =>
        deliver(await runTool("convert", files, { page_mode: options.pageMode }, progress(say)))),
      files.length > 1 && h("button", { onclick: () => go("merge") }, "Plutôt un seul PDF"), clearButton())],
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
    const card = h("div.card", {
      draggable: true,
      ondragstart: (e) => { dragged = i; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", file.name); },
      ondragover: () => dragged !== null && card.classList.add("over"),
      ondragleave: () => card.classList.remove("over"),
      ondragend: () => { dragged = null; },
      ondrop: (e) => { if (dragged === null) return; e.preventDefault(); e.stopPropagation(); move(dragged, i); },
    },
    h("div.frame", preview), h("div.caption", { title: file.name }, `${i + 1}. ${file.name}`),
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
      h("div.actions", actionButton("Assembler", async (say) => deliver(await runTool("merge", files, {
        name: `${name.value.trim() || "assemblage"}.pdf`, page_mode: options.pageMode,
        rotations: files.map((f) => ((rotations.get(f) || 0) % 360 + 360) % 360),
      }, progress(say)))), clearButton())],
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

/** Choix du PDF quand plusieurs sont chargés. */
export function pickPdf(files, current, onchange) {
  return files.length > 1 && field("Fichier", h("select", { onchange: (e) => onchange(files[e.target.value]) },
    files.map((f, i) => h("option", { value: i, selected: f === current }, f.name))));
}

// --- Découper ---
let splitFile = null;

export function splitView(main) {
  const files = state.files.filter(isPdf);
  if (!files.includes(splitFile)) { [splitFile] = files; options.ranges = ""; }
  const file = splitFile;
  fill(main, h("h1", "Découper un PDF"), dropZone("Un fichier PDF"));
  if (state.files.length && !file) fill(main, h("p.notice", "Aucun PDF dans la liste. Convertissez d'abord vos fichiers."));
  if (!file) return void fill(main, results());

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

  fill(main, ...[pickPdf(files, file, (f) => { splitFile = f; options.ranges = ""; render(); }) || "",
    choice("split-mode", { ranges: "Par plages", extract: "Extraire des pages", every: "Toutes les N pages" }, options.split,
      (v) => { options.split = v; draw(); }), settings,
    h("div.actions", actionButton("Découper", async (say) => deliver(await runTool("split", [file],
      { mode: options.split, ranges: options.ranges, every: options.every }, progress(say)))), clearButton()),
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
        const result = await runTool("compress", files, { level: options.level }, progress(say));
        const { before, after } = result.info;
        deliver(result, after < before
          ? `${size(before)} → ${size(after)} (−${Math.round((1 - after / before) * 100)} %)`
          : "Déjà optimisé, fichier inchangé");
      }), clearButton())], results() || "");
}
