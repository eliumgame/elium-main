/**
 * Elium Studio — pipeline d'import d'images (PNG, JPEG, WebP, SVG, AVIF, TIFF). 100 % local.
 *
 * - Le type réel est détecté par signature (octets magiques), jamais par l'extension ni le type déclaré.
 * - Les dimensions sont lues dans l'en-tête et la limite de mégapixels est vérifiée AVANT tout décodage.
 * - L'orientation EXIF des JPEG est appliquée aux pixels ; les métadonnées (EXIF/GPS, XMP) sont retirées.
 * - Une photo de plus de 2560 px de côté long est réduite à 2560 px ; le reste reste identique octet pour octet.
 * - L'identifiant de l'asset est le sha256 des octets STOCKÉS (calculé après compression/transcodage).
 */
import { assertAssetAllowed, getLimits, hashBytes, mimeFromName, IMAGE_MIMES } from "../model/assets";
import type { AssetRef, VisualLimits } from "../model/assets";
import { isTiff, jpegOrientation, orientationSwaps, readTiff } from "../../pdf/ops/imagefile";
import { sanitizeSvg, svgLength } from "./svg-import";
import { context2d, createCanvas, encodeCanvas, thumbSizeFor } from "./thumb";
import type { AnyCanvas } from "./thumb";

/** Côté long maximal d'une photo importée. */
export const MAX_IMPORT_SIDE = 2560;
/** Qualité d'encodage des JPEG/WebP recompressés. */
export const IMPORT_QUALITY = 0.9;

export class ImageImportError extends Error {}

/** Valeur de l'attribut `accept` d'un `<input type="file">` pour les images importables. */
export const acceptedImageTypes = [
  ...IMAGE_MIMES,
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".avif",
  ".tif",
  ".tiff",
].join(",");

// --- Lecture binaire -----------------------------------------------------------------------------

const be16 = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
const be32 = (b: Uint8Array, at: number) =>
  ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const le16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const le32 = (b: Uint8Array, at: number) =>
  (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// --- Détection du type ---------------------------------------------------------------------------

const SVG_HEAD_RE =
  /^﻿?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[\s\S]*?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i;

/** Type MIME réel d'après les octets magiques ; null si ce n'est pas un format accepté (GIF, exécutable…). */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (isTiff(bytes)) return "image/tiff";
  if (bytes.length >= 16 && ascii(bytes, 4, 4) === "ftyp") {
    const size = Math.min(be32(bytes, 0), bytes.length);
    const brands = [ascii(bytes, 8, 4)];
    for (let i = 16; i + 4 <= size; i += 4) brands.push(ascii(bytes, i, 4));
    if (brands.some((b) => b === "avif" || b === "avis")) return "image/avif";
    return null;
  }
  // SVG : texte dont la première balise est <svg> (après prologue XML, commentaires, DOCTYPE).
  let nul = false;
  const n = Math.min(bytes.length, 16384);
  for (let i = 0; i < Math.min(n, 512); i++) if (bytes[i] === 0) nul = true;
  if (!nul) {
    const head = new TextDecoder("utf-8").decode(bytes.subarray(0, n));
    if (SVG_HEAD_RE.test(head)) return "image/svg+xml";
  }
  return null;
}

// --- Dimensions (en-tête seulement) --------------------------------------------------------------

export interface ImageSize {
  width: number;
  height: number;
}

function tiffSize(t: Uint8Array): ImageSize | null {
  if (t.length < 8) return null;
  const le = t[0] === 0x49;
  const u16 = (at: number) => (le ? le16(t, at) : be16(t, at));
  const u32 = (at: number) => (le ? le32(t, at) : be32(t, at));
  const ifd = u32(4);
  if (ifd + 2 > t.length) return null;
  const n = u16(ifd);
  let w = 0;
  let h = 0;
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > t.length) break;
    const tag = u16(e);
    if (tag !== 256 && tag !== 257) continue;
    const type = u16(e + 2);
    const v = type === 3 ? u16(e + 8) : type === 4 ? u32(e + 8) : 0;
    if (tag === 256) w = v;
    else h = v;
  }
  return w > 0 && h > 0 ? { width: w, height: h } : null;
}

