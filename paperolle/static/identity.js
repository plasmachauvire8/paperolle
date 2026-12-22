// Sens des informations d'une identité : quelle valeur pour quelle zone, initiales et paraphe.
import { h } from "./ui.js";
import { cityOf, partOf, today } from "./vision.js";

/** Informations proposées dans « Identités » : celles d'une nouvelle identité, puis celles à ajouter au besoin. */
export const PRESETS = {
  person: {
    base: ["Civilité", "Nom complet", "Nom de naissance", "Date de naissance", "Lieu de naissance", "Nationalité", "Adresse",
      "Code postal et ville", "Téléphone", "E-mail"],
    more: ["Profession", "Situation familiale", "IBAN", "BIC", "N° de pièce d'identité"],
  },
  company: {
    base: ["Raison sociale", "Forme juridique", "Capital social", "SIRET", "RCS", "N° TVA", "Adresse", "Code postal et ville", "Téléphone",
      "E-mail", "IBAN", "Représentant", "Qualité du représentant"],
    more: ["Code APE", "BIC", "Date de naissance", "Lieu de naissance", "Nationalité"],
  },
};

// Mêmes noms que TOPICS dans ai.py. Le premier motif reconnu l'emporte : du plus précis au plus général.
const TOPICS = [
  ["email", /e-?mail|courriel/],
  ["birth_date", /date.*naissance|^nee?( \(e\)|\(e\))? le/],
  ["birth_place", /(lieu|ville|commune).*naissance/],
  ["birth_name", /nom.*(naissance|jeune fille)/],
  ["nationality", /nationalite/],
  ["title", /civilite/],
  ["occupation", /profession|metier/],
  ["marital_status", /situation (familiale|matrimoniale)|etat civil/],
  ["representative_role", /(qualite|fonction|titre)/],
  ["representative", /represent|gerant|dirigeant/],
  ["company_name", /raison sociale|denomination|(nom.*(societe|entreprise))|^(societe|entreprise)$/],
  ["legal_form", /forme (juridique|sociale)|statut juridique/],
  ["share_capital", /capital/],
  ["siret", /siret/],
  ["vat", /tva/],
  ["rcs", /\brcs\b|registre du commerce/],
  ["activity_code", /\b(ape|naf)\b/],
  ["iban", /iban/],
  ["bic", /\b(bic|swift)\b/],
  ["phone", /telephone|portable|mobile|^tel\b/],
  ["id_number", /piece d.identite|carte d.identite|passeport/],
  ["postcode_city", /code postal|^(ville|commune|localite)$/],
  ["address", /adresse|siege|domicile/],
  ["first_name", /^prenoms?$/],
  ["last_name", /^nom( de famille| d.usage)?$/],
  ["person_name", /nom/],
];

const plain = (text) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
export const topicOf = (label) => TOPICS.find(([, pattern]) => pattern.test(plain(label)))?.[0] || "";

const read = (identity, topic) => identity.fields.find((f) => f.value && topicOf(f.label) === topic)?.value || "";

/** Personne qui signe : elle-même, ou le représentant de la société. */
function signerName(identity) {
  const own = read(identity, "person_name") || [read(identity, "first_name"), read(identity, "last_name")].filter(Boolean).join(" ");
  return identity.kind === "company" ? read(identity, "representative") || own : own;
}

/** Valeur d'une zone selon l'identité ; vide si elle ne la connaît pas. */
export function valueFor(identity, zone) {
  if (zone.kind === "date") return today(zone.part);
  if (!identity) return "";
  if (zone.kind === "place") return cityOf(identity);
  if (zone.kind !== "text") return "";
  const company = identity.kind === "company";
  const topic = zone.topic === "signer_name" ? (company ? "company_name" : "person_name") : zone.topic;
  // Information désignée par le moteur, sinon celle de même sens : l'identité a pu changer depuis l'analyse.
  const chosen = identity.fields.find((f) => f.value && f.label === zone.source);
  if (chosen) return topicOf(chosen.label) === "company_name" ? chosen.value : partOf(chosen.value, zone.part);
  if (!topic || topic === "none") return "";
  if (topic === "company_name") return read(identity, topic); // un nom de société ne se découpe pas
  if (topic === "person_name") {
    const alone = !company && ["first_name", "last_name"].includes(zone.part) && read(identity, zone.part);
    return alone || partOf(signerName(identity), zone.part);
  }
  return partOf(read(identity, topic), zone.part);
}

/** Première lettre du prénom et du nom du signataire. */
export function initialsOf(identity) {
  const single = identity.kind !== "company" && [read(identity, "first_name"), read(identity, "last_name")];
  let names = single && single.every(Boolean) ? single : null;
  if (!names) {
    const name = signerName(identity).split(/[,\n(]/)[0].replace(/^\s*(m\.|mr\.?|mme\.?|mlle\.?|monsieur|madame|m)\s+/i, "").trim();
    names = [partOf(name, "first_name"), partOf(name, "last_name")];
    if (!names.every(Boolean)) {
      const words = name.split(/\s+/);
      names = words.length > 1 ? [words[0], words.at(-1)] : words;
    }
  }
  return names.map((n) => (n.match(/\p{L}/u)?.[0] || "").toUpperCase()).join("");
}

/** Paraphe dessiné à partir des initiales : lettres manuscrites penchées et liées, soulignées d'un trait de plume. */
export async function drawInitials(letters) {
  await document.fonts.load("100px ppl-hand");
  const canvas = h("canvas", { width: 1000, height: 640 });
  const c = canvas.getContext("2d", { willReadFrequently: true });
  const ink = "#17256b";
  Object.assign(c, { fillStyle: ink, strokeStyle: ink, lineCap: "round", lineJoin: "round", lineWidth: 7 });
  c.setTransform(1, -0.09, -0.24, 1, 230, 390);
  let x = 0;
  [...letters].forEach((letter, i) => {
    c.font = `${i ? 330 : 390}px ppl-hand`;
    c.fillText(letter, x, i ? 22 : 0);
    c.strokeText(letter, x, i ? 22 : 0); // trait un peu plus épais qu'un texte courant
    x += c.measureText(letter).width * 0.74; // les lettres se chevauchent
  });
  // Trait de plume : part de la dernière lettre, revient sous la première puis file à droite en s'affinant.
  const curves = [[[x + 25, 15], [x + 70, 95], [-20, 40], [-75, 88]], [[-75, 88], [-110, 125], [x * 0.6, 62], [x + 150, 40]]];
  const steps = 160;
  let last = null;
  curves.forEach((p, k) => {
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const at = (n) => (1 - t) ** 3 * p[0][n] + 3 * (1 - t) ** 2 * t * p[1][n] + 3 * (1 - t) * t ** 2 * p[2][n] + t ** 3 * p[3][n];
      const point = [at(0), at(1)];
      if (last) {
        c.lineWidth = k ? 14 - 11 * t : 5 + 9 * t;
        c.beginPath();
        c.moveTo(...last);
        c.lineTo(...point);
        c.stroke();
      }
      last = point;
    }
  });
  // Recadrage au plus près du dessin.
  const { data, width, height } = c.getImageData(0, 0, canvas.width, canvas.height);
  let [x0, y0, x1, y1] = [width, height, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let px = 0; px < width; px++) {
      if (!data[(y * width + px) * 4 + 3]) continue;
      x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  }
  const out = h("canvas", { width: x1 - x0 + 9, height: y1 - y0 + 9 });
  out.getContext("2d").drawImage(canvas, 4 - x0, 4 - y0);
  return new Promise((resolve) => { out.toBlob(resolve, "image/png"); });
}
