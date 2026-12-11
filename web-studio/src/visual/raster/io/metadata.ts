/**
 * Métadonnées d'une photo : ce qu'elle révèle (EXIF, position GPS, appareil, date, XMP) et comment les retirer ou les
 * conserver à l'export. Par défaut un export ne contient AUCUNE métadonnée : les pixels sont ré-encodés depuis la
 * mémoire, jamais recopiés depuis le fichier d'origine. Pur (octets uniquement).
 */
const be16 = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;

export interface MetadataSummary {
  hasExif: boolean;
  hasGps: boolean;
  hasXmp: boolean;
  make?: string;
  model?: string;
  date?: string;
  orientation: number;
}

/** Libellés lisibles de ce qui sera retiré à l'export (affichés à l'utilisateur). */
export function describeMetadata(m: MetadataSummary): string[] {
  const out: string[] = [];
  if (m.hasExif) out.push("Données EXIF");
  if (m.hasGps) out.push("Position GPS");
  const cam = [m.make, m.model].filter(Boolean).join(" ").trim();
  if (cam) out.push(`Appareil : ${cam}`);
  if (m.date) out.push(`Date de prise de vue : ${m.date}`);
  if (m.hasXmp) out.push("Métadonnées XMP");
  return out;
}

export const EMPTY_METADATA: MetadataSummary = { hasExif: false, hasGps: false, hasXmp: false, orientation: 1 };

interface ExifLocation {
  /** Segment APP1 complet (marqueur + longueur + « Exif\0\0 » + TIFF). */
  segment: Uint8Array;
  /** Début du bloc TIFF dans `segment`. */
  tiff: number;
}

function findExif(bytes: Uint8Array): ExifLocation | null {
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return null;
  for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff;) {
    const marker = bytes[at + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const len = be16(bytes, at + 2);
    if (marker === 0xe1 && String.fromCharCode(...bytes.subarray(at + 4, at + 8)) === "Exif")
      return { segment: bytes.subarray(at, at + 2 + len), tiff: 10 };
    at += 2 + len;
  }
  return null;
}

function hasXmp(bytes: Uint8Array): boolean {
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return false;
  for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff;) {
    const marker = bytes[at + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const len = be16(bytes, at + 2);
    if (
      marker === 0xe1 &&
      String.fromCharCode(...bytes.subarray(at + 4, at + 4 + 28)).startsWith("http://ns.adobe.com/xap")
    )
      return true;
    at += 2 + len;
  }
  return false;
}

/** Lit l'IFD0 d'un bloc TIFF/EXIF : appareil, date, orientation, présence du GPS. */
export function inspectMetadata(bytes: Uint8Array): MetadataSummary {
  const loc = findExif(bytes);
  const xmp = hasXmp(bytes);
  if (!loc) return { ...EMPTY_METADATA, hasXmp: xmp };
  const t = loc.segment.subarray(loc.tiff);
  const out: MetadataSummary = { hasExif: true, hasGps: false, hasXmp: xmp, orientation: 1 };
  if (t.length < 8) return out;
  const le = t[0] === 0x49;
  const u16 = (i: number) => (le ? t[i]! | (t[i + 1]! << 8) : be16(t, i));
  const u32 = (i: number) =>
    le
      ? (t[i]! | (t[i + 1]! << 8) | (t[i + 2]! << 16) | (t[i + 3]! << 24)) >>> 0
      : ((t[i]! << 24) | (t[i + 1]! << 16) | (t[i + 2]! << 8) | t[i + 3]!) >>> 0;
  const text = (e: number) => {
    const n = u32(e + 4);
    const off = n <= 4 ? e + 8 : u32(e + 8);
    if (off + n > t.length) return undefined;
    return (
      String.fromCharCode(...t.subarray(off, off + n))
        .replace(/\0.*$/s, "")
        .trim() || undefined
    );
  };
  const walk = (ifd: number, depth: number) => {
    if (ifd + 2 > t.length || depth > 2) return;
    const n = Math.min(u16(ifd), 200);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (e + 12 > t.length) break;
      const tag = u16(e);
      if (tag === 0x010f) out.make = text(e);
      else if (tag === 0x0110) out.model = text(e);
      else if (tag === 0x0132 && !out.date) out.date = text(e);
      else if (tag === 0x9003) out.date = text(e) ?? out.date;
      else if (tag === 0x0112) out.orientation = Math.min(8, Math.max(1, u16(e + 8)));
      else if (tag === 0x8825) out.hasGps = true;
      else if (tag === 0x8769) walk(u32(e + 8), depth + 1);
    }
  };
  walk(u32(4), 0);
  return out;
}

/** Segment EXIF d'origine, orientation remise à « normale » (les pixels sont déjà redressés), pour l'option « conserver ». */
export function exifSegmentUpright(bytes: Uint8Array): Uint8Array | undefined {
  const loc = findExif(bytes);
  if (!loc) return undefined;
  const seg = new Uint8Array(loc.segment);
  const t = seg.subarray(loc.tiff);
  if (t.length >= 8) {
    const le = t[0] === 0x49;
    const u16 = (i: number) => (le ? t[i]! | (t[i + 1]! << 8) : be16(t, i));
    const ifd = le
      ? (t[4]! | (t[5]! << 8) | (t[6]! << 16) | (t[7]! << 24)) >>> 0
      : ((t[4]! << 24) | (t[5]! << 16) | (t[6]! << 8) | t[7]!) >>> 0;
    if (ifd + 2 <= t.length) {
      const n = Math.min(u16(ifd), 200);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > t.length) break;
        if (u16(e) === 0x0112) {
          if (le) {
            t[e + 8] = 1;
            t[e + 9] = 0;
          } else {
            t[e + 8] = 0;
            t[e + 9] = 1;
          }
        }
      }
    }
  }
  return seg;
}

/** Insère un segment APP1 EXIF juste après le SOI d'un JPEG. */
export function insertExif(jpeg: Uint8Array, segment: Uint8Array): Uint8Array {
  if (!(jpeg[0] === 0xff && jpeg[1] === 0xd8)) return jpeg;
  const out = new Uint8Array(jpeg.length + segment.length);
  out.set(jpeg.subarray(0, 2), 0);
  out.set(segment, 2);
  out.set(jpeg.subarray(2), 2 + segment.length);
  return out;
}

/** Vrai si le JPEG contient encore un segment EXIF ou XMP (vérification d'un export « sans métadonnées »). */
export function jpegHasMetadata(bytes: Uint8Array): boolean {
  return findExif(bytes) !== null || hasXmp(bytes);
}