function svgSize(bytes: Uint8Array): ImageSize | null {
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 65536));
  const tag = /<svg\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(head)?.[0];
  if (!tag) return null;
  const attr = (n: string) => new RegExp(`(?:^|\\s)${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag.slice(4));
  const get = (n: string) => {
    const m = attr(n);
    return m ? (m[1] ?? m[2] ?? "") : null;
  };
  const vbRaw = get("viewBox");
  const vb = vbRaw
    ? vbRaw
        .trim()
        .split(/[\s,]+/)
        .map(Number)
    : [];
  const hasVb = vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0;
  let w = svgLength(get("width"));
  let h = svgLength(get("height"));
  if (w && w <= 0) w = null;
  if (h && h <= 0) h = null;
  if (hasVb) {
    const [, , vw, vh] = vb as [number, number, number, number];
    if (w && !h) h = (w * vh) / vw;
    else if (h && !w) w = (h * vw) / vh;
    else if (!w && !h) {
      w = vw;
      h = vh;
    }
  }
  if (!w || !h) return null;
  return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) };
}

/** Dimensions stockées (avant orientation EXIF) lues dans l'en-tête : PNG, JPEG, WebP, AVIF, TIFF, SVG. Null sinon. */
export function readImageSize(bytes: Uint8Array): ImageSize | null {
  const mime = sniffImageType(bytes);
  switch (mime) {
    case "image/png": {
      if (bytes.length < 24) return null;
      const width = be32(bytes, 16);
      const height = be32(bytes, 20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    case "image/jpeg": {
      for (let at = 2; at + 4 <= bytes.length;) {
        if (bytes[at] !== 0xff) {
          at++;
          continue;
        }
        const marker = bytes[at + 1]!;
        if (marker === 0xff) {
          at++;
          continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          at += 2;
          continue;
        }
        if (marker === 0xd9 || marker === 0xda) return null;
        const len = be16(bytes, at + 2);
        const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (sof) {
          if (at + 9 > bytes.length) return null;
          const height = be16(bytes, at + 5);
          const width = be16(bytes, at + 7);
          return width > 0 && height > 0 ? { width, height } : null;
        }
        at += 2 + len;
      }
      return null;
    }
    case "image/webp": {
      if (bytes.length < 25) return null;
      const kind = ascii(bytes, 12, 4);
      if (kind === "VP8X") {
        if (bytes.length < 30) return null;
        const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
        const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
        return { width, height };
      }
      if (kind === "VP8L") {
        if (bytes[20] !== 0x2f) return null;
        const b = le32(bytes, 21);
        return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
      }
      if (kind === "VP8 ") {
        if (bytes.length < 30) return null;
        if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
        const width = le16(bytes, 26) & 0x3fff;
        const height = le16(bytes, 28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      return null;
    }
    case "image/avif": {
      let best: ImageSize | null = null;
      const end = Math.min(bytes.length - 16, 1 << 20);
      for (let i = 4; i <= end; i++) {
        if (bytes[i] === 0x69 && bytes[i + 1] === 0x73 && bytes[i + 2] === 0x70 && bytes[i + 3] === 0x65) {
          const width = be32(bytes, i + 8);
          const height = be32(bytes, i + 12);
          if (width > 0 && height > 0 && (!best || width * height > best.width * best.height)) best = { width, height };
        }
      }
      return best;
    }
    case "image/tiff":
      return tiffSize(bytes);
    case "image/svg+xml":
      return svgSize(bytes);
    default:
      return null;
  }
}

/** Orientation EXIF d'un JPEG (1 à 8 ; 1 si absente ou pas un JPEG). */
export function exifOrientation(bytes: Uint8Array): number {
  return jpegOrientation(bytes);
}

// --- Retrait des métadonnées (sans toucher aux pixels) -------------------------------------------

/** JPEG sans segments EXIF/XMP (APP1) ni IPTC (APP13) ; le profil ICC est conservé. Même référence si rien à retirer. */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return bytes;
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let at = 2;
  let dropped = false;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const len = be16(bytes, at + 2);
    if (marker === 0xe1 || marker === 0xed) dropped = true;
    else parts.push(bytes.subarray(at, at + 2 + len));
    at += 2 + len;
  }
  if (!dropped) return bytes;
  parts.push(bytes.subarray(at));
  return concat(parts);
}

/** PNG sans bloc eXIf. Même référence si rien à retirer. */
export function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let dropped = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const len = be32(bytes, at);
    const whole = bytes.subarray(at, at + 12 + len);
    if (ascii(bytes, at + 4, 4) === "eXIf") dropped = true;
    else parts.push(whole);
    at += 12 + len;
  }
  return dropped ? concat(parts) : bytes;
}

/** WebP sans blocs EXIF/XMP (indicateurs du VP8X et taille RIFF mis à jour). Même référence si rien à retirer. */
export function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [bytes.subarray(0, 12)];
  let dropped = false;
  for (let at = 12; at + 8 <= bytes.length;) {
    const fourcc = ascii(bytes, at, 4);
    const size = le32(bytes, at + 4);
    const total = 8 + size + (size & 1);
    const chunk = bytes.slice(at, Math.min(bytes.length, at + total));
    if (fourcc === "EXIF" || fourcc === "XMP ") dropped = true;
    else parts.push(chunk);
    at += total;
  }
  if (!dropped) return bytes;
  const out = concat(parts);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(4, out.length - 8, true);
  if (ascii(out, 12, 4) === "VP8X") out[20] = out[20]! & ~0x0c;
  return out;
}

function stripMetadata(mime: string, bytes: Uint8Array): Uint8Array {
  if (mime === "image/jpeg") return stripJpegMetadata(bytes);
  if (mime === "image/png") return stripPngMetadata(bytes);
  if (mime === "image/webp") return stripWebpMetadata(bytes);
  return bytes;
}

// --- Transcodage (remplaçable pour les tests) ----------------------------------------------------

export interface TranscodeRequest {
  bytes: Uint8Array;
  /** Type réel des octets d'origine. */
  mime: string;
  /** Orientation EXIF à appliquer (1 à 8). */
  orientation: number;
  /** Taille de sortie voulue (déjà orientée) ; absent = taille d'origine orientée. */
  target?: ImageSize;
  /** Format de sortie voulu. */
  outMime: "image/png" | "image/jpeg" | "image/webp";
  quality: number;
  /** Si l'image a de la transparence, produire un PNG plutôt que `outMime`. */
  pngIfAlpha: boolean;
}

export interface TranscodeResult {
  bytes: Uint8Array;
  /** Format réellement produit (WebP indisponible → PNG). */
  mime: string;
  width: number;
  height: number;
}

export type TranscodeFn = (req: TranscodeRequest) => Promise<TranscodeResult>;

/** Matrice de dessin canevas (a, b, c, d, e, f) qui redresse une image `sw × sh` selon l'orientation EXIF. */
export function orientationTransform(
  o: number,
  sw: number,
  sh: number,
): [number, number, number, number, number, number] {
  switch (o) {
    case 2:
      return [-1, 0, 0, 1, sw, 0];
    case 3:
      return [-1, 0, 0, -1, sw, sh];
    case 4:
      return [1, 0, 0, -1, 0, sh];
    case 5:
      return [0, 1, 1, 0, 0, 0];
    case 6:
      return [0, 1, -1, 0, sh, 0];
    case 7:
      return [0, -1, -1, 0, sh, sw];
    case 8:
      return [0, -1, 1, 0, 0, sw];
    default:
      return [1, 0, 0, 1, 0, 0];
  }
}

function hasAlpha(canvas: AnyCanvas): boolean {
  const ctx = context2d(canvas);
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
  return false;
}

/** Transcodeur réel : décodeur du navigateur (ou utif2 pour TIFF) + canevas. */
export const defaultTranscode: TranscodeFn = async (req) => {
  let source: CanvasImageSource;
  let sw: number;
  let sh: number;
  let bitmap: ImageBitmap | null = null;
  let orientation = req.orientation;
  if (req.mime === "image/tiff") {
    const pages = await readTiff(req.bytes).catch(() => {
      throw new ImageImportError("Image TIFF illisible ou trop grande.");
    });
    const page = pages[0];
    if (!page) throw new ImageImportError("Image TIFF vide.");
    const c = createCanvas(page.width, page.height);
    context2d(c).putImageData(new ImageData(new Uint8ClampedArray(page.rgba), page.width, page.height), 0, 0);
    source = c as CanvasImageSource;
    sw = page.width;
    sh = page.height;
    orientation = 1;
  } else {
    if (typeof createImageBitmap === "undefined")
      throw new ImageImportError("Ce navigateur ne sait pas décoder les images.");
    try {
      bitmap = await createImageBitmap(new Blob([req.bytes as unknown as BlobPart], { type: req.mime }), {
        imageOrientation: "none",
      });
    } catch {
      throw new ImageImportError(
        req.mime === "image/avif"
          ? "AVIF non pris en charge par ce navigateur."
          : "Image illisible ou corrompue : impossible de la décoder.",
      );
    }
    source = bitmap;
    sw = bitmap.width;
    sh = bitmap.height;
    if (req.mime === "image/avif") orientation = 1; // irot/imir déjà appliqués par le décodeur AVIF
  }
  try {
    const swap = orientationSwaps(orientation);
    const dw = swap ? sh : sw;
    const dh = swap ? sw : sh;
    const tw = req.target?.width ?? dw;
    const th = req.target?.height ?? dh;
    const canvas = createCanvas(tw, th);
    const ctx = context2d(canvas);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const [a, b, c, d, e, f] = orientationTransform(orientation, sw, sh);
    const kx = tw / dw;
    const ky = th / dh;
    ctx.setTransform(a * kx, b * ky, c * kx, d * ky, e * kx, f * ky);
    ctx.drawImage(source, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    let out: string = req.outMime;
    const alpha = req.pngIfAlpha || req.outMime === "image/jpeg" ? hasAlpha(canvas) : false;
    if (req.pngIfAlpha && alpha) out = "image/png";
    else if (req.outMime === "image/jpeg") {
      // JPEG n'a pas de transparence : fond blanc sous l'image.
      const flat = createCanvas(tw, th);
      const fctx = context2d(flat);
      fctx.fillStyle = "#ffffff";
      fctx.fillRect(0, 0, tw, th);
      fctx.drawImage(canvas as CanvasImageSource, 0, 0);
      const enc = await encodeCanvas(flat, "image/jpeg", req.quality);
      return { ...enc, width: tw, height: th };
    }
    const enc = await encodeCanvas(canvas, out, out === "image/png" ? undefined : req.quality);
    return { ...enc, width: tw, height: th };
  } finally {
    bitmap?.close();
  }
};

// --- Import --------------------------------------------------------------------------------------

export type ImageInput = File | { name: string; type?: string; bytes: Uint8Array };

export interface ImportedImage {
  asset: AssetRef;
  /** Octets à stocker (ceux dont le sha256 est l'id de l'asset). */
  bytes: Uint8Array;
  warnings: string[];
}

async function readInput(file: ImageInput): Promise<{ name: string; type: string; bytes: Uint8Array }> {
  const raw = file as { name: string; type?: string; bytes?: unknown };
  if (ArrayBuffer.isView(raw.bytes)) {
    const v = raw.bytes as ArrayBufferView;
    return { name: raw.name, type: raw.type ?? "", bytes: new Uint8Array(v.buffer, v.byteOffset, v.byteLength) };
  }
  file = file as File;
  let buf: ArrayBuffer;
  if (typeof file.arrayBuffer === "function") buf = await file.arrayBuffer();
  else
    buf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as ArrayBuffer);
      r.onerror = () => reject(new ImageImportError("Lecture du fichier impossible."));
      r.readAsArrayBuffer(file);
    });
  return { name: file.name, type: file.type, bytes: new Uint8Array(buf) };
}

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/tiff": "tiff",
};

const MIME_LABEL: Record<string, string> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WebP",
  "image/svg+xml": "SVG",
  "image/avif": "AVIF",
  "image/tiff": "TIFF",
};

function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  return (base || "image").slice(0, 200);
}

function renameForMime(name: string, mime: string): string {
  const ext = EXT[mime];
  if (!ext || mimeFromName(name) === mime) return name;
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`;
}

