// Modifier, assembler, découper et mettre des images en PDF dans le navigateur : le document ne part pas.
// Même rendu que jobs.py, qui reste utilisé pour les formats que le navigateur ne sait pas lire.
import { zip } from "./zip.js";

const FONTS = { sans: "LiberationSans-Regular", bold: "LiberationSans-Bold", serif: "Tinos-Regular", mono: "Cousine-Regular", hand: "Caveat-Regular" };
const LINE_HEIGHT = 1.2;
const BASELINE = 0.925;
const A4 = [595.276, 841.89];
const MAX_PIXELS = 50_000_000;

/** Erreur à montrer telle quelle : le serveur ne ferait pas mieux. */
export class UserError extends Error {}

/**
 * pdf-lib appelle subset.encode() sans argument s'il existe (fontkit 2) ; dans cette version de fontkit, cette méthode
 * attend un flux. On la cache pour qu'il prenne encodeStream(), prévu pour elle.
 */
const adapted = (fontkit) => ({
  create(...args) {
    const font = fontkit.create(...args);
    // Un caractère, un signe : ni ligature ni lettre de rechange, dont pdf-lib ne connaît pas la largeur.
    font.layout = (text) => ({ glyphs: [...text].map((char) => font.glyphForCodePoint(char.codePointAt(0))) });
    const createSubset = font.createSubset.bind(font);
    font.createSubset = () => {
      const subset = createSubset();
      const { encode, encodeStream } = subset;
      const inner = Object.create(subset, { encode: { value: encode } });
      subset.encode = undefined;
      subset.encodeStream = () => encodeStream.call(inner);
      return subset;
    };
    return font;
  },
});

let loading = null;
/** Bibliothèques (1,4 Mo), chargées au premier besoin depuis ce site. */
const library = () => (loading ??= Promise.all([
  import("./vendor/pdf-lib/pdf-lib.esm.min.js"), import("./vendor/pdf-lib/fontkit.umd.min.js"),
]).then(([lib]) => ({ ...lib, fontkit: adapted(globalThis.fontkit) })).catch((e) => { loading = null; throw e; }));

