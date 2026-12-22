// Aides communes : création d'éléments, messages, appels au serveur.

/** h("button.primary", {onclick}, "Texte", autreElement) — le texte n'est jamais interprété en HTML. */
export function h(tag, props = {}, ...children) {
  if (typeof props !== "object" || props === null || props instanceof Node || Array.isArray(props)) {
    children.unshift(props);
    props = {};
  }
  const [name, ...classes] = tag.split(".");
  const node = document.createElement(name || "div");
  if (classes.length) node.className = classes.join(" ");
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === "style") Object.assign(node.style, value);
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

export function toast(message, isError = false) {
  const node = h("div.toast" + (isError ? ".error" : ""), message);
  document.getElementById("toasts").append(node);
  setTimeout(() => node.remove(), isError ? 7000 : 3000);
}

export function size(bytes) {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1048576) return `${Math.round(bytes / 1024)} Ko`;
  return `${(bytes / 1048576).toFixed(1).replace(".", ",")} Mo`;
}

/** Montant en dollars, avec assez de décimales pour une analyse à moins d'un centime. */
export function dollars(value) {
  if (value > 0 && value < 0.0001) return "moins de 0,0001 $";
  return `${value.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: value < 1 ? 4 : 2 })} $`;
}

export const session = { onExpired: () => {} };

async function failure(response) {
  let data = {};
  try { data = await response.json(); } catch { /* réponse non JSON */ }
  if (response.status === 401) session.onExpired();
  return Object.assign(new Error(data.error || `Erreur ${response.status}`), { data });
}

export async function api(method, path, body, headers = {}) {
  const raw = body instanceof FormData || body instanceof Blob; // envoyé tel quel
  const response = await fetch(`/api/${path}`, {
    method,
    headers: { "X-Requested-With": "paperolle", ...(body && !raw ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body && !raw ? JSON.stringify(body) : body,
  });
  if (!response.ok) throw await failure(response);
  return response.json();
}

/** Envoie des fichiers à un outil. Renvoie {file, info}. onProgress reçoit 0 à 1 pendant l'envoi. */
export function runTool(op, files, params, onProgress = () => {}) {
  const form = new FormData();
  form.append("params", JSON.stringify(params));
  for (const file of files) form.append("files", file, file.name || "image.png");
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/tools/${op}`);
    xhr.setRequestHeader("X-Requested-With", "paperolle");
    xhr.responseType = "blob";
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onerror = () => reject(new Error("Connexion au serveur interrompue."));
    xhr.onload = async () => {
      if (xhr.status !== 200) {
        return reject(await failure(new Response(xhr.response, { status: xhr.status })));
      }
      const info = JSON.parse(decodeURIComponent(xhr.getResponseHeader("X-Result")));
      resolve({ file: new File([xhr.response], info.filename, { type: info.media }), info });
    };
    xhr.send(form);
  });
}

export function download(file) {
  const url = URL.createObjectURL(file);
  h("a", { href: url, download: file.name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Bouton qui se bloque pendant une action et affiche l'erreur éventuelle. */
export function actionButton(label, action, cls = "primary") {
  const button = h(`button.${cls}`, { type: "button" }, label);
  button.onclick = async () => {
    button.disabled = true;
    try {
      await action((text) => { button.textContent = text; });
    } catch (e) {
      toast(e.message, true);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  };
  return button;
}

export function field(label, input) {
  return h("label.field", h("span", label), input);
}

export function choice(name, options, value, onchange) {
  return h("div.choice", { role: "radiogroup" }, Object.entries(options).map(([key, text]) =>
    h("label", h("input", { type: "radio", name, value: key, checked: key === value, onchange: () => onchange(key) }), h("span", text))));
}

/** Ajoute des éléments, en ignorant les valeurs vides et en dépliant les listes. */
export function fill(node, ...children) {
  node.append(...h("div", {}, ...children).childNodes);
}
