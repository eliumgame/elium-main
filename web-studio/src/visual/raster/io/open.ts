/**
 * Ouverture d'une image : PNG, JPEG, WebP, AVIF (selon le navigateur), TIFF (utif2, déjà dans l'application).
 * - Orientation EXIF appliquée aux PIXELS à l'ouverture ; le fichier d'origine n'est jamais réécrit.
 * - Plafonds vérifiés AVANT d'allouer (40 Mpx) : une image trop grande est refusée avec un message clair.
 * - Les métadonnées sont résumées (jamais conservées dans le document) pour informer l'utilisateur à l'export.
 */
import { imageDpi, isTiff, jpegOrientation, orientationSwaps, readTiff } from "../../../pdf/ops/imagefile";
import { createPixmap, type Pixmap } from "../engine/pixmap";
import { RASTER_LIMITS, assertRasterSize, RasterLimitError } from "../model/doc";
import { RasterSession } from "../engine/session";
import { exifSegmentUpright, inspectMetadata, type MetadataSummary } from "./metadata";
import { decodePng, isPng, pngInfo } from "./png";

export interface OpenedImage {
  pixmap: Pixmap;
  dpi?: number;
  mime: string;
  meta: MetadataSummary;
  /** Segment EXIF (orientation redressée) conservé en mémoire pour l'option « conserver les métadonnées » à l'export. */
  exif?: Uint8Array;
  /** Pages d'un TIFF multipage (la première est ouverte). */
  pages: number;
}

export class ImageOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageOpenError";
  }
}

/** Applique l'orientation EXIF (1..8) à des pixels : renvoie un Pixmap droit. Pur. */
export function orientPixmap(p: Pixmap, o: number): Pixmap {
  if (o <= 1 || o > 8) return p;
  const swap = orientationSwaps(o);
  const out = createPixmap(swap ? p.height : p.width, swap ? p.width : p.height);
  const W = p.width;
  const H = p.height;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let nx = x;
      let ny = y;
      switch (o) {
        case 2:
          nx = W - 1 - x;
          break;
        case 3:
          nx = W - 1 - x;
          ny = H - 1 - y;
          break;
        case 4:
          ny = H - 1 - y;
          break;
        case 5:
          nx = y;
          ny = x;
          break;
        case 6:
          nx = H - 1 - y;
          ny = x;
          break;
        case 7:
          nx = H - 1 - y;
          ny = W - 1 - x;
          break;
        case 8:
          nx = y;
          ny = W - 1 - x;
          break;
      }
      const s = (y * W + x) * 4;
      const d = (ny * out.width + nx) * 4;
      out.data[d] = p.data[s]!;
      out.data[d + 1] = p.data[s + 1]!;
      out.data[d + 2] = p.data[s + 2]!;
      out.data[d + 3] = p.data[s + 3]!;
    }
  return out;
}

export function sniffMime(b: Uint8Array): string {
  if (isPng(b)) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (isTiff(b)) return "image/tiff";
  if (
    b.length > 12 &&
    String.fromCharCode(...b.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...b.subarray(8, 12)) === "WEBP"
  )
    return "image/webp";
  if (b.length > 12 && String.fromCharCode(...b.subarray(4, 12)) === "ftypavif") return "image/avif";
  if (b.length > 12 && /^ftyp(heic|heix|mif1|msf1)/.test(String.fromCharCode(...b.subarray(4, 12))))
    return "image/heic";
  return "application/octet-stream";
}

async function decodeWithBrowser(bytes: Uint8Array, mime: string, upright: boolean): Promise<Pixmap> {
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  let bmp: ImageBitmap;
  try {
    // « none » : on applique nous-mêmes l'orientation EXIF (résultat identique sur tous les navigateurs).
    bmp = await createImageBitmap(blob, {
      imageOrientation: upright ? "none" : "from-image",
      premultiplyAlpha: "none",
      colorSpaceConversion: "none",
    });
  } catch {
    throw new ImageOpenError(
      mime === "image/heic"
        ? "Le format HEIC n'est pas pris en charge par ce navigateur. Convertissez l'image en JPEG ou PNG."
        : "Cette image ne peut pas être décodée (format non pris en charge ou fichier corrompu).",
    );
  }
  try {
    assertRasterSize(bmp.width, bmp.height); // avant toute allocation de pixels
    const canvas: OffscreenCanvas | HTMLCanvasElement =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(bmp.width, bmp.height)
        : Object.assign(document.createElement("canvas"), { width: bmp.width, height: bmp.height });
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) as
      OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!ctx) throw new ImageOpenError("Le navigateur ne fournit pas de canvas 2D.");
    ctx.drawImage(bmp, 0, 0);
    const id = ctx.getImageData(0, 0, bmp.width, bmp.height);
    return { width: id.width, height: id.height, data: id.data };
  } finally {
    bmp.close();
  }
}

/** Décode des octets d'image en pixels (orientation EXIF appliquée). */
export async function openImageBytes(bytes: Uint8Array): Promise<OpenedImage> {
  const mime = sniffMime(bytes);
  const dpi = imageDpi(bytes);
  const meta =
    mime === "image/jpeg" ? inspectMetadata(bytes) : { hasExif: false, hasGps: false, hasXmp: false, orientation: 1 };
  const exif = mime === "image/jpeg" ? exifSegmentUpright(bytes) : undefined;
  const base = { mime, ...(dpi ? { dpi: Math.round(dpi.x) } : {}), meta, ...(exif ? { exif } : {}) };
  if (mime === "image/tiff") {
    let pages;
    try {
      pages = await readTiff(bytes);
    } catch (e) {
      throw new ImageOpenError(e instanceof Error ? e.message : "TIFF illisible.");
    }
    const first = pages[0];
    if (!first) throw new ImageOpenError("Ce TIFF ne contient aucune page lisible.");
    assertRasterSize(first.width, first.height);
    return {
      ...base,
      pixmap: { width: first.width, height: first.height, data: new Uint8ClampedArray(first.rgba) },
      pages: pages.length,
      ...(first.dpi ? { dpi: Math.round(first.dpi.x) } : {}),
    };
  }
  if (mime === "image/png") {
    const info = pngInfo(bytes);
    assertRasterSize(info.width, info.height);
    try {
      return { ...base, pixmap: await decodePng(bytes), pages: 1 };
    } catch {
      /* PNG exotique (entrelacé…) : repli sur le décodeur du navigateur */
    }
  }
  if (mime === "application/octet-stream") throw new ImageOpenError("Format d'image non reconnu.");
  const orientation = mime === "image/jpeg" ? jpegOrientation(bytes) : 1;
  const raw = await decodeWithBrowser(bytes, mime, orientation > 1);
  return { ...base, pixmap: orientPixmap(raw, orientation), pages: 1 };
}

/** Ouvre un fichier image dans une nouvelle session Retouche. */
export async function openImageFile(file: {
  name: string;
  bytes: Uint8Array;
}): Promise<{ session: RasterSession; opened: OpenedImage }> {
  const opened = await openImageBytes(file.bytes);
  const session = RasterSession.fromPixmap(opened.pixmap, {
    ...(opened.dpi ? { dpi: opened.dpi } : {}),
    name: "Arrière-plan",
    source: { name: file.name, mime: opened.mime },
  });
  return { session, opened };
}

export { RASTER_LIMITS, RasterLimitError };