/** Nom sans extension ni caractère interdit, comme stem() dans jobs.py. */
export const stem = (name) => name.replace(/.*[\\/]/, "").replace(/\.[^.]*$/, "").replace(/[\u0000-\u001f<>:"|?*]/g, "").replace(/^[ .]+|[ .]+$/g, "").slice(0, 120) || "document";

/** Le navigateur échoue sur un PDF inhabituel : le serveur sait souvent le lire, mais rien ne part sans accord. */
export async function orServer(here, server) {
  try { return await here(); } catch (e) {
    if (e instanceof UserError) throw e;
    console.warn("traitement local impossible", e);
    if (!confirm("Votre navigateur n'arrive pas à traiter ce document.\n\nL'envoyer au serveur ? Il le lira le temps du traitement, puis le supprimera.")) {
      throw new Error("Traitement impossible dans ce navigateur. Rien n'a été envoyé.");
    }
    return server();
  }
}
const quarter = (degrees) => ((Math.round(degrees / 90) * 90) % 360 + 360) % 360;
const pdfFile = (bytes, name) => new File([bytes], name, { type: "application/pdf" });
const SAVE = { addDefaultPage: false, updateFieldAppearances: false, useObjectStreams: true };

// --- Documents ---
async function open(lib, file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const options = { updateMetadata: false, throwOnInvalidObject: true };
  let doc;
  try { doc = await lib.PDFDocument.load(bytes, options); } catch (e) {
    if (!(e instanceof lib.EncryptedPDFError)) throw e;
    // Restrictions sans mot de passe d'ouverture : lisible par tous.
    try { doc = await lib.PDFDocument.load(bytes, { ...options, password: "" }); } catch {
      throw new UserError("Ce PDF est protégé par un mot de passe : retirez-le d'abord.");
    }
    doc.context.trailerInfo.Encrypt = undefined;
  }
  if (!doc.getPageCount()) throw new UserError("Ce PDF ne contient aucune page.");
  return doc;
}

async function create(lib) {
  const doc = await lib.PDFDocument.create({ updateMetadata: false });
  doc.setProducer("Paperolle");
  return doc;
}

const INHERITED = ["Resources", "MediaBox", "CropBox", "Rotate"];

/** Éléments de formulaire d'une page : références et champs racines auxquels ils appartiennent. */
function widgets(lib, leaf) {
  const { PDFName, PDFDict, PDFRef } = lib;
  const found = [];
  const annots = leaf.Annots();
  for (let i = 0; i < (annots?.size() ?? 0); i++) {
    const ref = annots.get(i);
    const dict = leaf.context.lookup(ref);
    if (!(ref instanceof PDFRef) || !(dict instanceof PDFDict) || dict.get(PDFName.of("Subtype")) !== PDFName.of("Widget")) continue;
    let root = ref;
    for (let depth = 0; depth < 50; depth++) {
      const parent = leaf.context.lookup(root)?.get?.(PDFName.of("Parent"));
      if (!(parent instanceof PDFRef)) break;
      root = parent;
    }
    found.push({ ref, root });
  }
  return found;
}

/**
 * Copie des pages d'un document dans un autre. Un lien vers une page non choisie devient sans effet, au lieu
 * d'embarquer cette page entière dans le résultat, comme le ferait copyPages().
 */
function copyPages(lib, target, source, indices) {
  const { PDFName, PDFDict, PDFArray, PDFObjectCopier, PDFPage } = lib;
  const copier = PDFObjectCopier.for(source.context, target.context);
  const pages = source.getPages();
  const refs = pages.map((page) => {
    const ref = target.context.nextRef();
    copier.traversedObjects.set(page.ref, ref);
    return ref;
  });
  const placed = new Set();
  const roots = new Set();
  const added = indices.map((index) => {
    const { node } = pages[index];
    widgets(lib, node).forEach(({ root }) => roots.add(root));
    const ref = placed.has(index) ? target.context.nextRef() : refs[index];
    placed.add(index);
    const leaf = copier.copy(node);
    target.context.assign(ref, leaf);
    return target.addPage(PDFPage.of(leaf, ref, target));
  });
  const form = source.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
  if (form && roots.size) {
    let merged = target.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
    if (!merged) {
      merged = target.context.obj({ Fields: [] });
      for (const key of ["DR", "DA", "NeedAppearances"]) {
        const value = form.get(PDFName.of(key));
        if (value) merged.set(PDFName.of(key), copier.copy(value));
      }
      target.catalog.set(PDFName.of("AcroForm"), target.context.register(merged));
    }
    const fields = merged.lookup(PDFName.of("Fields"), PDFArray);
    roots.forEach((root) => fields.push(copier.copy(root)));
  }
  return added;
}

/** Garde les pages voulues, dans l'ordre. Une page retirée disparaît du fichier, avec ses champs de formulaire. */
function arrange(lib, doc, order) {
  const { PDFName, PDFDict, PDFArray, PDFRef } = lib;
  const { context, catalog } = doc;
  const pages = doc.getPages();
  const kept = order.map((i) => pages[i]);
  const root = context.obj({ Type: "Pages", Kids: kept.map((p) => p.ref), Count: kept.length });
  const rootRef = context.register(root);
  for (const { node } of kept) {
    for (const key of INHERITED) {
      const value = node.getInheritableAttribute(PDFName.of(key));
      if (value && !node.get(PDFName.of(key))) node.set(PDFName.of(key), value);
    }
  }
  const alive = new Set(kept.flatMap((p) => widgets(lib, p.node).map((w) => w.ref)));
  const dropped = pages.filter((p) => !kept.includes(p));
  for (const { node, ref } of dropped) {
    widgets(lib, node).forEach((w) => { if (!alive.has(w.ref)) context.delete(w.ref); });
    context.delete(ref);
  }
  for (const { node } of kept) node.set(PDFName.of("Parent"), rootRef);
  catalog.set(PDFName.of("Pages"), rootRef);
  if (!dropped.length) return;
  // Champs dont il ne reste aucun élément : leur valeur ne doit pas survivre à la page.
  const prune = (list, depth = 0) => {
    for (let i = list.size() - 1; i >= 0; i--) {
      const item = context.lookup(list.get(i));
      const kids = item instanceof PDFDict ? item.lookupMaybe(PDFName.of("Kids"), PDFArray) : null;
      if (kids && depth < 50) prune(kids, depth + 1);
      if (!item || (kids && !kids.size())) {
        if (list.get(i) instanceof PDFRef) context.delete(list.get(i));
        list.remove(i);
      }
    }
  };
  const fields = catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict)?.lookupMaybe(PDFName.of("Fields"), PDFArray);
  if (fields) prune(fields);
}

/** Retire les objets que plus rien n'utilise : pages supprimées, anciennes versions du document. */
function sweep(lib, doc) {
  const { PDFDict, PDFArray, PDFStream, PDFRef } = lib;
  const { context } = doc;
  const seen = new Set();
  const { Root, Info, ID } = context.trailerInfo;
  const todo = [Root, Info, ID].filter(Boolean);
  while (todo.length) {
    let item = todo.pop();
    if (item instanceof PDFRef) {
      if (seen.has(item)) continue;
      seen.add(item);
      item = context.lookup(item);
    }
    if (item instanceof PDFStream) item = item.dict;
    if (item instanceof PDFDict) for (const [, value] of item.entries()) todo.push(value);
    else if (item instanceof PDFArray) for (let i = 0; i < item.size(); i++) todo.push(item.get(i));
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!seen.has(ref)) context.delete(ref);
}

async function finish(lib, doc) {
  await doc.flush(); // polices et images insérées
  sweep(lib, doc);
  return doc.save(SAVE);
}

// --- Images ---
/** Lit l'en-tête d'un JPEG et retire ses métadonnées (lieu, appareil…), sans toucher à l'image. */
function readJpeg(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const info = { orientation: 1, dpi: 0, channels: 0 };
  const parts = [bytes.subarray(0, 2)];
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at++; continue; }
    const size = view.getUint16(at + 2);
    if (marker === 0xda) { parts.push(bytes.subarray(at)); return { ...info, clean: new Blob(parts) }; }
    const text = String.fromCharCode(...bytes.subarray(at + 4, at + 10));
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (bytes[at + 4] !== 8) return null;
      info.channels = bytes[at + 9];
    } else if (marker === 0xe0 && text.startsWith("JFIF")) {
      const unit = bytes[at + 11];
      if (unit) info.dpi = view.getUint16(at + 12) * (unit === 2 ? 2.54 : 1);
    } else if (marker === 0xe1 && text.startsWith("Exif")) {
      info.orientation = readOrientation(view, at + 10, at + 2 + size) || 1;
    }
    // Gardés : JFIF, profil de couleurs (APP2), indication Adobe (APP14). Retirés : autres APPn et commentaires.
    const extra = (marker >= 0xe0 && marker <= 0xef && ![0xe0, 0xe2, 0xee].includes(marker)) || marker === 0xfe;
    if (!extra) parts.push(bytes.subarray(at, at + 2 + size));
    at += 2 + size;
  }
  return null;
}

