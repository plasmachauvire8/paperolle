// Archive ZIP sans compression : les PDF le sont déjà.
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function record(signature, fields, size) {
  const view = new DataView(new ArrayBuffer(size));
  view.setUint32(0, signature, true);
  for (const [at, bytes, value] of fields) if (bytes === 4) view.setUint32(at, value, true); else view.setUint16(at, value, true);
  return new Uint8Array(view.buffer);
}

/** files : fichiers à ranger. Deux noms identiques reçoivent un numéro. */
export async function zip(files, name) {
  const parts = [];
  const index = [];
  const used = new Set();
  let offset = 0;
  for (const file of files) {
    let title = file.name;
    for (let n = 2; used.has(title); n++) title = file.name.replace(/(\.[^.]*)?$/, ` (${n})$1`);
    used.add(title);
    const label = new TextEncoder().encode(title);
    const data = new Uint8Array(await file.arrayBuffer());
    // Drapeau 0x800 : nom en UTF-8. Date fixe (1er janvier 1980), sans intérêt ici.
    const common = (at) => [[at, 2, 20], [at + 2, 2, 0x800], [at + 8, 2, 33], [at + 10, 4, crc32(data)], [at + 14, 4, data.length], [at + 18, 4, data.length], [at + 22, 2, label.length]];
    parts.push(record(0x04034b50, common(4), 30), label, data);
    index.push(record(0x02014b50, [[4, 2, 20], ...common(6), [42, 4, offset]], 46), label);
    offset += 30 + label.length + data.length;
  }
  const size = index.reduce((sum, part) => sum + part.length, 0);
  const end = record(0x06054b50, [[8, 2, files.length], [10, 2, files.length], [12, 4, size], [16, 4, offset]], 22);
  return new File([...parts, ...index, end], name, { type: "application/zip" });
}
