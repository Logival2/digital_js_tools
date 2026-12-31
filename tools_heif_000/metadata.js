// Métadonnées : lues dans le HEIC, réécrites telles quelles dans le JPEG.
// EXIF (date, appareil, objectif, GPS, notes Apple), XMP et profil couleur ICC (Display P3 sur iPhone).
// Seuls changent l'orientation et les dimensions EXIF : les pixels du JPEG sont déjà redressés.

const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));
const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// ── Lecture du HEIC (boîtes ISO BMFF) ──
function* boxes(bytes, start, end) {
  const view = viewOf(bytes);
  for (let pos = start; pos + 8 <= end;) {
    let size = view.getUint32(pos);
    let head = 8;
    if (size === 1) { size = Number(view.getBigUint64(pos + 8)); head = 16; }
    else if (size === 0) size = end - pos;
    if (size < head || pos + size > end) return;
    yield { type: ascii(bytes, pos + 4, pos + 8), start: pos + head, end: pos + size };
    pos += size;
  }
}
const childBoxes = (bytes, box, skip = 0) => [...boxes(bytes, box.start + skip, box.end)];

// Lecteur séquentiel d'entiers de taille variable (0, 1, 2, 4 ou 8 octets)
function reader(bytes, pos) {
  return {
    uint(size) {
      let value = 0;
      for (let i = 0; i < size; i++) value = value * 256 + bytes[pos++];
      return value;
    },
    skip(size) { pos += size; },
    cstring() {
      const from = pos;
      while (bytes[pos]) pos++;
      return ascii(bytes, from, pos++);
    },
    get pos() { return pos; },
  };
}

