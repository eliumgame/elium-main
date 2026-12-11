/**
 * Codec PNG pur (fflate) : écrit/lit du RGBA 8 bits, sans DOM — donc testable sous Node, exécutable dans un Worker, et
 * sans passer par un canvas (qui altère les pixels transparents en prémultipliant). Sert à stocker les calques et les
 * masques comme assets chiffrés du `.elium`. La compression passe par la version ASYNCHRONE de fflate (hors fil principal).
 */
import { unzlib, zlib } from "fflate";
import { createPixmap, type Pixmap } from "../engine/pixmap";

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(...parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const b of parts) for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
function chunk(type: string, data: Uint8Array): Uint8Array {
  const t = ascii(type);
  const out = new Uint8Array(12 + data.length);
  out.set(u32(data.length), 0);
  out.set(t, 4);
  out.set(data, 8);
  out.set(u32(crc32(t, data)), 8 + data.length);
  return out;
}

const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

/** Fournit la ligne `y` (width × 4 octets RGBA). */
export type RowSource = (y: number) => Uint8ClampedArray | Uint8Array;

export interface PngEncodeOptions {
  dpi?: number;
  /** Niveau de compression zlib 0..9 (défaut 3 : bon compromis vitesse/taille). */
  level?: number;
  signal?: { aborted: boolean };
}

/** Encode des lignes RGBA en PNG. Filtre « Sub » par ligne ; rend la main à l'interface tous les ~4 Mo. */
export async function encodePngRows(
  width: number,
  height: number,
  row: RowSource,
  opts: PngEncodeOptions = {},
): Promise<Uint8Array> {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  let sinceYield = 0;
  for (let y = 0; y < height; y++) {
    const src = row(y);
    const o = y * (stride + 1);
    raw[o] = 1; // filtre Sub
    for (let i = 0; i < stride; i++) raw[o + 1 + i] = (src[i]! - (i >= 4 ? src[i - 4]! : 0)) & 255;
    sinceYield += stride;
    if (sinceYield > 4_000_000) {
      sinceYield = 0;
      if (opts.signal?.aborted) throw new Error("Encodage annulé.");
      await yieldToUi();
    }
  }
  const idat = await new Promise<Uint8Array>((res, rej) =>
    zlib(raw, { level: (opts.level ?? 3) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 }, (err, data) =>
      err ? rej(err) : res(data),
    ),
  );
  const ihdr = new Uint8Array(13);
  ihdr.set(u32(width), 0);
  ihdr.set(u32(height), 4);
  ihdr[8] = 8; // profondeur
  ihdr[9] = 6; // RGBA
  const parts: Uint8Array[] = [Uint8Array.from(SIG), chunk("IHDR", ihdr)];
  if (opts.dpi) {
    const ppm = Math.round(opts.dpi / 0.0254);
    const phys = new Uint8Array(9);
    phys.set(u32(ppm), 0);
    phys.set(u32(ppm), 4);
    phys[8] = 1;
    parts.push(chunk("pHYs", phys));
  }
  parts.push(chunk("IDAT", idat), chunk("IEND", new Uint8Array(0)));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function encodePng(p: Pixmap, opts: PngEncodeOptions = {}): Promise<Uint8Array> {
  return encodePngRows(p.width, p.height, (y) => p.data.subarray(y * p.width * 4, (y + 1) * p.width * 4), opts);
}

export class PngError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PngError";
  }
}

export const isPng = (b: Uint8Array) => SIG.every((v, i) => b[i] === v);

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

export interface PngInfo {
  width: number;
  height: number;
}

