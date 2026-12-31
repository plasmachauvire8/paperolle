// Coffre : identités, signatures et fichiers conservés sont chiffrés ici, avant l'envoi.
// Mot de passe → PBKDF2 → deux secrets : une preuve, seule envoyée au serveur, et un verrou qui protège la clé du coffre.
import { api, h } from "./ui.js";

const ITERATIONS = 1_000_000;
const MINIMUM = 600_000; // un serveur ne peut pas demander un calcul trop faible
const text = new TextEncoder();

export const supported = Boolean(globalThis.crypto?.subtle && globalThis.indexedDB);

const encode = (bytes) => {
  let raw = "";
  for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};
const decode = (block) => Uint8Array.from(atob(block.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

// --- Clés ---
async function split(secret, purpose) {
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits", "deriveKey"]);
  const params = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode(`paperolle v1 ${purpose} ${info}`) });
  return {
    proof: encode(new Uint8Array(await crypto.subtle.deriveBits(params("preuve"), base, 256))),
    lock: await crypto.subtle.deriveKey(params("verrou"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
  };
}

async function fromPassword(password, { salt, iterations }) {
  if (!(iterations >= MINIMUM)) throw new Error("Réglage de sécurité refusé : le serveur demande un calcul trop faible.");
  const base = await crypto.subtle.importKey("raw", text.encode(password.normalize("NFC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: decode(salt), iterations }, base, 256);
  return split(new Uint8Array(bits), "mot de passe");
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // sans I, L, O, U
/** Clé de récupération : 160 bits au hasard, en huit groupes de quatre. */
function newRecovery() {
  const letters = [...crypto.getRandomValues(new Uint8Array(32))].map((n) => ALPHABET[n % 32]).join("");
  return letters.match(/.{4}/g).join("-");
}
const cleanRecovery = (typed) => typed.toUpperCase().replace(/[^0-9A-Z]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1");
const fromRecovery = (typed) => split(text.encode(cleanRecovery(typed)), "récupération");

// --- Chiffrement (AES-256-GCM, nonce au hasard en tête ; « kind » empêche de prendre un contenu pour un autre) ---
async function encrypt(key, kind, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: text.encode(`paperolle v1 ${kind}`) }, key, bytes);
  const out = new Uint8Array(12 + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), 12);
  return out;
}
async function decrypt(key, kind, bytes) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: text.encode(`paperolle v1 ${kind}`) }, key, bytes.subarray(12)));
  } catch { throw new Error("Contenu du coffre illisible ou modifié."); }
}

// --- Clé ouverte : gardée dans ce navigateur jusqu'à la déconnexion, sous une forme qu'il refuse d'exporter ---
let current = null; // {user, key}

