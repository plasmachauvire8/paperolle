// Affichage des PDF dans le navigateur (pdf.js).
import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";

const base = new URL("./vendor/pdfjs/", import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.mjs`;
const cache = new WeakMap();

export const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);
export const isImage = (file) => /^image\/(png|jpeg|gif|webp|bmp|avif|svg\+xml)$/.test(file.type);
/** Image en pixels, que le navigateur sait réduire. */
export const isPhoto = (file) => isImage(file) && file.type !== "image/svg+xml";

export function openPdf(file) {
  if (!cache.has(file)) {
    cache.set(file, (async () => {
      try {
        return await pdfjs.getDocument({
          data: await file.arrayBuffer(),
          cMapUrl: `${base}cmaps/`, cMapPacked: true,
          standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/`,
        }).promise;
      } catch (e) {
        throw new Error(e.name === "PasswordException" ? "Ce PDF est protégé par un mot de passe." : "Ce PDF est illisible.");
      }
    })());
  }
  return cache.get(file);
}

/** Dessine une page à la largeur voulue (pixels CSS). rotation absolue, par défaut celle du PDF. */
export async function drawPage(page, canvas, width, rotation = page.rotate) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const natural = page.getViewport({ scale: 1, rotation });
  const scale = Math.min((width * ratio) / natural.width, 6000 / Math.max(natural.width, natural.height));
  const viewport = page.getViewport({ scale, rotation });
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvas, viewport }).promise;
}

/** Appelle draw(element) quand l'élément approche de l'écran. */
export function lazy(draw) {
  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { observer.unobserve(e.target); draw(e.target); }
  }, { rootMargin: "600px" });
  return observer;
}
