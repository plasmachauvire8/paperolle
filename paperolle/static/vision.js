// Mode vision : prépare une page pour le moteur d'IA et ramène ses réponses dans le repère de la page.
import { api, h } from "./ui.js";

/**
 * Taille d'image lue telle quelle par les modèles courants (1568 px et 1568 carreaux de 28 px).
 * Au-delà, certains la réduisent et toutes les positions seraient décalées.
 */
function imageScale(w, hgt) {
  const fits = (s) => {
    const [a, b] = [Math.ceil(Math.round(w * s) / 28), Math.ceil(Math.round(hgt * s) / 28)];
    return a <= 56 && b <= 56 && a * b <= 1568;
  };
  let [low, high] = [0, 1600 / Math.max(w, hgt)];
  for (let i = 0; i < 25; i++) { const mid = (low + high) / 2; if (fits(mid)) low = mid; else high = mid; }
  return low;
}

const box = (points) => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(Math.round);
};

/** Texte imprimé et champs du PDF, avec leur position dans l'image. */
async function readTexts(source, viewport) {
  const lines = [];
  for (const item of (await source.getTextContent()).items) {
    if (!item.str?.trim()) continue;
    const [a, b, c, d, x, y] = item.transform;
    const along = Math.hypot(a, b) || 1;
    const up = Math.hypot(c, d) || 1;
    const [wx, wy] = [(a / along) * item.width, (b / along) * item.width];
    const [ux, uy] = [(c / up) * item.height, (d / up) * item.height];
    const corners = [[x, y], [x + wx, y + wy], [x + ux, y + uy], [x + wx + ux, y + wy + uy]];
    lines.push(`${box(corners.map(([px, py]) => viewport.convertToViewportPoint(px, py)))} ${item.str}`);
  }
  for (const note of await source.getAnnotations()) {
    if (note.subtype !== "Widget" || note.fieldValue || note.hidden) continue;
    const [x0, y0, x1, y1] = note.rect;
    lines.push(`${box([viewport.convertToViewportPoint(x0, y0), viewport.convertToViewportPoint(x1, y1)])} [champ de formulaire vide]`);
  }
  return lines.join("\n").slice(0, 100000);
}

/** Renvoie les zones de la page : {kind, label, field, topic, part, x, y, w, h, angle}, en points, page non tournée. */
export async function findZones(source, page, identity, labels, hint) {
  const angle = (page.own + page.rotate) % 360;
  const natural = source.getViewport({ scale: 1, rotation: angle });
  const scale = imageScale(natural.width, natural.height);
  const viewport = source.getViewport({ scale, rotation: angle });
  const canvas = h("canvas", { width: Math.round(viewport.width), height: Math.round(viewport.height) });
  await source.render({ canvas, viewport, background: "#fff" }).promise;
  const { zones, usage } = await api("POST", "ai/page", {
    image: canvas.toDataURL("image/jpeg", 0.92).split(",")[1], width: canvas.width, height: canvas.height,
    texts: await readTexts(source, viewport), labels, kind: identity.kind, hint,
  });
  const r = (-angle * Math.PI) / 180;
  const placed = zones.map(({ x0, y0, x1, y1, ...zone }) => {
    const [w, hgt] = [(x1 - x0) / scale, (y1 - y0) / scale];
    // Décalage depuis le centre de la page affichée, ramené dans la page non tournée.
    const dx = (x0 + x1) / 2 / scale - natural.width / 2;
    const dy = (y0 + y1) / 2 / scale - natural.height / 2;
    return {
      ...zone, w, h: hgt, angle: (360 - angle) % 360,
      x: page.w / 2 + dx * Math.cos(r) - dy * Math.sin(r) - w / 2,
      y: page.h / 2 + dx * Math.sin(r) + dy * Math.cos(r) - hgt / 2,
    };
  });
  return { zones: placed, usage };
}

/** Ville de l'identité, pour « Fait à … » : champ « Ville », sinon ce qui suit un code postal dans une adresse. */
export function cityOf(identity) {
  const rank = ({ label }) => (/naissance|rcs|greffe/i.test(label) ? 2 : /ville|commune|localité|city/i.test(label) ? 0 : /adresse|siège|domicile|address/i.test(label) ? 1 : 2);
  const fields = identity.fields.filter((f) => f.value && rank(f) < 2).sort((a, b) => rank(a) - rank(b));
  const clean = (city) => city.replace(/\s+cedex\b.*$/i, "").replace(/[\s,;-]+$/, "").trim();
  for (const f of fields) {
    for (const line of f.value.split(/[\n,;]/).reverse()) {
      const match = line.match(/(?:^|\s)(?:[A-Z]{1,2}-)?(?:\d{4,5}|\d{2} \d{3})\s+(?!(?:bis|ter|rue|route|avenue|av\.|chemin|boulevard|bd|place|allée|impasse|quai|cours|square|lieu)\b)(\D+?)(?:\s+\d{1,2})?(?:\s+cedex.*)?$/i);
      if (match) return clean(match[1]);
    }
    if (rank(f) === 0 && !/\d/.test(f.value)) return clean(f.value.split("\n")[0]);
  }
  return "";
}

/** Date du jour, ou la partie demandée par une case. */
export function today(part = "all") {
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const year = String(now.getFullYear());
  return { day: two(now.getDate()), month: two(now.getMonth() + 1), year, year_end: year.slice(2) }[part] || now.toLocaleDateString("fr-FR");
}

const MONTHS = ["jan", "fev", "mar", "avr", "mai", "juin", "juil", "aou", "sep", "oct", "nov", "dec"];

/** Jour, mois ou année d'une date écrite : 05/03/1980, 5 mars 1980 ou 1980-03-05. */
function datePart(value, part) {
  const text = value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const iso = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  const match = iso ? [iso[0], iso[3], iso[2], iso[1]] : text.match(/\b(\d{1,2})(?:er)?[\s/.-]+(\d{1,2}|[a-z]+)\.?[\s/.-]+(\d{4})\b/);
  if (!match) return "";
  const month = /\d/.test(match[2]) ? +match[2] : MONTHS.findIndex((m) => match[2].startsWith(m)) + 1;
  if (month < 1 || month > 12) return "";
  const two = (n) => String(n).padStart(2, "0");
  return { day: two(match[1]), month: two(month), year: match[3], year_end: match[3].slice(2) }[part];
}

/** Partie demandée d'une information ; vide si on ne sait pas la séparer sans risque. */
export function partOf(value, part) {
  if (part === "all") return value;
  if (part === "postcode" || part === "city") {
    const match = value.match(/(?:^|\s)((?:[A-Z]{1,2}-)?\d{4,5})\s+(\D+)$/);
    if (match) return match[part === "postcode" ? 1 : 2].trim();
    return part === "city" && !/\d/.test(value) ? value : ""; // déjà une ville seule
  }
  if (["day", "month", "year", "year_end"].includes(part)) return datePart(value, part);
  const words = value.trim().replace(/^(m\.|mr\.?|mme\.?|mlle\.?|monsieur|madame)\s+/i, "").split(/\s+/);
  const upper = words.filter((w) => w.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase());
  // « Jean DUPONT MARTIN » se sépare par les majuscules, « Jean Dupont » par l'ordre ; sinon, à la main.
  const last = upper.length && upper.length < words.length ? upper : words.length === 2 ? [words[1]] : null;
  if (!last) return "";
  return (part === "last_name" ? last : words.filter((w) => !last.includes(w))).join(" ");
}