function database(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("paperolle", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("keys", mode);
      const request = action(transaction.objectStore("keys"));
      transaction.oncomplete = () => { db.close(); resolve(request.result); };
      transaction.onerror = transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
}

async function hold(user, raw) {
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  current = { user, key };
  // Navigation privée stricte : la clé vit alors le temps de la page.
  await database("readwrite", (store) => store.put(key, user)).catch(() => {});
}

/** Clé déjà ouverte dans ce navigateur pour ce compte ? */
export async function ready(user) {
  if (current?.user === user) return true;
  current = null;
  if (!supported) return false;
  const key = await database("readonly", (store) => store.get(user)).catch(() => null);
  if (key) current = { user, key };
  return Boolean(key);
}

export async function close() {
  current = null;
  if (supported) await database("readwrite", (store) => store.clear()).catch(() => {});
}

const vaultKey = () => {
  if (!current) throw new Error("Coffre fermé : rechargez la page.");
  return current.key;
};

// --- Mot de passe ---
const COMMON = ["", "password", "motdepasse", "monmotdepasse", "azerty", "azertyuiop", "qwerty", "qwertyuiop", "admin",
  "administrateur", "administrator", "iloveyou", "jetaime", "bonjour", "welcome", "bienvenue", "letmein", "changeme", "paperolle"];

/** Même règle que check_strength (store.py), que le serveur ne peut plus appliquer. */
export function checkPassword(username, password) {
  if (password.length < 12) throw new Error("Mot de passe : 12 caractères minimum.");
  const plain = password.toLowerCase();
  const name = username.toLowerCase();
  const letters = plain.replace(/[^\p{L}]/gu, "");
  const variety = new Set(plain).size;
  const common = COMMON.includes(letters)
    && (letters || variety < 8 || "0123456789".repeat(26).includes(plain) || "9876543210".repeat(26).includes(plain));
  if (common || variety < 5 || (name.length > 3 && plain.replaceAll(name, "").length < 6)) {
    throw new Error("Mot de passe trop facile à deviner : choisissez par exemple plusieurs mots sans rapport.");
  }
}

async function lockWith(password, raw) {
  const params = { salt: encode(crypto.getRandomValues(new Uint8Array(16))), iterations: ITERATIONS };
  const { proof, lock } = await fromPassword(password, params);
  return { proof, ...params, key: encode(await encrypt(lock, "clé", raw)) };
}
async function lockRecovery(recovery, raw) {
  const { proof, lock } = await fromRecovery(recovery);
  return { recovery_proof: proof, recovery_key: encode(await encrypt(lock, "clé", raw)) };
}

/** Ce qu'il faut envoyer comme mot de passe : lui-même, ou sa preuve si le compte a un coffre. */
export async function credential(user, password) {
  return user.vault ? (await fromPassword(password, await api("GET", "vault"))).proof : password;
}

/** Connexion. Le mot de passe d'un compte avec coffre ne quitte pas cette page. */
export async function login(username, password, code) {
  const params = await api("POST", "login/params", { username });
  const extra = code ? { code } : {};
  if (!params.vault) return api("POST", "login", { username, password, ...extra });
  if (!supported) throw new Error("Ce navigateur ne sait pas ouvrir le coffre (HTTPS nécessaire).");
  const { proof, lock } = await fromPassword(password, params);
  await api("POST", "login", { username, password: proof, ...extra });
  const { user } = await api("GET", "state");
  await hold(user.id, await decrypt(lock, "clé", decode((await api("GET", "vault")).key)));
}

/** Rouvre le coffre d'une session déjà connectée. */
export async function unlock(user, password) {
  const saved = await api("GET", "vault");
  const { lock } = await fromPassword(password, saved);
  const raw = await decrypt(lock, "clé", decode(saved.key)).catch(() => { throw new Error("Mot de passe incorrect."); });
  await hold(user.id, raw);
}

/** Prépare un coffre. Rien n'est envoyé avant activate(), une fois la clé de récupération notée. */
export function prepare(user, password) {
  checkPassword(user.username, password);
  const recovery = newRecovery();
  return {
    recovery,
    matches: (typed) => cleanRecovery(typed) === cleanRecovery(recovery),
    async activate() {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      await api("POST", "vault", { current: password, ...await lockWith(password, raw), ...await lockRecovery(recovery, raw) });
      await hold(user.id, raw);
    },
  };
}

async function openRaw(password) {
  const saved = await api("GET", "vault");
  const { proof, lock } = await fromPassword(password, saved);
  const raw = await decrypt(lock, "clé", decode(saved.key)).catch(() => { throw new Error("Mot de passe actuel incorrect."); });
  return { proof, raw };
}

export async function changePassword(user, old, fresh) {
  checkPassword(user.username, fresh);
  if (old === fresh) throw new Error("Choisissez un mot de passe différent.");
  const { proof, raw } = await openRaw(old);
  await api("POST", "vault/password", { current: proof, ...await lockWith(fresh, raw) });
}

/** Nouvelle clé de récupération ; l'ancienne ne vaut plus rien après confirm(). */
export async function renewRecovery(password) {
  const { proof, raw } = await openRaw(password);
  const recovery = newRecovery();
  return {
    recovery,
    matches: (typed) => cleanRecovery(typed) === cleanRecovery(recovery),
    async activate() { await api("POST", "vault/recovery", { current: proof, ...await lockRecovery(recovery, raw) }); },
  };
}

/** Mot de passe perdu : la clé de récupération rouvre le coffre et en choisit un nouveau. */
export async function recover(username, recovery, password, code) {
  checkPassword(username, password);
  const { proof, lock } = await fromRecovery(recovery);
  const { recovery_key: sealed } = await api("POST", "recover/start", { username, recovery_proof: proof })
    .catch((e) => { throw e.message.startsWith("Identifiant") ? new Error("Compte ou clé de récupération incorrects.") : e; });
  const raw = await decrypt(lock, "clé", decode(sealed));
  const { proof: fresh, ...locked } = await lockWith(password, raw);
  await api("POST", "recover/finish", { username, recovery_proof: proof, proof: fresh, ...locked, ...(code ? { code } : {}) });
  const { user } = await api("GET", "state");
  await hold(user.id, raw);
}

// --- Identités et images : mêmes objets qu'avec un compte sans coffre ---
const sealJson = async (kind, value) => encode(await encrypt(vaultKey(), kind, text.encode(JSON.stringify(value))));
const openJson = async (kind, block) => JSON.parse(new TextDecoder().decode(await decrypt(vaultKey(), kind, decode(block))));

export async function listIdentities() {
  return Promise.all((await api("GET", "identities")).map(async ({ id, vault, images, ...plain }) => ({
    id, sealed: Boolean(vault), ...(vault ? await openJson("identité", vault) : plain),
    images: await Promise.all(images.map(async (image) => (image.vault
      ? { id: image.id, sealed: true, name: await openJson("nom d'image", image.vault) } : image))),
  })));
}

export async function saveIdentity(user, { name, kind, fields }, id) {
  const path = `identities${id ? `/${id}` : ""}`;
  const method = id ? "PUT" : "POST";
  if (!user.vault) return api(method, path, { name, kind, fields });
  return api(method, `vault/${path}`, { vault: await sealJson("identité", { name, kind, fields }) });
}

const sealImage = async (name, blob) => ({
  name: await sealJson("nom d'image", name), data: encode(await encrypt(vaultKey(), "image", new Uint8Array(await blob.arrayBuffer()))),
});

export async function addImage(identityId, name, blob) {
  return api("POST", `vault/identities/${identityId}/images`, await sealImage(name, blob));
}

export async function imageBlob(image) {
  const response = await fetch(`/api/images/${image.id}`);
  if (!response.ok) throw new Error("Image introuvable.");
  if (!image.sealed) return response.blob();
  return new Blob([await decrypt(vaultKey(), "image", new Uint8Array(await response.arrayBuffer()))], { type: "image/png" });
}

/** <img> d'une image de l'identité, déchiffrée au besoin. */
export function picture(image, alt = "") {
  if (!image.sealed) return h("img", { src: `/api/images/${image.id}`, alt });
  const node = h("img", { alt });
  imageBlob(image).then((blob) => {
    const url = URL.createObjectURL(blob);
    node.onload = node.onerror = () => URL.revokeObjectURL(url);
    node.src = url;
  }).catch(() => { node.alt = "Image illisible"; });
  return node;
}

// --- Fichiers conservés ---
export async function listFiles() {
  const answer = await api("GET", "files");
  answer.files = await Promise.all(answer.files.map(async ({ vault, ...entry }) => (vault
    ? { ...entry, sealed: true, ...await openJson("nom de fichier", vault) } : entry)));
  return answer;
}

export async function keepFile(user, file, replaces) {
  if (!user.vault) return api("POST", "files", file, { "X-Name": encodeURIComponent(file.name) });
  const content = new Blob([await encrypt(vaultKey(), "fichier", new Uint8Array(await file.arrayBuffer()))]);
  const name = file.name.replace(/[\u0000-\u001f\u007f/\\]/g, "").trim().slice(0, 200) || "document";
  return api("POST", `files${replaces ? `?replaces=${replaces}` : ""}`, content,
    { "X-Vault": await sealJson("nom de fichier", { name, type: file.type.slice(0, 100) }) });
}

export async function fetchFile(entry) {
  const response = await fetch(`/api/files/${entry.id}`);
  if (!response.ok) throw new Error("Fichier introuvable.");
  const content = entry.sealed ? await decrypt(vaultKey(), "fichier", new Uint8Array(await response.arrayBuffer())) : await response.blob();
  return new File([content], entry.name, { type: entry.type });
}

/** Chiffre ce qui datait d'avant le coffre. Reprise possible à tout moment : chaque élément est remplacé d'un bloc. */
export async function convert(user, say = () => {}) {
  for (const identity of await listIdentities()) {
    say(`Chiffrement de « ${identity.name} »…`);
    for (const image of identity.images) {
      if (!image.sealed) await api("PUT", `vault/images/${image.id}`, await sealImage(image.name, await imageBlob(image)));
    }
    if (!identity.sealed) await saveIdentity(user, identity, identity.id);
  }
  for (const entry of (await listFiles()).files) {
    if (entry.sealed) continue;
    say(`Chiffrement de « ${entry.name} »…`);
    await keepFile(user, await fetchFile(entry), entry.id);
  }
  await api("POST", "vault/complete");
}
