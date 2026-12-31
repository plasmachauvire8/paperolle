// Modifier un PDF : textes, images, signature, rotation, ordre et suppression des pages.
//
// Les éléments sont placés en points dans la page NON tournée (origine en haut à gauche).
// La feuille entière est tournée en CSS : contenu et éléments suivent ensemble, et le serveur
// n'a qu'à poser les éléments puis régler la rotation de la page.
import { actionButton, api, dollars, download, field, fill, h, runTool, toast } from "./ui.js";
import { drawPage, isPdf, lazy, openPdf } from "./pdf.js";
import { closeFiles, drawTabs, state } from "./app.js";
import { canStore, keep } from "./files.js";
import { dropZone, offerConversion } from "./tools.js";
import { drawInitials, initialsOf, valueFor } from "./identity.js";
import { findZones } from "./vision.js";
import { imageBlob, listIdentities, picture } from "./vault.js";
import { edit, orServer } from "./local.js";

const FONTS = { sans: "Sans", bold: "Sans gras", serif: "Serif", mono: "Machine à écrire", hand: "Manuscrit" };
const documents = new WeakMap(); // fichier → modifications en cours
const assets = []; // images disponibles : {url, blob, ratio}
const drawn = new Map(); // initiales → paraphe dessiné (indice dans assets)
const style = { font: "sans", size: 12, color: "#000000" }; // dernier style utilisé
let zoom = 1;
let identityId = null;
let hint = ""; // précision donnée au mode vision

export const hasUnsaved = (file) => Boolean(documents.get(file)?.dirty);
export const hasEdits = () => state.files.some(hasUnsaved);
export const forget = (file) => documents.delete(file);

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
    documents.set(file, { file, pdf, pages, history: [], dirty: false, usage: { input: 0, output: 0, cost: 0, unpriced: 0, last: null } });
  }
  return documents.get(file);
}

export function editorView(main) {
  const file = state.active;
  if (!file || !isPdf(file)) {
    fill(main, h("h1", "Modifier un PDF"), dropZone("Un fichier PDF"));
    if (file) offerConversion(main, file);
    return null;
  }
  const abort = new AbortController();
  const status = h("p.muted", "Ouverture…");
  fill(main, status);
  load(file).then((doc) => {
    if (abort.signal.aborted) return;
    status.remove();
    mount(main, doc, abort.signal);
  }).catch((e) => { status.textContent = e.message; fill(main, dropZone("Un autre PDF")); });
  return () => abort.abort();
}

