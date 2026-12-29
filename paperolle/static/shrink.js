// Réduction des photos dans le navigateur, quand l'envoi dépasse la limite du serveur.
import { isPhoto } from "./pdf.js";

const SIDES = [6000, 4500, 3500, 2500, 1800, 1200, 800]; // plus grand côté, en pixels

/** Renvoie les fichiers, photos réduites juste assez pour que le total tienne dans maxMb. */
export async function fitUpload(files, maxMb, say) {
  const limit = maxMb * 1048576 - 65536; // marge pour l'enveloppe du formulaire
  const total = (list) => list.reduce((sum, file) => sum + file.size, 0);
  let result = files;
  for (const side of SIDES) {
    if (total(result) <= limit) return result;
    // Les photos déjà légères, sous leur part de la limite, ne sont pas touchées.
    const share = limit / files.length;
    const next = [];
    for (const [i, file] of files.entries()) {
      say(`Réduction ${i + 1}/${files.length}…`);
      next.push(isPhoto(file) && file.size > share ? await shrink(file, side) : file);
    }
    result = next;
  }
  if (total(result) <= limit) return result;
  throw new Error(`Envoi trop volumineux : ${maxMb} Mo maximum au total.`);
}

async function shrink(file, side) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff"; // le JPEG n'a pas de transparence
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = "high";
    context.drawImage(img, 0, 0, canvas.width, canvas.height); // orientation de la photo appliquée
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], `${file.name.replace(/\.[^.]*$/, "")}.jpg`, { type: "image/jpeg" });
  } catch {
    return file; // photo que le navigateur ne sait pas lire : envoyée telle quelle
  } finally {
    URL.revokeObjectURL(url);
  }
}
