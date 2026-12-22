// Modifier un PDF : textes, images, signature, rotation, ordre et suppression des pages.
//
// Les éléments sont placés en points dans la page NON tournée (origine en haut à gauche).
// La feuille entière est tournée en CSS : contenu et éléments suivent ensemble, et le serveur
// n'a qu'à poser les éléments puis régler la rotation de la page.
import { actionButton, api, download, field, fill, h, runTool, toast } from "./ui.js";
import { drawPage, isPdf, lazy, openPdf } from "./pdf.js";
import { go, render, state } from "./app.js";
import { dropZone, pickPdf } from "./tools.js";

const FONTS = { sans: "Sans", bold: "Sans gras", serif: "Serif", mono: "Machine à écrire", hand: "Manuscrit" };
const documents = new WeakMap(); // fichier → modifications en cours
const assets = []; // images disponibles : {url, blob, ratio}
const style = { font: "sans", size: 12, color: "#000000" }; // dernier style utilisé
let current = null;
let zoom = 1;
let identityId = null;

export const hasEdits = () => Boolean(current?.history.length);

const rad = (deg) => (deg * Math.PI) / 180;
const turn = (x, y, deg) => [x * Math.cos(rad(deg)) - y * Math.sin(rad(deg)), x * Math.sin(rad(deg)) + y * Math.cos(rad(deg))];

async function addAsset(blob) {
  const url = URL.createObjectURL(blob);
  // onload plutôt que decode() : ce dernier peut rester en attente si l'onglet est masqué.
  const img = await new Promise((resolve, reject) => {
    const node = new Image();
    node.onload = () => resolve(node);
    node.onerror = () => reject(new Error("Image illisible."));
    node.src = url;
  });
  assets.push({ url, blob, ratio: img.naturalWidth / img.naturalHeight });
  return assets.length - 1;
}

async function load(file) {
  const pdf = await openPdf(file);
  if (!documents.has(file)) {
    const pages = [];
    for (let i = 0; i < pdf.numPages; i++) {
      const page = await pdf.getPage(i + 1);
      const [x0, y0, x1, y1] = page.view;
      pages.push({ index: i, own: page.rotate, rotate: 0, w: x1 - x0, h: y1 - y0, items: [] });
    }
    documents.set(file, { file, pdf, pages, history: [] });
  }
  return documents.get(file);
}

export function editorView(main) {
  const files = state.files.filter(isPdf);
  const file = files.includes(current?.file) ? current.file : files[0];
  if (!file) {
    current = null;
    fill(main, h("h1", "Modifier un PDF"), dropZone("Un fichier PDF"),
      state.files.length > 0 && h("p.notice", "Aucun PDF dans la liste. ",
        h("button.link", { onclick: () => go("merge") }, "Assembler ces fichiers en PDF")));
    return null;
  }
  const abort = new AbortController();
  const status = h("p.muted", "Ouverture…");
  fill(main, status);
  load(file).then((doc) => {
    if (abort.signal.aborted) return;
    current = doc;
    status.remove();
    mount(main, doc, files, abort.signal);
  }).catch((e) => { status.textContent = e.message; fill(main, dropZone("Un autre PDF")); });
  return () => abort.abort();
}