// → { exif (bloc TIFF), xmp, icc } : chacun Uint8Array ou null
export function readHeicMetadata(bytes) {
  const none = { exif: null, xmp: null, icc: null };
  const meta = [...boxes(bytes, 0, bytes.length)].find((b) => b.type === "meta");
  if (!meta) return none;
  const inMeta = childBoxes(bytes, meta, 4);
  const box = (type) => inMeta.find((b) => b.type === type);
  const version = (b) => bytes[b.start];

  // pitm : l'image principale
  const pitm = box("pitm");
  const primary = pitm ? reader(bytes, pitm.start + 4).uint(version(pitm) ? 4 : 2) : null;

  // iinf : les blocs EXIF et XMP
  const found = [];
  const iinf = box("iinf");
  if (iinf) {
    for (const infe of childBoxes(bytes, iinf, version(iinf) ? 8 : 6)) {
      if (infe.type !== "infe" || version(infe) < 2) continue;
      const r = reader(bytes, infe.start + 4);
      const id = r.uint(version(infe) === 2 ? 2 : 4);
      r.skip(2); // protection
      const type = ascii(bytes, r.pos, r.pos + 4);
      r.skip(4);
      r.cstring(); // nom
      if (type === "Exif") found.push({ id, kind: "exif" });
      else if (type === "mime" && r.cstring() === "application/rdf+xml") found.push({ id, kind: "xmp" });
    }
  }

  // iref « cdsc » : quelle image chaque bloc décrit
  const describes = new Map();
  const iref = box("iref");
  if (iref) {
    const idSize = version(iref) ? 4 : 2;
    for (const ref of childBoxes(bytes, iref, 4)) {
      if (ref.type !== "cdsc") continue;
      const r = reader(bytes, ref.start);
      const from = r.uint(idSize);
      const targets = Array.from({ length: r.uint(2) }, () => r.uint(idSize));
      describes.set(from, [...(describes.get(from) ?? []), ...targets]);
    }
  }

  // iloc : où sont les octets de chaque bloc
  const locations = new Map();
  const iloc = box("iloc");
  if (iloc) {
    const v = version(iloc);
    const r = reader(bytes, iloc.start + 4);
    const sizes = r.uint(2);
    const [offsetSize, lengthSize, baseSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
    const indexSize = v ? sizes & 15 : 0;
    const count = r.uint(v < 2 ? 2 : 4);
    for (let i = 0; i < count; i++) {
      const id = r.uint(v < 2 ? 2 : 4);
      const method = v ? r.uint(2) & 15 : 0; // 0 : dans le fichier, 1 : dans la boîte idat
      r.skip(2);
      const base = r.uint(baseSize);
      const extents = Array.from({ length: r.uint(2) }, () => {
        r.skip(indexSize);
        return { offset: base + r.uint(offsetSize), length: r.uint(lengthSize) };
      });
      locations.set(id, { method, extents });
    }
  }
  const idat = box("idat");
  function itemData(kind) {
    const candidates = found.filter((it) => it.kind === kind);
    // celui de l'image principale ; à défaut, un bloc qui n'est rattaché à aucune autre image
    const item = candidates.find((it) => describes.get(it.id)?.includes(primary))
      ?? candidates.find((it) => !describes.has(it.id));
    const place = item && locations.get(item.id);
    if (!place || place.method > 1 || (place.method === 1 && !idat)) return null;
    const origin = place.method === 1 ? idat.start : 0;
    const parts = place.extents.map(({ offset, length }) =>
      bytes.subarray(origin + offset, length ? origin + offset + length : bytes.length));
    return concat(parts);
  }

  // Le bloc EXIF commence par la distance jusqu'à l'en-tête TIFF
  let exif = itemData("exif");
  if (exif) {
    exif = exif.length > 12 ? exif.slice(4 + viewOf(exif).getUint32(0)) : null;
    if (exif && !["II", "MM"].includes(ascii(exif, 0, 2))) exif = null;
  }

  // iprp : le profil ICC rattaché à l'image principale
  let icc = null;
  const iprp = box("iprp");
  if (iprp) {
    const inIprp = childBoxes(bytes, iprp);
    const ipco = inIprp.find((b) => b.type === "ipco");
    const props = ipco ? childBoxes(bytes, ipco) : [];
    for (const ipma of inIprp.filter((b) => b.type === "ipma")) {
      const wide = bytes[ipma.start + 3] & 1;
      const r = reader(bytes, ipma.start + 4);
      const count = r.uint(4);
      for (let i = 0; i < count; i++) {
        const id = r.uint(version(ipma) ? 4 : 2);
        const links = r.uint(1);
        for (let k = 0; k < links; k++) {
          const prop = props[(wide ? r.uint(2) & 0x7fff : r.uint(1) & 0x7f) - 1];
          if (id !== primary || prop?.type !== "colr") continue;
          if (["prof", "rICC"].includes(ascii(bytes, prop.start, prop.start + 4))) icc = bytes.slice(prop.start + 4, prop.end);
        }
      }
    }
  }
  return { exif, xmp: itemData("xmp"), icc };
}

// ── Retouches ──
// Copie du bloc EXIF : orientation = 1, dimensions = celles du JPEG. Les valeurs sont
// changées sur place, rien ne bouge : les notes Apple gardent leurs adresses.
function uprightExif(source, width, height) {
  const exif = source.slice();
  const view = viewOf(exif);
  const le = exif[0] === 0x49;
  const eachEntry = (ifd, visit) => {
    if (!ifd || ifd + 2 > exif.length) return;
    const count = view.getUint16(ifd, le);
    for (let i = 0, p = ifd + 2; i < count && p + 12 <= exif.length; i++, p += 12) visit(view.getUint16(p, le), p);
  };
  const setNumber = (p, value) => {
    if (view.getUint16(p + 2, le) === 3) view.setUint16(p + 8, value, le);
    else view.setUint32(p + 8, value, le);
  };
  let exifIfd = 0;
  eachEntry(view.getUint32(4, le), (tag, p) => {
    if (tag === 0x0112) setNumber(p, 1);
    if (tag === 0x8769) exifIfd = view.getUint32(p + 8, le);
  });
  eachEntry(exifIfd, (tag, p) => {
    if (tag === 0xa002) setNumber(p, width);
    if (tag === 0xa003) setNumber(p, height);
  });
  return exif;
}

function uprightXmp(source) {
  const text = new TextDecoder().decode(source)
    .replace(/(tiff:Orientation\s*=\s*["'])\d/g, (_, before) => `${before}1`)
    .replace(/(<tiff:Orientation>\s*)\d/g, (_, before) => `${before}1`);
  return new TextEncoder().encode(text);
}

// ── Écriture dans le JPEG ──
function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const MAX_SEGMENT = 65533; // limite d'un segment JPEG
const bytesOf = (text) => new TextEncoder().encode(text);
function segment(marker, ...parts) {
  const data = concat(parts);
  const size = data.length + 2;
  return concat([new Uint8Array([0xff, marker, size >> 8, size & 255]), data]);
}

// JPEG sorti du canvas + métadonnées → { blob, kept: ["EXIF", …], lost: […] }
// Les pixels compressés ne sont pas touchés.
export async function writeJpegMetadata(blob, { exif, xmp, icc }, width, height) {
  const jpeg = new Uint8Array(await blob.arrayBuffer());
  const added = [];
  const kept = [];
  const lost = [];
  const addApp1 = (label, header, data) => {
    if (header.length + data.length > MAX_SEGMENT) { lost.push(label); return; }
    added.push(segment(0xe1, header, data));
    kept.push(label);
  };
  if (exif) addApp1("EXIF", bytesOf("Exif\0\0"), uprightExif(exif, width, height));
  if (xmp) addApp1("XMP", bytesOf("http://ns.adobe.com/xap/1.0/\0"), uprightXmp(xmp));
  if (icc) {
    const chunk = MAX_SEGMENT - 14;
    const total = Math.ceil(icc.length / chunk);
    for (let i = 0; i < total; i++) {
      added.push(segment(0xe2, bytesOf("ICC_PROFILE\0"), new Uint8Array([i + 1, total]), icc.subarray(i * chunk, (i + 1) * chunk)));
    }
    kept.push("ICC");
  }
  if (!added.length) return { blob, kept, lost };

  // En-tête du canvas : on saute JFIF (remplacé par l'EXIF) et son profil (remplacé par l'original)
  const rest = [];
  let pos = 2;
  while (jpeg[pos] === 0xff && jpeg[pos + 1] >= 0xe0 && jpeg[pos + 1] <= 0xef) {
    const end = pos + 2 + ((jpeg[pos + 2] << 8) | jpeg[pos + 3]);
    const drop = (jpeg[pos + 1] === 0xe0 && exif) || (jpeg[pos + 1] === 0xe2 && icc);
    if (!drop) rest.push(jpeg.subarray(pos, end));
    pos = end;
  }
  return { blob: new Blob([jpeg.subarray(0, 2), ...added, ...rest, jpeg.subarray(pos)], { type: "image/jpeg" }), kept, lost };
}