/**
 * Importe une image : détecte le vrai format, vérifie les limites, réoriente/réduit/transcode si besoin
 * et renvoie l'asset (id = sha256 des octets stockés) avec les octets à stocker.
 * `decode` remplace le transcodeur du navigateur (tests).
 */
export async function importImageFile(
  file: ImageInput,
  existing: AssetRef[],
  limits: VisualLimits = getLimits(),
  decode: TranscodeFn = defaultTranscode,
): Promise<ImportedImage> {
  const input = await readInput(file);
  const src = input.bytes;
  const warnings: string[] = [];
  if (src.length === 0) throw new ImageImportError("Le fichier est vide.");
  if (src.length > limits.maxProjectBytes)
    throw new ImageImportError(
      `Ce fichier dépasse ${Math.round(limits.maxProjectBytes / 1048576)} Mio : il est trop lourd pour être importé.`,
    );

  const real = sniffImageType(src);
  if (!real) {
    const isGif = ascii(src, 0, 4) === "GIF8";
    throw new ImageImportError(
      isGif
        ? "Les GIF ne sont pas pris en charge. Formats acceptés : PNG, JPEG, WebP, SVG, AVIF, TIFF."
        : `« ${cleanName(input.name)} » n'est pas une image reconnue. Formats acceptés : PNG, JPEG, WebP, SVG, AVIF, TIFF.`,
    );
  }
  const declared =
    (input.type && IMAGE_MIMES.includes(input.type) ? input.type : undefined) ?? mimeFromName(input.name);
  if (declared && declared !== real)
    warnings.push(
      `Le fichier se présente comme ${MIME_LABEL[declared] ?? declared} mais son contenu est du ${MIME_LABEL[real]} : il a été importé comme tel.`,
    );

  let name = cleanName(input.name);
  let stored: Uint8Array;
  let mime = real;
  let width: number;
  let height: number;

  if (real === "image/svg+xml") {
    const text = new TextDecoder("utf-8").decode(src);
    let clean: string;
    try {
      clean = sanitizeSvg(text);
    } catch (e) {
      throw new ImageImportError(e instanceof Error ? e.message : "SVG invalide.");
    }
    if (
      /<script|<foreignObject|\son[a-z]+\s*=|javascript:/i.test(text) &&
      !/<script|<foreignObject|\son[a-z]+\s*=|javascript:/i.test(clean)
    )
      warnings.push("Des éléments actifs (scripts, gestionnaires d'événements) ont été retirés du SVG.");
    stored = new TextEncoder().encode(clean);
    let size = readImageSize(stored);
    if (!size) {
      size = { width: 300, height: 150 };
      warnings.push("Dimensions du SVG non précisées : 300 × 150 par défaut.");
    }
    assertAssetAllowed(
      existing,
      { id: "", size: 0, ...size },
      { ...limits, maxAssets: Infinity, maxProjectBytes: Infinity },
    );
    width = size.width;
    height = size.height;
  } else {
    const size = readImageSize(src);
    if (!size) throw new ImageImportError("Image illisible : impossible de lire ses dimensions (fichier corrompu ?).");
    // Mégapixels vérifiés sur l'en-tête, avant tout décodage en pleine résolution.
    assertAssetAllowed(
      existing,
      { id: "", size: 0, ...size },
      { ...limits, maxAssets: Infinity, maxProjectBytes: Infinity },
    );

    const orientation = real === "image/jpeg" ? exifOrientation(src) : 1;
    const swap = orientationSwaps(orientation);
    const upW = swap ? size.height : size.width;
    const upH = swap ? size.width : size.height;
    const tooBig = Math.max(upW, upH) > MAX_IMPORT_SIDE;
    const transform =
      real === "image/avif" || real === "image/tiff" || tooBig || (real === "image/jpeg" && orientation !== 1);

    if (!transform) {
      stored = stripMetadata(real, src);
      width = upW;
      height = upH;
    } else {
      const target = tooBig ? thumbSizeFor(upW, upH, MAX_IMPORT_SIDE) : undefined;
      const outMime: TranscodeRequest["outMime"] =
        real === "image/png"
          ? "image/png"
          : real === "image/tiff"
            ? tooBig
              ? "image/jpeg"
              : "image/png"
            : real === "image/jpeg"
              ? "image/jpeg"
              : "image/webp";
      const res = await decode({
        bytes: src,
        mime: real,
        orientation,
        ...(target ? { target } : {}),
        outMime,
        quality: IMPORT_QUALITY,
        pngIfAlpha: real === "image/avif" || real === "image/tiff",
      });
      if (!(res.width > 0) || !(res.height > 0) || res.bytes.length === 0)
        throw new ImageImportError("Le décodage de l'image a échoué.");
      stored = res.bytes;
      mime = res.mime;
      width = res.width;
      height = res.height;
      if (tooBig) warnings.push(`Image réduite de ${upW}×${upH} à ${width}×${height}.`);
      name = renameForMime(name, mime);
    }
  }

  const id = await hashBytes(stored);
  const asset: AssetRef = { id, name, mime, size: stored.length, width, height, kind: "image" };
  assertAssetAllowed(existing, asset, limits);
  return { asset, bytes: stored, warnings };
}

// --- Presse-papiers et glisser-déposer -----------------------------------------------------------

/** Vrai pour un fichier dont le type (ou, à défaut, l'extension) est celui d'une image importable. */
export function isImportableImageFile(f: { name: string; type?: string }): boolean {
  if (f.type) return IMAGE_MIMES.includes(f.type);
  return !!mimeFromName(f.name);
}

function imageFilesOf(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  const out: File[] = [];
  const files = Array.from(dt.files ?? []);
  if (files.length) out.push(...files);
  else
    for (const it of Array.from(dt.items ?? [])) {
      if (it.kind !== "file") continue;
      const f = it.getAsFile();
      if (f) out.push(f);
    }
  return out.filter(isImportableImageFile);
}

/** Fichiers image d'un collage (et rien d'autre). */
export function importImagesFromClipboard(e: ClipboardEvent): File[] {
  return imageFilesOf(e.clipboardData);
}

/** Fichiers image d'un glisser-déposer (et rien d'autre). */
export function importImagesFromDrop(e: DragEvent): File[] {
  return imageFilesOf(e.dataTransfer);
}