function readOrientation(view, start, end) {
  try {
    const little = view.getUint16(start) === 0x4949;
    const directory = start + view.getUint32(start + 4, little);
    const count = view.getUint16(directory, little);
    for (let i = 0; i < count && directory + 14 + i * 12 <= end; i++) {
      const entry = directory + 2 + i * 12;
      if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
    }
  } catch { /* en-tête abîmé : orientation normale */ }
  return 1;
}

function pngDpi(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 21 <= bytes.length; at += 12 + view.getUint32(at)) {
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type === "pHYs" && bytes[at + 16] === 1) return view.getUint32(at + 8) * 0.0254;
    if (type === "IDAT") break;
  }
  return 0;
}

/** Redessine une image. paper : fond blanc à la place de la transparence. */
async function redraw(blob, { paper = false, limit = Infinity, jpeg = false } = {}) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new UserError("Image illisible.")); img.src = url; });
    const [w, h] = [img.naturalWidth, img.naturalHeight];
    const scale = Math.min(1, limit / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const context = canvas.getContext("2d");
    if (paper) { context.fillStyle = "#fff"; context.fillRect(0, 0, canvas.width, canvas.height); }
    context.imageSmoothingQuality = "high";
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const out = await new Promise((resolve) => { canvas.toBlob(resolve, jpeg ? "image/jpeg" : "image/png", 0.92); });
    if (!out) throw new UserError("Image trop grande pour ce navigateur.");
    return { bytes: new Uint8Array(await out.arrayBuffer()), shrunk: scale };
  } finally { URL.revokeObjectURL(url); }
}