function mount(main, doc, files, signal) {
  main.classList.add("editor");
  const stage = h("div.stage", { tabIndex: -1 });
  const props = h("div.props");
  const vault = h("div.vault");
  let selected = null; // {page, item}
  let observer = null;

  // --- Historique ---
  const snapshot = () => JSON.stringify(doc.pages);
  const remember = (before = snapshot()) => {
    if (doc.history.at(-1) !== before) doc.history.push(before);
    if (doc.history.length > 100) doc.history.shift();
    undo.disabled = false;
  };
  const undo = h("button", {
    disabled: !doc.history.length, title: "Ctrl+Z",
    onclick: () => {
      if (!doc.history.length) return;
      doc.pages = JSON.parse(doc.history.pop());
      undo.disabled = !doc.history.length;
      drawAll();
    },
  }, "Annuler");

  // --- Pages ---
  const angleOf = (page) => (page.own + page.rotate) % 360;
  const nodes = new Map(); // page.index → {wrap, sheet, layer, scale}

  function layout(page) {
    const { wrap, sheet } = nodes.get(page.index);
    const angle = angleOf(page);
    const [w, hgt] = angle % 180 ? [page.h, page.w] : [page.w, page.h];
    const scale = Math.max(0.1, (Math.min(stage.clientWidth - 32, 900) / w) * zoom);
    nodes.get(page.index).scale = scale;
    Object.assign(wrap.style, { width: `${w * scale}px`, height: `${hgt * scale}px` });
    Object.assign(sheet.style, {
      width: `${page.w * scale}px`, height: `${page.h * scale}px`,
      transform: `translate(-50%, -50%) rotate(${angle}deg)`,
    });
  }

  function drawPageNode(page, position) {
    const canvas = h("canvas");
    const layer = h("div.layer");
    const sheet = h("div.sheet", canvas, layer);
    const wrap = h("div.page", sheet);
    const button = (label, text, onclick, disabled = false) =>
      h("button.icon", { type: "button", title: label, ariaLabel: `${label} (page ${position + 1})`, onclick, disabled }, text);
    const change = (action) => () => { remember(); action(); drawAll(); };
    const move = (by) => change(() => doc.pages.splice(position + by, 0, ...doc.pages.splice(position, 1)));
    const rotate = (by) => () => { remember(); page.rotate = (page.rotate + by + 360) % 360; layout(page); drawItems(page); };
    const block = h("section.sheet-block",
      h("div.page-tools", h("span", `Page ${position + 1} / ${doc.pages.length}`),
        button("Tourner à gauche", "↺", rotate(-90)), button("Tourner à droite", "↻", rotate(90)),
        button("Monter", "↑", move(-1), position === 0), button("Descendre", "↓", move(1), position === doc.pages.length - 1),
        button("Supprimer la page", "✕", change(() => doc.pages.splice(position, 1)), doc.pages.length === 1)),
      wrap);
    nodes.set(page.index, { wrap, sheet, layer, canvas, scale: 1 });
    block.dataset.index = page.index;
    return block;
  }

  function drawAll() {
    select(null);
    const top = stage.scrollTop;
    observer?.disconnect();
    observer = lazy(async (block) => {
      const page = doc.pages.find((p) => p.index === +block.dataset.index);
      const node = nodes.get(page.index);
      const source = await doc.pdf.getPage(page.index + 1);
      drawPage(source, node.canvas, page.w * node.scale, 0).catch(() => {});
    });
    nodes.clear();
    stage.replaceChildren(...doc.pages.map(drawPageNode));
    for (const page of doc.pages) { layout(page); drawItems(page); }
    for (const block of stage.children) observer.observe(block);
    stage.scrollTop = top;
  }

  // --- Éléments ---
  function drawItems(page) {
    nodes.get(page.index).layer.replaceChildren(...page.items.map((item) => itemNode(page, item)));
  }

  function place(item, node, scale) {
    Object.assign(node.style, { left: `${item.x * scale}px`, top: `${item.y * scale}px`, transform: `rotate(${item.angle}deg)` });
    if (item.type === "image") Object.assign(node.style, { width: `${item.w * scale}px`, height: `${item.h * scale}px` });
    else node.style.fontSize = `${item.size * scale}px`;
  }

  /** Change la taille en gardant le coin haut gauche (tourné) à sa place. */
  function resize(item, w, hgt) {
    const [dx, dy] = turn((w - item.w) / 2, (hgt - item.h) / 2, item.angle);
    const cx = item.x + item.w / 2 + dx;
    const cy = item.y + item.h / 2 + dy;
    Object.assign(item, { w, h: hgt, x: cx - w / 2, y: cy - hgt / 2 });
  }

  function measure(item, node, scale) {
    const box = getComputedStyle(node); // dimensions avant rotation, sans arrondi
    resize(item, Math.max(1, parseFloat(box.width) / scale), Math.max(1, parseFloat(box.height) / scale));
  }

  function itemNode(page, item) {
    const { scale } = nodes.get(page.index);
    const node = h("div.item." + item.type, { tabIndex: 0 });
    node.item = item;
    let text = null;
    if (item.type === "image") node.append(h("img", { src: assets[item.asset].url, alt: "", draggable: false }));
    else {
      text = h("div.text", { textContent: item.text, spellcheck: false });
      text.style.fontFamily = `ppl-${item.font}`;
      text.style.color = item.color;
      node.append(text);
      text.oninput = () => {
        item.text = text.innerText.replace(/\n$/, "");
        measure(item, node, scale);
        place(item, node, scale);
      };
      text.onblur = () => {
        text.contentEditable = "false";
        node.classList.remove("editing");
        if (!item.text.trim()) { page.items = page.items.filter((i) => i !== item); node.remove(); if (selected?.item === item) select(null); }
      };
      node.edit = () => {
        remember();
        node.classList.add("editing");
        text.contentEditable = "plaintext-only";
        text.focus();
        getSelection().selectAllChildren(text);
      };
      node.ondblclick = () => node.edit();
    }
    node.append(
      h("span.handle.rotate", { title: "Tourner", onpointerdown: (e) => drag(e, "rotate") }),
      h("span.handle.size", { title: "Redimensionner", onpointerdown: (e) => drag(e, "size") }));
    node.onpointerdown = (e) => { if (!node.classList.contains("editing")) drag(e, "move"); };
    node.onfocus = () => { if (selected?.item !== item) select(page, item, node); };
    place(item, node, scale);

    function drag(event, mode) {
      if (event.button) return;
      event.preventDefault();
      event.stopPropagation();
      if (document.activeElement !== node) document.activeElement?.blur?.();
      select(page, item, node);
      node.focus({ preventScroll: true });
      const before = snapshot();
      const from = { ...item };
      const box = node.getBoundingClientRect();
      const center = [box.left + box.width / 2, box.top + box.height / 2];
      const total = angleOf(page) + item.angle;
      let moved = false;
      const onmove = (e) => {
        const dx = e.clientX - event.clientX;
        const dy = e.clientY - event.clientY;
        if (!moved && Math.hypot(dx, dy) < 3) return;
        if (!moved) { moved = true; remember(before); }
        if (mode === "move") {
          const [x, y] = turn(dx / scale, dy / scale, -angleOf(page));
          // Le centre reste dans la page : un élément ne peut pas se perdre.
          item.x = Math.min(Math.max(from.x + x, -from.w / 2), page.w - from.w / 2);
          item.y = Math.min(Math.max(from.y + y, -from.h / 2), page.h - from.h / 2);
        } else if (mode === "rotate") {
          let angle = (Math.atan2(e.clientY - center[1], e.clientX - center[0]) * 180) / Math.PI + 90;
          const near = Math.round(angle / 45) * 45;
          if (Math.abs(angle - near) < 4) angle = near;
          item.angle = Math.round((((angle - angleOf(page)) % 360) + 360) % 360);
        } else {
          const [x, y] = turn(dx / scale, dy / scale, -total);
          const factor = Math.max(0.05, 1 + (x * from.w + y * from.h) / (from.w ** 2 + from.h ** 2));
          Object.assign(item, from);
          if (item.type === "image") resize(item, from.w * factor, from.h * factor);
          else {
            item.size = Math.min(400, Math.max(4, Math.round(from.size * factor * 2) / 2));
            style.size = item.size;
            node.style.fontSize = `${item.size * scale}px`;
            measure(item, node, scale);
          }
        }
        place(item, node, scale);
      };
      const stop = new AbortController();
      const end = () => { stop.abort(); if (moved) drawProps(); };
      window.addEventListener("pointermove", onmove, { signal: stop.signal });
      window.addEventListener("pointerup", end, { signal: stop.signal });
      window.addEventListener("pointercancel", end, { signal: stop.signal });
    }
    return node;
  }

  function select(page, item, node) {
    stage.querySelectorAll(".item.selected").forEach((n) => n.classList.remove("selected"));
    selected = page && item ? { page, item, node } : null;
    node?.classList.add("selected");
    drawProps();
  }

  function insert(values, center = null) {
    // Page la plus visible, élément au milieu de la zone affichée.
    const view = stage.getBoundingClientRect();
    const middle = (Math.max(view.top, 0) + Math.min(view.bottom, innerHeight)) / 2;
    const distance = (p) => {
      const b = nodes.get(p.index).wrap.getBoundingClientRect();
      return Math.max(b.top - middle, middle - b.bottom, 0);
    };
    const page = doc.pages.reduce((a, b) => (distance(b) < distance(a) ? b : a));
    const box = nodes.get(page.index).wrap.getBoundingClientRect();
    const { scale } = nodes.get(page.index);
    const angle = angleOf(page);
    const y = Math.min(Math.max(middle, box.top + 40), box.bottom - 40);
    // Décalage écran depuis le centre de la page, ramené dans la page non tournée.
    const [dx, dy] = turn(0, (y - box.top - box.height / 2) / scale, -angle);
    const item = { x: 0, y: 0, w: 1, h: 1, angle: (360 - angle) % 360, ...values };
    remember();
    page.items.push(item);
    const node = itemNode(page, item);
    nodes.get(page.index).layer.append(node);
    if (item.type === "text") measure(item, node, scale);
    item.x = page.w / 2 + dx - item.w / 2;
    item.y = page.h / 2 + dy - item.h / 2;
    place(item, node, scale);
    select(page, item, node);
    node.focus({ preventScroll: true });
    return node;
  }

  const insertText = (text) => insert({ type: "text", text, ...style });
  const insertImage = (asset, width = 150) => insert({ type: "image", asset, w: width, h: width / assets[asset].ratio });

  function removeSelected() {
    if (!selected) return;
    remember();
    const { page, item } = selected;
    page.items = page.items.filter((i) => i !== item);
    drawItems(page);
    select(null);
  }

  // --- Réglages de l'élément choisi ---
  function drawProps() {
    if (!selected) {
      return props.replaceChildren(h("p.muted", "Cliquez sur un élément pour le régler, double-cliquez sur un texte pour l'écrire."));
    }
    const { page, item, node } = selected;
    const update = (key, value) => {
      remember();
      item[key] = value;
      if (key !== "angle") style[key] = value;
      const text = node.querySelector(".text");
      if (text) { text.style.fontFamily = `ppl-${item.font}`; text.style.color = item.color; }
      const { scale } = nodes.get(page.index);
      place(item, node, scale);
      if (text) { measure(item, node, scale); place(item, node, scale); }
    };
    const rotate = (by) => { update("angle", (item.angle + by + 360) % 360); drawProps(); };
    props.replaceChildren(...[
      item.type === "text" && h("div.columns",
        field("Police", h("select", { onchange: (e) => update("font", e.target.value) },
          Object.entries(FONTS).map(([k, v]) => h("option", { value: k, selected: k === item.font }, v)))),
        field("Taille", h("input", { type: "number", min: 4, max: 400, step: 0.5, value: item.size,
          onchange: (e) => update("size", Math.min(400, Math.max(4, Number(e.target.value) || 12))) })),
        field("Couleur", h("input", { type: "color", value: item.color, onchange: (e) => update("color", e.target.value) }))),
      h("div.actions",
        h("button", { onclick: () => rotate(-90), ariaLabel: "Tourner l'élément à gauche" }, "↺ 90°"),
        h("button", { onclick: () => rotate(90), ariaLabel: "Tourner l'élément à droite" }, "↻ 90°"),
        h("button.danger", { onclick: removeSelected }, "Supprimer")),
    ].filter(Boolean));
  }

  // --- Identités ---
  async function drawVault() {
    const list = await api("GET", "identities");
    if (signal.aborted) return;
    if (!list.length) {
      return vault.replaceChildren(h("p.muted", "Enregistrez vos coordonnées et votre signature pour les insérer d'un clic."),
        h("a", { href: "#identities" }, "Créer une identité"));
    }
    const chosen = list.find((i) => i.id === identityId) || list[0];
    const filled = chosen.fields.filter((f) => f.value);
    vault.replaceChildren(
      h("select", { ariaLabel: "Identité", onchange: (e) => { identityId = +e.target.value; drawVault(); } },
        list.map((i) => h("option", { value: i.id, selected: i === chosen }, i.name))),
      h("div.signatures", chosen.images.map((image) => h("button", {
        title: `Insérer « ${image.name} »`,
        onclick: async () => {
          try {
            const response = await fetch(`/api/images/${image.id}`);
            if (!response.ok) throw new Error("Image introuvable.");
            insertImage(await addAsset(await response.blob()));
          } catch (e) { toast(e.message, true); }
        },
      }, h("img", { src: `/api/images/${image.id}`, alt: image.name })))),
      h("div.chips", filled.map((f) => h("button", { title: f.value, onclick: () => insertText(f.value) }, f.label)),
        filled.length > 1 && h("button", { onclick: () => insertText(filled.map((f) => f.value).join("\n")) }, "Tout")));
  }

  // --- Enregistrement ---
  async function save(say) {
    document.activeElement?.blur?.();
    const used = [...new Set(doc.pages.flatMap((p) => p.items).filter((i) => i.type === "image").map((i) => i.asset))];
    const pages = doc.pages.map((p) => ({
      index: p.index, rotate: p.rotate,
      items: p.items.map((i) => (i.type === "image" ? { ...i, file: used.indexOf(i.asset) + 1 } : i)),
    }));
    const { file } = await runTool("edit", [doc.file, ...used.map((a) => assets[a].blob)], { pages },
      (p) => say(p < 1 ? `Envoi ${Math.round(p * 100)} %` : "Traitement…"));
    download(file);
    state.results.unshift({ file, note: "" });
    state.results.length = Math.min(state.results.length, 5);
    toast(`${file.name} téléchargé`);
  }

  const picker = h("input", {
    type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", hidden: true,
    onchange: async () => {
      try { if (picker.files[0]) insertImage(await addAsset(picker.files[0]), 200); } catch (e) { toast(e.message, true); }
      picker.value = "";
    },
  });
  const setZoom = (factor) => { zoom = Math.min(3, Math.max(0.4, zoom * factor)); drawAll(); };

  fill(main,
    h("aside",
      pickPdf(files, doc.file, (f) => { current = { file: f, history: [] }; render(); }),
      h("div.actions",
        h("button", { onclick: () => insertText("Texte").edit() }, "+ Texte"),
        h("button", { onclick: () => picker.click() }, "+ Image"),
        h("button", { onclick: () => insertText(new Date().toLocaleDateString("fr-FR")) }, "+ Date"),
        h("button", { onclick: () => insertText("Lu et approuvé") }, "+ Lu et approuvé"), picker),
      h("h2", "Identité"), vault,
      h("h2", "Élément"), props,
      h("div.save", actionButton("Enregistrer le PDF", save),
        h("div.actions", undo,
          h("button.icon", { onclick: () => setZoom(1 / 1.25), ariaLabel: "Réduire", title: "Réduire" }, "−"),
          h("button.icon", { onclick: () => setZoom(1.25), ariaLabel: "Agrandir", title: "Agrandir" }, "+"),
          h("button.link", {
            onclick: () => {
              if (doc.history.length && !confirm("Fermer ce PDF et perdre les modifications ?")) return;
              documents.delete(doc.file);
              state.files = state.files.filter((f) => f !== doc.file);
              current = null;
              render();
            },
          }, "Fermer")))),
    stage);

  stage.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".item")) { document.activeElement?.blur?.(); select(null); }
  });
  window.addEventListener("keydown", (e) => {
    if (e.target.closest("input, select, textarea, [contenteditable=plaintext-only]")) {
      if (e.key === "Escape") e.target.blur();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); return undo.click(); }
    if (!selected) return;
    const step = e.shiftKey ? 10 : 1;
    const arrows = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); removeSelected(); }
    else if (e.key === "Escape") { selected.node.blur(); select(null); }
    else if (e.key === "Enter" && selected.node.edit && e.target === selected.node) { e.preventDefault(); selected.node.edit(); }
    else if (arrows[e.key]) {
      e.preventDefault();
      if (!e.repeat) remember();
      const [dx, dy] = turn(...arrows[e.key], -angleOf(selected.page));
      selected.item.x += dx;
      selected.item.y += dy;
      place(selected.item, selected.node, nodes.get(selected.page.index).scale);
    }
  }, { signal });
  let width = innerWidth;
  window.addEventListener("resize", () => { if (innerWidth !== width) { width = innerWidth; drawAll(); } }, { signal });
  signal.addEventListener("abort", () => observer?.disconnect());

  // Les polices doivent être prêtes avant de mesurer les textes.
  Promise.all(Object.keys(FONTS).map((f) => document.fonts.load(`12px ppl-${f}`))).then(() => { if (!signal.aborted) drawAll(); });
  drawVault().catch((e) => toast(e.message, true));
}