/** Dimensions lues dans IHDR sans rien décompresser (contrôle des plafonds AVANT d'allouer). */
export function pngInfo(b: Uint8Array): PngInfo {
  if (!isPng(b) || b.length < 33) throw new PngError("Fichier PNG illisible.");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

/** Décode un PNG non entrelacé (8 ou 16 bits ; gris, RVB, palette, avec ou sans alpha) en Pixmap RGBA. */
export async function decodePng(b: Uint8Array, maxPixels = 120_000_000): Promise<Pixmap> {
  if (!isPng(b)) throw new PngError("Ce n'est pas un fichier PNG.");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let width = 0;
  let height = 0;
  let depth = 0;
  let ctype = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  for (let at = 8; at + 12 <= b.length;) {
    const len = dv.getUint32(at);
    const type = String.fromCharCode(b[at + 4]!, b[at + 5]!, b[at + 6]!, b[at + 7]!);
    const data = b.subarray(at + 8, at + 8 + len);
    if (at + 12 + len > b.length) throw new PngError("PNG tronqué.");
    if (crc32(b.subarray(at + 4, at + 8), data) !== dv.getUint32(at + 8 + len))
      throw new PngError("PNG corrompu (somme de contrôle invalide).");
    if (type === "IHDR") {
      width = dv.getUint32(at + 8);
      height = dv.getUint32(at + 12);
      depth = data[8]!;
      ctype = data[9]!;
      interlace = data[12]!;
    } else if (type === "PLTE") plte = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  if (!width || !height) throw new PngError("PNG sans en-tête.");
  if (width * height > maxPixels) throw new PngError("PNG trop grand.");
  if (interlace) throw new PngError("PNG entrelacé non pris en charge.");
  if (depth !== 8 && depth !== 16) throw new PngError("Profondeur PNG non prise en charge.");
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[ctype];
  if (!channels) throw new PngError("Type de PNG non pris en charge.");
  const bpp = (channels * depth) / 8;
  const stride = width * bpp;
  const joined = new Uint8Array(idat.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of idat) {
    joined.set(p, o);
    o += p.length;
  }
  const raw = await new Promise<Uint8Array>((res, rej) =>
    unzlib(joined, (err, d) => (err ? rej(new PngError("Données PNG corrompues.")) : res(d))),
  );
  if (raw.length < (stride + 1) * height) throw new PngError("PNG tronqué.");
  // Défiltrage en place.
  const prior = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const out = createPixmap(width, height);
  const sample = (x: number, c: number) => (depth === 8 ? cur[x * channels + c]! : cur[(x * channels + c) * 2]!);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp]! : 0;
      const up = prior[i]!;
      const c = i >= bpp ? prior[i - bpp]! : 0;
      const v = line[i]!;
      cur[i] =
        f === 0
          ? v
          : f === 1
            ? (v + a) & 255
            : f === 2
              ? (v + up) & 255
              : f === 3
                ? (v + ((a + up) >> 1)) & 255
                : f === 4
                  ? (v + paeth(a, up, c)) & 255
                  : v;
      if (f > 4) throw new PngError("Filtre PNG inconnu.");
    }
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      if (ctype === 6) {
        out.data[p] = sample(x, 0);
        out.data[p + 1] = sample(x, 1);
        out.data[p + 2] = sample(x, 2);
        out.data[p + 3] = sample(x, 3);
      } else if (ctype === 2) {
        out.data[p] = sample(x, 0);
        out.data[p + 1] = sample(x, 1);
        out.data[p + 2] = sample(x, 2);
        out.data[p + 3] = 255;
      } else if (ctype === 0) {
        out.data[p] = out.data[p + 1] = out.data[p + 2] = sample(x, 0);
        out.data[p + 3] = 255;
      } else if (ctype === 4) {
        out.data[p] = out.data[p + 1] = out.data[p + 2] = sample(x, 0);
        out.data[p + 3] = sample(x, 1);
      } else {
        const idx = cur[x]!;
        if (!plte || idx * 3 + 2 >= plte.length) throw new PngError("Palette PNG invalide.");
        out.data[p] = plte[idx * 3]!;
        out.data[p + 1] = plte[idx * 3 + 1]!;
        out.data[p + 2] = plte[idx * 3 + 2]!;
        out.data[p + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      }
    }
    prior.set(cur);
    if (y % 512 === 511) await yieldToUi();
  }
  return out;
}