const isJpeg = (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8;

/** Ajoute une page avec l'image : A4 avec marges, ou page à la taille de l'image. */
async function addImagePage(lib, doc, file, mode, turn = 0) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const jpeg = isJpeg(bytes) ? readJpeg(bytes) : null;
  let dpi = jpeg ? jpeg.dpi : file.type === "image/png" ? pngDpi(bytes) : 0;
  let rotate = 0;
  let image = null;
  // JPEG intégré sans perte ; son orientation passe par la rotation de la page.
  const direct = jpeg && [1, 3].includes(jpeg.channels) && { 1: 0, 3: 180, 6: 90, 8: 270 }[jpeg.orientation];
  if (typeof direct === "number") {
    image = await doc.embedJpg(new Uint8Array(await jpeg.clean.arrayBuffer()));
    rotate = direct;
  } else {
    const photo = Boolean(jpeg) || file.type === "image/webp" || file.type === "image/avif";
    const drawn = await redraw(file, { paper: true, jpeg: photo });
    image = photo ? await doc.embedJpg(drawn.bytes) : await doc.embedPng(drawn.bytes);
    dpi = (dpi >= 50 && dpi <= 1200 ? dpi : 96) * drawn.shrunk; // image réduite : la page garde sa taille
  }
  const { width: w, height: h } = image;
  let [pw, ph] = h >= w ? A4 : [A4[1], A4[0]];
  let margin = 24;
  if (mode === "image") {
    if (!(dpi > 0 && dpi <= 1200) || (typeof direct === "number" && dpi < 50)) dpi = 96;
    const shrink = Math.min(1, 14400 / Math.max((w * 72) / dpi, (h * 72) / dpi));
    [pw, ph, margin] = [((w * 72) / dpi) * shrink, ((h * 72) / dpi) * shrink, 0];
  }
  let scale = Math.min((pw - 2 * margin) / w, (ph - 2 * margin) / h);
  if (mode !== "image") scale = Math.min(scale, 1); // 72 ppp au minimum : ne pas agrandir une petite image
  const page = doc.addPage([pw, ph]);
  page.drawImage(image, { x: (pw - w * scale) / 2, y: (ph - h * scale) / 2, width: w * scale, height: h * scale });
  if (quarter(rotate + turn)) page.setRotation(lib.degrees(quarter(rotate + turn)));
}

// --- Outils ---
export async function imageToPdf(file, mode) {
  const lib = await library();
  const doc = await create(lib);
  await addImagePage(lib, doc, file, mode);
  return pdfFile(await finish(lib, doc), `${stem(file.name)}.pdf`);
}

/** parts : fichiers PDF ou images lisibles par le navigateur, avec leur rotation. */
export async function merge(parts, name, mode, say = () => {}) {
  const lib = await library();
  const doc = await create(lib);
  for (const [i, { file, turn, pdf }] of parts.entries()) {
    say(`Assemblage ${i + 1}/${parts.length}…`);
    if (!pdf) { await addImagePage(lib, doc, file, mode, turn); continue; }
    const source = await open(lib, file);
    for (const page of copyPages(lib, doc, source, source.getPageIndices())) {
      if (quarter(turn)) page.setRotation(lib.degrees(quarter(page.getRotation().angle + turn)));
    }
  }
  return pdfFile(await finish(lib, doc), name);
}

/** « 1-3, 5, 8- » → [[1, 3], [5, 5], [8, dernière]] */
export function parseRanges(text, count) {
  const ranges = text.split(/[,;]/).map((part) => part.trim()).filter(Boolean).map((part) => {
    const m = part.match(/^(\d{1,6})\s*(?:(-)\s*(\d{1,6})?)?$/);
    if (!m) throw new UserError(`Plage invalide : « ${part.slice(0, 30)} ». Exemple : 1-3, 5, 8-`);
    const first = Number(m[1]);
    const last = m[3] ? Number(m[3]) : m[2] ? count : first;
    if (!(first >= 1 && first <= last && last <= count)) throw new UserError(`Plage hors du document : « ${part} » (${count} pages).`);
    return [first, last];
  });
  if (!ranges.length) throw new UserError("Indiquez au moins une page.");
  if (ranges.length > 2000) throw new UserError("Trop de plages.");
  return ranges;
}