function mount(main, doc, signal) {
  main.classList.add("editor");
  const stage = h("div.stage", { tabIndex: -1 });
  const props = h("div.props");
  const vault = h("div.vault");
  const vision = h("div.vision");
  let identity = null; // identité affichée dans le panneau
  let selected = null; // {page, item}
  let observer = null;

  // --- Historique ---
  const snapshot = () => JSON.stringify(doc.pages);
  const remember = (before = snapshot()) => {
    if (doc.history.at(-1) !== before) doc.history.push(before);
    if (doc.history.length > 100) doc.history.shift();
    undo.disabled = false;
    setDirty(true);
  };
  const setDirty = (dirty) => { if (doc.dirty !== dirty) { doc.dirty = dirty; drawTabs(); } };
  const undo = h("button", {
    disabled: !doc.history.length, title: "Ctrl+Z",
    onclick: () => {
      if (!doc.history.length) return;
      doc.pages = JSON.parse(doc.history.pop());
      undo.disabled = !doc.history.length;
      setDirty(true);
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
    if (item.type !== "text") Object.assign(node.style, { width: `${item.w * scale}px`, height: `${item.h * scale}px` });
    else node.style.fontSize = `${item.size * scale}px`;
    if (item.checked) node.querySelector(".mark").style.fontSize = `${markOf(item).size * scale}px`;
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
    const swap = (other) => {
      page.items = page.items.map((i) => (i === item ? other : i));
      const fresh = itemNode(page, other);
      node.replaceWith(fresh);
      return fresh;
    };
    const node = h("div.item." + item.type, { tabIndex: 0 });
    node.item = item;
    let text = null;
    if (item.type === "image") node.append(h("img", { src: assets[item.asset].url, alt: "", draggable: false }));
    else if (item.type === "zone") {
      node.classList.add(`kind-${item.kind}`);
      const check = item.kind === "check";
      node.title = check ? `${item.checked ? "Décocher" : "Cocher"} : ${item.label}` : `À remplir : ${item.label}`;
      node.setAttribute("role", check ? "checkbox" : "button");
      if (check) node.setAttribute("aria-checked", String(Boolean(item.checked)));
      node.setAttribute("aria-label", check ? item.label : node.title);
      if (item.checked) {
        node.classList.add("done");
        node.append(h("span.mark", { style: { fontFamily: `ppl-${item.font}`, color: item.color } }, "X"));
      }
      node.append(h("span.zone-label", { style: { fontSize: `${Math.min(13, Math.max(7, item.h * scale * 0.62))}px` } }, item.label));
      node.edit = () => fillZone(page, item, swap).catch((e) => toast(e.message, true));
    } else {
      text = h("div.text", { textContent: item.text, spellcheck: false });
      text.style.fontFamily = `ppl-${item.font}`;
      text.style.color = item.color;
      node.append(text);
      text.oninput = () => {
        item.text = text.innerText.replace(/\n$/, "");
        delete item.auto; // corrigé à la main : une nouvelle analyse n'y touche plus
        measure(item, node, scale);
        place(item, node, scale);
      };
      text.onblur = () => {
        text.contentEditable = "false";
        node.classList.remove("editing");
        if (!item.text.trim() && item.zone) { // laissée vide : la zone redevient visible
          if (selected?.item === item) select(null);
          swap(item.zone);
        } else if (!item.text.trim()) { page.items = page.items.filter((i) => i !== item); node.remove(); if (selected?.item === item) select(null); }
      };
      text.onkeydown = (e) => {
        if (e.key !== "Tab" || !item.zone) return;
        e.preventDefault();
        nextZone(e.shiftKey ? -1 : 1);
      };
      node.edit = (keep = true) => {
        if (keep) remember();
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
          if (item.type === "zone") resize(item, Math.max(5, from.w + x), Math.max(5, from.h + y));
          else if (item.type === "image") resize(item, from.w * factor, from.h * factor);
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
      const end = (e) => {
        stop.abort();
        if (moved) drawProps();
        else if (item.type === "zone" && mode === "move" && e.type === "pointerup") node.edit();
      };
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

  // --- Zones à remplir (mode vision) ---
  const ruler = h("canvas").getContext("2d");

  /** Texte posé dans une zone : taille réduite s'il le faut, aligné à gauche et centré en hauteur. */
  function textIn(zone, value, more = {}) {
    const { font = style.font, color = style.color, max = 12, ...rest } = more;
    let text = value;
    if (zone.h < 2.4 * 8) text = text.replace(/\s*\n\s*/g, ", ");
    const lines = text.split("\n");
    ruler.font = `100px ppl-${font}`;
    const widest = Math.max(1, ...lines.map((line) => ruler.measureText(line).width / 100));
    const limit = Math.min(max, zone.h / (1.2 * lines.length), (zone.w - 2) / widest);
    return { type: "text", text, font, color, size: Math.max(6, Math.floor(limit * 2) / 2),
      x: zone.x, y: zone.y, w: zone.w, h: zone.h, angle: zone.angle, zone, ...rest };
  }

  /** Croix d'une case cochée, telle qu'enregistrée dans le PDF : centrée dans sa zone. */
  function markOf(zone) {
    const { zone: _, ...mark } = textIn(zone, "X", { font: zone.font, color: zone.color, max: 60 });
    mark.w = (ruler.measureText("X").width / 100) * mark.size;
    mark.h = 1.2 * mark.size;
    return { ...mark, x: zone.x + (zone.w - mark.w) / 2, y: zone.y + (zone.h - mark.h) / 2 };
  }

  function settle(page, node) {
    const { item } = node;
    const { zone } = item;
    const { scale } = nodes.get(page.index);
    measure(item, node, scale);
    const [dx, dy] = turn((item.w - zone.w) / 2 + 1, 0, item.angle);
    item.x = zone.x + zone.w / 2 + dx - item.w / 2;
    item.y = zone.y + zone.h / 2 + dy - item.h / 2;
    place(item, node, scale);
  }

  async function fillZone(page, zone, swap) {
    if (zone.kind === "signature" || zone.kind === "initials") {
      const asset = await (zone.kind === "initials" ? loadInitials() : loadSignature());
      if (!page.items.includes(zone)) return;
      remember();
      swap(imageIn(zone, asset)).focus({ preventScroll: true });
      return;
    }
    remember();
    if (zone.kind === "check") { // la zone reste en place : un nouveau clic décoche
      Object.assign(zone, { checked: !zone.checked, touched: true, font: style.font, color: style.color });
      const node = swap(zone);
      select(page, zone, node);
      node.focus({ preventScroll: true });
      return;
    }
    const value = valueFor(identity, zone);
    const node = swap(textIn(zone, value, value ? { auto: true } : {}));
    settle(page, node);
    select(page, node.item, node);
    node.edit(false);
  }

  function imageIn(zone, asset) {
    const { ratio } = assets[asset];
    // Un paraphe posé sur une simple ligne dépasse au-dessus, comme à la main.
    const room = zone.kind === "initials" ? Math.max(zone.h, 28) : zone.h;
    const w = Math.min(zone.w, room * ratio);
    const hgt = w / ratio;
    const [dx, dy] = turn(0, Math.min(0, (zone.h - hgt) / 2), zone.angle);
    return { type: "image", asset, w, h: hgt, angle: zone.angle, x: zone.x + (zone.w - w) / 2 + dx, y: zone.y + (zone.h - hgt) / 2 + dy };
  }

  const isInitials = (image) => /paraphe|initiale/i.test(image.name);

  async function loadSignature() {
    const image = identity?.images.find((i) => !isInitials(i));
    if (!image) throw new Error("L'identité choisie n'a pas de signature : ajoutez-la dans « Identités ».");
    return loadImage(image);
  }

  /** Paraphe : image de l'identité nommée « paraphe », sinon les initiales du signataire. */
  async function loadInitials() {
    const image = identity?.images.find(isInitials);
    if (image) return loadImage(image);
    const letters = identity ? initialsOf(identity) : "";
    if (!letters) throw new Error(`Indiquez le ${identity?.kind === "company" ? "représentant" : "nom complet"} dans « Identités » pour créer le paraphe.`);
    if (!drawn.has(letters)) drawn.set(letters, await addAsset(await drawInitials(letters)));
    return drawn.get(letters);
  }

  const initialsZones = () => doc.pages.flatMap((p) => p.items).filter((i) => i.type === "zone" && i.kind === "initials");

  async function initialAll() {
    const asset = await loadInitials();
    remember();
    for (const page of doc.pages) {
      page.items = page.items.map((i) => (i.type === "zone" && i.kind === "initials" ? imageIn(i, asset) : i));
      drawItems(page);
    }
    select(null);
  }

  /** Identité changée ou complétée : les zones encore vides ou remplies automatiquement suivent. */
  function refill() {
    const before = snapshot();
    let changed = false;
    for (const page of doc.pages) {
      const fresh = new Set();
      page.items = page.items.map((item) => {
        const zone = item.type === "zone" ? item : item.auto && item.zone;
        if (!zone || !["text", "place"].includes(zone.kind)) return item;
        const value = valueFor(identity, zone);
        const next = value ? textIn(zone, value, { auto: true, font: item.font, color: item.color }) : zone;
        if (next === item || next.text === item.text) return item;
        fresh.add(next);
        return next;
      });
      if (!fresh.size) continue;
      changed = true;
      drawItems(page);
      for (const node of nodes.get(page.index).layer.children) if (fresh.has(node.item) && node.item.type === "text") settle(page, node);
    }
    if (changed) { remember(before); select(null); }
  }

  function nextZone(step = 1) {
    const all = [...stage.querySelectorAll(".item.zone:not(.done), .item.editing, .item.selected")];
    const from = all.findIndex((n) => n.matches(".editing, .selected"));
    const order = step > 0 ? [...all.slice(from + 1), ...all.slice(0, from + 1)]
      : [...all.slice(0, Math.max(from, 0)).reverse(), ...all.slice(Math.max(from, 0)).reverse()];
    const target = order.find((n) => n.matches(".zone:not(.done, .selected)")) || order.find((n) => n.matches(".zone:not(.done)"));
    document.activeElement?.blur?.();
    if (!target) return;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    // Une signature n'est jamais posée sans un clic sur sa zone.
    if (["text", "date", "place"].includes(target.item.kind)) target.edit();
    else target.focus({ preventScroll: true });
  }

  async function analyse(say, onlyVisible) {
    const chosen = identity;
    if (!chosen) throw new Error("Créez d'abord une identité.");
    document.activeElement?.blur?.();
    doc.identityId = chosen.id;
    const filled = chosen.fields.filter((f) => f.value && f.label);
    const queue = (onlyVisible ? [visiblePage()] : [...doc.pages]).map((p) => ({ ...p }));
    if (queue.length > 10 && !confirm(`Envoyer ${queue.length} pages au moteur IA ?`)) return;
    const errors = [];
    const cost = { pages: 0, input: 0, output: 0, cost: 0, unpriced: 0, unknown: 0 };
    const count = (usage) => {
      cost.pages++;
      if (!usage) { cost.unknown++; return; }
      const one = { input: usage.input, output: usage.output, cost: usage.cost ?? 0, unpriced: usage.cost == null ? 1 : 0 };
      for (const key of Object.keys(one)) { cost[key] += one[key]; doc.usage[key] += one[key]; }
    };
    const total = queue.length;
    let [done, placed, left, saved] = [0, 0, 0, false];
    const progress = () => say(`Analyse ${done}/${total}…`);
    progress();
    await api("POST", "ai/price").catch(() => {}); // tarif manquant : complété si possible, sans bloquer
    const work = async () => {
      while (queue.length && !signal.aborted) {
        const asked = queue.shift();
        try {
          const source = await doc.pdf.getPage(asked.index + 1);
          const { zones, usage } = await findZones(source, asked, chosen, filled.map((f) => f.label), hint.trim());
          count(usage);
          const page = doc.pages.find((p) => p.index === asked.index);
          if (signal.aborted || !page) continue;
          if (!saved) { remember(); saved = true; }
          // Une nouvelle analyse remplace la précédente, sauf ce qui a été écrit ou corrigé à la main.
          page.items = page.items.filter((i) => (i.type !== "zone" || i.touched) && !i.auto);
          const taken = [...page.items];
          for (const { field: index, part, ...rest } of zones) {
            const zone = { type: "zone", part, source: filled[index]?.label, ...rest };
            const [cx, cy] = [zone.x + zone.w / 2, zone.y + zone.h / 2];
            if (taken.some((i) => Math.abs(i.x + i.w / 2 - cx) < (i.w + zone.w) / 3 && Math.abs(i.y + i.h / 2 - cy) < (i.h + zone.h) / 3)) continue;
            const value = valueFor(chosen, zone);
            page.items.push(value ? textIn(zone, value, { auto: true }) : zone);
            if (value) placed++; else left++;
          }
          drawItems(page);
          for (const node of nodes.get(page.index).layer.children) if (node.item.auto) settle(page, node);
        } catch (e) {
          errors.push(e.message);
          if (e.data?.usage) count(e.data.usage); // refus ou réponse coupée : les tokens sont quand même consommés
        }
        done++;
        progress();
      }
    };
    await Promise.all([work(), work(), work()]);
    if (cost.pages) doc.usage.last = cost;
    if (signal.aborted) return;
    drawCost();
    select(null);
    if (identity !== chosen) refill(); // identité changée pendant l'analyse
    if (errors.length) toast(`${errors.length} page(s) non analysée(s) : ${errors[0]}`, true);
    if (errors.length < total) toast(placed + left ? `${placed} champ(s) rempli(s), ${left} à compléter. Vérifiez avant d'enregistrer.` : "Aucune zone à remplir trouvée.");
  }

  const cost = h("p.muted.small", { hidden: true });
  function drawCost() {
    const { last, input, output } = doc.usage;
    const money = (sum) => (sum.unpriced ? "" : `${dollars(sum.cost)}, `);
    cost.hidden = !last;
    if (!last) return;
    const n = (value) => value.toLocaleString("fr-FR");
    const total = last.input + last.output;
    if (!total) { cost.textContent = "Coût : le moteur n'indique pas les tokens consommés."; return; }
    cost.replaceChildren(...[`Dernière analyse (${last.pages} page${last.pages > 1 ? "s" : ""}) : `, h("strong", money(last)), `${n(total)} tokens (${n(last.input)} envoyés, ${n(last.output)} reçus).`
      + (last.unknown ? ` ${last.unknown} page(s) sans décompte.` : "")
      + (input + output > total ? ` Total pour ce fichier : ${money(doc.usage)}${n(input + output)} tokens.` : ""),
      last.unpriced > 0 && [" ", h("a", { href: "#account" }, "Saisir le tarif"), " pour voir le coût."]].flat().filter(Boolean));
  }

  const remaining = h("div.remaining", { hidden: true });
  const countZones = () => {
    const count = stage.querySelectorAll(".item.zone:not(.done)").length;
    remaining.hidden = !count;
    remaining.replaceChildren(h("strong", `${count} zone${count > 1 ? "s" : ""} à remplir`),
      h("button", { type: "button", onclick: () => nextZone() }, "Suivante"));
  };
  const watcher = new MutationObserver(countZones);
  watcher.observe(stage, { childList: true, subtree: true });

  /** Sans compte : ce que le panneau apporterait, à la place de son contenu. */
  const invite = (text) => [h("p.muted", text), h("a", { href: state.server.registration ? "#register" : "#login" },
    state.server.registration ? "Créer un compte" : "Se connecter")];

  async function drawVision() {
    if (!state.server.user) return vision.replaceChildren(...invite("Avec un compte, une IA repère les zones à remplir."));
    const { engine } = await api("GET", "ai");
    if (signal.aborted) return;
    if (!engine) {
      return vision.replaceChildren(h("p.muted", "Remplit le document avec l'identité et repère les zones restantes."),
        h("a", { href: "#account" }, "Configurer un moteur IA"));
    }
    vision.replaceChildren(
      h("input", { value: hint, maxLength: 500, placeholder: "Précision (ex. : je suis le locataire)", ariaLabel: "Précision pour l'IA",
        oninput: (e) => { hint = e.target.value; } }),
      h("div.actions", actionButton("Remplir avec l'IA", (say) => analyse(say, false), "secondary"),
        doc.pages.length > 1 && actionButton("Cette page", (say) => analyse(say, true), "secondary")),
      h("p.muted.small", `Pages envoyées à ${new URL(engine.url).host} ; les valeurs de l'identité ne le sont pas.`));
  }

  function visiblePage() {
    const view = stage.getBoundingClientRect();
    const middle = (Math.max(view.top, 0) + Math.min(view.bottom, innerHeight)) / 2;
    const distance = (p) => {
      const b = nodes.get(p.index).wrap.getBoundingClientRect();
      return Math.max(b.top - middle, middle - b.bottom, 0);
    };
    return doc.pages.reduce((a, b) => (distance(b) < distance(a) ? b : a));
  }

  function insert(values) {
    // Page la plus visible, élément au milieu de la zone affichée.
    const view = stage.getBoundingClientRect();
    const middle = (Math.max(view.top, 0) + Math.min(view.bottom, innerHeight)) / 2;
    const page = visiblePage();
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
    if (item.type === "zone") {
      const check = item.kind === "check";
      const others = item.kind === "initials" ? initialsZones().length : 0;
      return props.replaceChildren(h("p", check ? "Case : " : "À remplir : ", h("strong", item.label)),
        h("div.actions", h("button", { onclick: () => node.edit() }, check ? (item.checked ? "Décocher" : "Cocher") : "Remplir"),
          others > 1 && h("button", { onclick: () => initialAll().catch((e) => toast(e.message, true)) }, `Parapher les ${others} zones`),
          h("button.danger", { onclick: removeSelected }, "Retirer la zone")));
    }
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
  async function loadImage(image) {
    return addAsset(await imageBlob(image));
  }

  async function drawVault() {
    if (!state.server.user) return vault.replaceChildren(...invite("Avec un compte, vos coordonnées et votre signature s'insèrent d'un clic."));
    const list = await listIdentities();
    if (!signal.aborted) showVault(list);
  }

  function showVault(list) {
    if (!list.length) {
      return vault.replaceChildren(h("p.muted", "Enregistrez vos coordonnées et votre signature pour les insérer d'un clic."),
        h("a", { href: "#identities" }, "Créer une identité"));
    }
    const chosen = list.find((i) => i.id === doc.identityId) || list.find((i) => i.id === identityId) || list[0];
    identity = chosen;
    // Document déjà rempli avec une autre identité, ou avec celle-ci avant sa modification.
    const content = JSON.stringify([chosen.id, chosen.fields]);
    if (doc.identity && doc.identity !== content) refill();
    doc.identity = content;
    const filled = chosen.fields.filter((f) => f.value);
    // Le paraphe dessiné s'ajoute aux images, sauf si l'identité a le sien.
    const initials = !chosen.images.some(isInitials) && initialsOf(chosen) && h("button", {
      title: "Insérer le paraphe",
      onclick: async () => {
        try { insertImage(await loadInitials(), 60); } catch (e) { toast(e.message, true); }
      },
    });
    if (initials) loadInitials().then((asset) => initials.replaceChildren(h("img", { src: assets[asset].url, alt: "Paraphe" }))).catch(() => {});
    vault.replaceChildren(
      h("select", { ariaLabel: "Identité", onchange: (e) => { identityId = doc.identityId = +e.target.value; showVault(list); } },
        list.map((i) => h("option", { value: i.id, selected: i === chosen }, i.name))),
      h("div.signatures", chosen.images.map((image) => h("button", {
        title: `Insérer « ${image.name} »`,
        onclick: async () => {
          try { insertImage(await loadImage(image)); } catch (e) { toast(e.message, true); }
        },
      }, picture(image, image.name))), initials),
      h("div.chips", filled.map((f) => h("button", { title: f.value, onclick: () => insertText(f.value) }, f.label)),
        filled.length > 1 && h("button", { onclick: () => insertText(filled.map((f) => f.value).join("\n")) }, "Tout")));
  }

  // --- Enregistrement ---
  async function save(say, store = false) {
    document.activeElement?.blur?.();
    const used = [...new Set(doc.pages.flatMap((p) => p.items).filter((i) => i.type === "image").map((i) => i.asset))];
    const pages = doc.pages.map((p) => ({
      index: p.index, rotate: p.rotate,
      items: p.items.filter((i) => i.type !== "zone" || i.checked).map((i) => (i.checked ? markOf(i) : i)).map(({ zone, auto, ...i }) => (i.type === "image" ? { ...i, file: used.indexOf(i.asset) + 1 } : i)),
    }));
    const images = used.map((a) => assets[a].blob);
    say("Traitement…");
    const file = await orServer(() => edit(doc.file, pages, images), async () => (await runTool("edit", [doc.file, ...images], { pages },
      (p) => say(p < 1 ? `Envoi ${Math.round(p * 100)} %` : "Traitement…"))).file);
    if (store) await keep(file); else download(file);
    setDirty(false);
    state.results.unshift({ file, note: "" });
    state.results.length = Math.min(state.results.length, 5);
    const empty = doc.pages.flatMap((p) => p.items).filter((i) => i.type === "zone" && !i.checked).length;
    if (!store || empty) toast(`${file.name} ${store ? "conservé" : "téléchargé"}${empty ? ` ; ${empty} zone(s) non remplie(s), absentes du PDF` : ""}`);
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
      h("div.actions",
        h("button", { onclick: () => insertText("Texte").edit() }, "+ Texte"),
        h("button", { onclick: () => picker.click() }, "+ Image"),
        h("button", { onclick: () => insertText(new Date().toLocaleDateString("fr-FR")) }, "+ Date"),
        h("button", { onclick: () => insertText("Lu et approuvé") }, "+ Lu et approuvé"), picker),
      h("h2", "Identité"), vault,
      h("h2", "Mode vision"), vision, cost, remaining,
      h("h2", "Élément"), props,
      h("div.save", actionButton("Enregistrer le PDF", (say) => save(say)),
        canStore() && actionButton("Enregistrer dans mes fichiers", (say) => save(say, true), "secondary"),
        h("div.actions", undo,
          h("button.icon", { onclick: () => setZoom(1 / 1.25), ariaLabel: "Réduire", title: "Réduire" }, "−"),
          h("button.icon", { onclick: () => setZoom(1.25), ariaLabel: "Agrandir", title: "Agrandir" }, "+"),
          h("button.link", { onclick: () => closeFiles([doc.file]) }, "Fermer")))),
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
    else if ((e.key === "Enter" || (e.key === " " && selected.item.kind === "check")) && selected.node.edit && e.target === selected.node) { e.preventDefault(); selected.node.edit(); }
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
  signal.addEventListener("abort", () => { observer?.disconnect(); watcher.disconnect(); });

  // Les polices doivent être prêtes avant de mesurer les textes.
  Promise.all(Object.keys(FONTS).map((f) => document.fonts.load(`12px ppl-${f}`))).then(() => {
    if (signal.aborted) return null;
    drawAll();
    return drawVault(); // après les pages : l'identité modifiée entre-temps peut y changer des textes
  }).catch((e) => toast(e.message, true));
  drawCost();
  drawVision().catch((e) => toast(e.message, true));
}
