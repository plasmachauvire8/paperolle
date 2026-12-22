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

/** Renvoie les zones de la page : {kind, label, field, part, x, y, w, h, angle}, en points, page non tournée. */
export async function findZones(source, page, identity, labels, hint) {
  const angle = (page.own + page.rotate) % 360;
  const natural = source.getViewport({ scale: 1, rotation: angle });
  const scale = imageScale(natural.width, natural.height);
  const viewport = source.getViewport({ scale, rotation: angle });
  const canvas = h("canvas", { width: Math.round(viewport.width), height: Math.round(viewport.height) });
  await source.render({ canvas, viewport, background: "#fff" }).promise;
  const { zones } = await api("POST", "ai/page", {
    image: canvas.toDataURL("image/jpeg", 0.92).split(",")[1], width: canvas.width, height: canvas.height,
    texts: await readTexts(source, viewport), labels, kind: identity.kind, hint,
  });
  const r = (-angle * Math.PI) / 180;
  return zones.map(({ x0, y0, x1, y1, ...zone }) => {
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
}

/** Partie demandée d'une information ; vide si on ne sait pas la séparer sans risque. */
export function partOf(value, part) {
  if (part === "all") return value;
  if (part === "postcode" || part === "city") {
    const match = value.match(/(?:^|\s)((?:[A-Z]{1,2}-)?\d{4,5})\s+(\D+)$/);
    return match ? match[part === "postcode" ? 1 : 2].trim() : "";
  }
  const words = value.trim().split(/\s+/);
  const upper = words.filter((w) => w.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase());
  // « Jean DUPONT MARTIN » se sépare par les majuscules, « Jean Dupont » par l'ordre ; sinon, à la main.
  const last = upper.length && upper.length < words.length ? upper : words.length === 2 ? [words[1]] : null;
  if (!last) return "";
  return (part === "last_name" ? last : words.filter((w) => !last.includes(w))).join(" ");
}