export async function split(file, { mode, ranges: text, every }, say = () => {}) {
  const lib = await library();
  const source = await open(lib, file);
  const count = source.getPageCount();
  let ranges;
  if (mode === "every") {
    if (!(every >= 1)) throw new UserError("Indiquez un nombre de pages.");
    const n = Math.floor(every);
    ranges = Array.from({ length: Math.ceil(count / n) }, (_, i) => [i * n + 1, Math.min((i + 1) * n, count)]);
  } else ranges = parseRanges(text, count);
  const base = stem(file.name);
  const pagesOf = ([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a - 1 + i);
  const groups = mode === "extract" ? [[`${base} - extrait.pdf`, ranges.flatMap(pagesOf)]]
    : ranges.map((r) => [`${base} - p${r[0]}${r[1] > r[0] ? `-${r[1]}` : ""}.pdf`, pagesOf(r)]);
  const out = [];
  for (const [name, indices] of groups) {
    say(`Découpe ${out.length + 1}/${groups.length}…`);
    const doc = await create(lib);
    copyPages(lib, doc, source, indices);
    out.push(pdfFile(await finish(lib, doc), name));
  }
  return out.length === 1 ? out[0] : zip(out, `${base} - découpe.zip`);
}

/** Zone affichée : intersection de CropBox et MediaBox, comme dans pdf.js. */
function visibleBox(page) {
  const edges = ({ x, y, width, height }) => [Math.min(x, x + width), Math.min(y, y + height), Math.max(x, x + width), Math.max(y, y + height)];
  const [m, c] = [edges(page.getMediaBox()), edges(page.getCropBox())];
  const box = [Math.max(m[0], c[0]), Math.max(m[1], c[1]), Math.min(m[2], c[2]), Math.min(m[3], c[3])];
  return box[2] > box[0] && box[3] > box[1] ? box : m;
}

/**
 * pages : ordre, rotation et éléments de chaque page gardée. Coordonnées en points dans la page non tournée, origine en
 * haut à gauche. images : contenus désignés par item.file (à partir de 1).
 */
export async function edit(file, pages, images) {
  const lib = await library();
  const doc = await open(lib, file);
  doc.registerFontkit(lib.fontkit);
  const all = doc.getPages();
  const fonts = {};
  const font = async (key) => {
    if (!fonts[key]) {
      const response = await fetch(`fonts/${FONTS[key]}.ttf`);
      if (!response.ok) throw new Error("Police introuvable.");
      // fontkit perd des lettres en réduisant Caveat : gardée entière.
      fonts[key] = doc.embedFont(await response.arrayBuffer(), { subset: key !== "hand" });
    }
    return fonts[key];
  };
  const embedded = {};
  const picture = (index) => (embedded[index] ??= (async () => {
    const bytes = new Uint8Array(await images[index - 1].arrayBuffer());
    const jpeg = isJpeg(bytes) ? readJpeg(bytes) : null;
    if (jpeg && jpeg.orientation === 1 && [1, 3].includes(jpeg.channels)) return doc.embedJpg(new Uint8Array(await jpeg.clean.arrayBuffer()));
    const drawn = await redraw(images[index - 1], { limit: 3000, jpeg: Boolean(jpeg) });
    return jpeg ? doc.embedJpg(drawn.bytes) : doc.embedPng(drawn.bytes);
  })());

  for (const spec of pages) {
    const page = all[spec.index];
    if (spec.items.length) {
      // Contenu partagé entre deux pages : l'ajout ne doit paraître que sur celle-ci.
      const contents = page.node.Contents();
      if (contents instanceof lib.PDFArray) page.node.set(lib.PDFName.of("Contents"), contents.clone());
      const [x0, y0, , y1] = visibleBox(page);
      for (const item of spec.items) {
        const angle = (-(item.angle || 0) * Math.PI) / 180;
        // Repère centré sur l'élément, pour tourner autour de son centre.
        page.pushOperators(lib.pushGraphicsState(), lib.concatTransformationMatrix(1, 0, 0, 1, x0 + item.x + item.w / 2, y1 - item.y - item.h / 2),
          lib.concatTransformationMatrix(Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0));
        if (item.type === "image") {
          page.drawImage(await picture(item.file), { x: -item.w / 2, y: -item.h / 2, width: item.w, height: item.h });
        } else {
          const color = lib.rgb(...[1, 3, 5].map((i) => parseInt(item.color.slice(i, i + 2), 16) / 255));
          for (const [i, line] of item.text.split("\n").entries()) {
            await drawLine(page, line, item, color, -item.w / 2, item.h / 2 - (BASELINE + i * LINE_HEIGHT) * item.size, font);
          }
        }
        page.pushOperators(lib.popGraphicsState());
      }
    }
    if (quarter(spec.rotate)) page.setRotation(lib.degrees(quarter(page.getRotation().angle + spec.rotate)));
  }
  await doc.flush();
  const order = pages.map((p) => p.index);
  if (order.length !== all.length || order.some((n, i) => n !== i)) arrange(lib, doc, order);
  sweep(lib, doc);
  return pdfFile(await doc.save(SAVE), `${stem(file.name)} - modifié.pdf`);
}

/** Écrit une ligne ; un caractère absent de la police est pris dans une autre. */
async function drawLine(page, line, item, color, x, y, font) {
  const runs = [];
  for (let char of line) {
    let use = null;
    for (const key of [item.font, "sans", "serif", "mono"]) {
      if ((await font(key)).embedder.font.hasGlyphForCodePoint(char.codePointAt(0))) { use = key; break; }
    }
    if (!use) [use, char] = [item.font, "?"];
    if (runs.at(-1)?.[0] === use) runs.at(-1)[1] += char; else runs.push([use, char]);
  }
  for (const [key, text] of runs) {
    const face = await font(key);
    page.drawText(text, { x, y, size: item.size, font: face, color });
    x += face.widthOfTextAtSize(text, item.size);
  }
}
