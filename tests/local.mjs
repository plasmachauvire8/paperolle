// Lance le traitement local hors du navigateur, pour test_local.py. Usage : node local.mjs <dossier> <tâches JSON>
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../paperolle/", import.meta.url));
globalThis.fetch = async (path) => new Response(await readFile(join(root, path))); // polices
// Node y voit un module CommonJS, qui ne se déclare pas tout seul comme dans un navigateur.
globalThis.fontkit = createRequire(import.meta.url)("../paperolle/static/vendor/pdf-lib/fontkit.umd.min.js");
const { edit, imageToPdf, merge, split } = await import(new URL("../paperolle/static/local.js", import.meta.url));

const [folder, tasks] = [process.argv[2], JSON.parse(process.argv[3])];
const open = async (name) => new File([await readFile(join(folder, name))], basename(name), { type: name.endsWith("pdf") ? "application/pdf" : "image/jpeg" });
const run = {
  edit: async ({ file, pages, images = [] }) => edit(await open(file), pages, await Promise.all(images.map(open))),
  split: async ({ file, ...params }) => split(await open(file), params),
  image: async ({ file, mode }) => imageToPdf(await open(file), mode),
  merge: async ({ files, turns = [], name, mode = "a4" }) => merge(await Promise.all(files.map(async (f, i) => (
    { file: await open(f), turn: turns[i] || 0, pdf: f.endsWith("pdf") }))), name, mode),
};
const results = [];
for (const [i, task] of tasks.entries()) {
  try {
    const file = await run[task.op](task);
    await writeFile(join(folder, `sortie-${i}`), new Uint8Array(await file.arrayBuffer()));
    results.push({ name: file.name });
  } catch (e) { results.push({ error: e.message, user: e.constructor.name === "UserError" }); }
}
console.log(JSON.stringify(results));
