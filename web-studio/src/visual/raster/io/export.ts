/**
 * Export Retouche : PNG, JPEG, WebP, TIFF, PDF. Zone (document, sélection, calque), redimensionnement, DPI, fond ou
 * transparence, qualité. Les pixels sont ré-encodés depuis la mémoire : AUCUNE métadonnée du fichier d'origine n'est
 * recopiée, sauf demande explicite (option « conserver », JPEG uniquement) — et l'utilisateur voit ce qui est retiré.
 */
import { PDFDocument } from "pdf-lib";
import { withJpegDpi, withPngDpi, writeTiff } from "../../../pdf/ops/imagefile";
import { composeRect } from "../engine/compose";
import { createPixmap, type Pixmap, type Rect } from "../engine/pixmap";
import type { RasterSession } from "../engine/session";
import { RASTER_LIMITS, assertRasterSize } from "../model/doc";
import { selectionBounds } from "../model/selection";
import { resamplePixmap } from "../tools/geometry";
import { describeMetadata, insertExif, type MetadataSummary, EMPTY_METADATA } from "./metadata";
import { encodePng } from "./png";

export type ExportFormat = "png" | "jpeg" | "webp" | "tiff" | "pdf";
export type ExportArea = "document" | "selection" | "layer";

export interface RasterExportOptions {
  format: ExportFormat;
  /** 0..1 pour JPEG et WebP. */
  quality: number;
  /** Largeur finale en pixels (la hauteur suit) ; absent = taille d'origine. */
  width?: number;
  dpi: number;
  transparent: boolean;
  /** Couleur de fond quand la transparence est retirée (JPEG, PDF opaque, « fond uni »). */
  background: string;
  area: ExportArea;
  layerId?: string;
  /** Retirer les métadonnées (défaut : oui). */
  stripMetadata: boolean;
  /** Métadonnées de la photo d'origine (pour les afficher) et son EXIF (pour l'option « conserver »). */
  sourceMeta?: MetadataSummary;
  exif?: Uint8Array;
  title?: string;
}

export const DEFAULT_EXPORT: RasterExportOptions = {
  format: "png",
  quality: 0.9,
  dpi: 72,
  transparent: true,
  background: "#ffffff",
  area: "document",
  stripMetadata: true,
};

export const EXPORT_MIME: Record<ExportFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  tiff: "image/tiff",
  pdf: "application/pdf",
};
export const EXPORT_EXT: Record<ExportFormat, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  tiff: "tif",
  pdf: "pdf",
};

export interface ExportPlan {
  /** Zone source (coordonnées document). */
  source: Rect;
  width: number;
  height: number;
}

/** Dimensions de sortie, sans rien calculer : sert à afficher la taille et à refuser avant d'allouer. */
export function planExport(
  session: RasterSession,
  o: Pick<RasterExportOptions, "area" | "layerId" | "width">,
): ExportPlan {
  let source: Rect = { x: 0, y: 0, w: session.doc.width, h: session.doc.height };
  if (o.area === "selection") {
    const b = session.selection ? selectionBounds(session.selection) : null;
    if (!b) throw new Error("Aucune sélection : faites une sélection ou exportez le document entier.");
    source = b;
  }
  const ratio = o.width && o.width > 0 ? o.width / source.w : 1;
  const width = Math.max(1, Math.round(source.w * ratio));
  const height = Math.max(1, Math.round(source.h * ratio));
  assertRasterSize(width, height);
  return { source, width, height };
}

export const parseHex = (hex: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [255, 255, 255];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Retire la transparence : compose le Pixmap sur un fond uni (en place). */
export function flattenOnColor(p: Pixmap, rgb: [number, number, number]): void {
  const d = p.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3]! / 255;
    if (a === 1) continue;
    d[i] = d[i]! * a + rgb[0] * (1 - a);
    d[i + 1] = d[i + 1]! * a + rgb[1] * (1 - a);
    d[i + 2] = d[i + 2]! * a + rgb[2] * (1 - a);
    d[i + 3] = 255;
  }
}

/** Pixels à exporter : document composé, sélection (hors-sélection transparent) ou calque seul. */
export function renderExportPixels(session: RasterSession, o: RasterExportOptions, plan: ExportPlan): Pixmap {
  let px: Pixmap;
  if (o.area === "layer") {
    const layer = session.layer(o.layerId ?? session.doc.activeLayerId);
    if (!layer) throw new Error("Calque introuvable.");
    const only = {
      doc: {
        ...session.doc,
        layers: [{ ...layer, visible: true, opacity: 1, blendMode: "normal" as const, clipped: false }],
      },
      grid: (id: string) => session.grids.get(id),
      mask: (id: string) => session.masks.get(id),
    };
    px = composeRect(only, plan.source);
  } else {
    px = composeRect(session, plan.source);
    if (o.area === "selection" && session.selection) {
      const s = session.selection;
      for (let y = 0; y < plan.source.h; y++)
        for (let x = 0; x < plan.source.w; x++) {
          const v = s.mask[(plan.source.y + y) * s.width + (plan.source.x + x)]!;
          if (v < 255)
            px.data[(y * px.width + x) * 4 + 3] = Math.round((px.data[(y * px.width + x) * 4 + 3]! * v) / 255);
        }
    }
  }
  if (plan.width !== px.width || plan.height !== px.height) px = resamplePixmap(px, plan.width, plan.height);
  return px;
}

async function canvasEncode(p: Pixmap, mime: string, quality: number): Promise<Uint8Array> {
  const data = new ImageData(p.data as unknown as Uint8ClampedArray<ArrayBuffer>, p.width, p.height);
  if (typeof OffscreenCanvas !== "undefined") {
    const c = new OffscreenCanvas(p.width, p.height);
    c.getContext("2d")!.putImageData(data, 0, 0);
    const blob = await c.convertToBlob({ type: mime, quality });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const c = document.createElement("canvas");
  c.width = p.width;
  c.height = p.height;
  c.getContext("2d")!.putImageData(data, 0, 0);
  const blob = await new Promise<Blob | null>((res) => c.toBlob(res, mime, quality));
  if (!blob) throw new Error("L'encodage de l'image a échoué (image trop grande pour ce navigateur ?).");
  return new Uint8Array(await blob.arrayBuffer());
}

export interface ExportResult {
  bytes: Uint8Array;
  mime: string;
  ext: string;
  width: number;
  height: number;
  /** Ce qui a été retiré (ou conservé) côté métadonnées, en clair. */
  removed: string[];
  kept: string[];
}

export async function exportRaster(
  session: RasterSession,
  opts: Partial<RasterExportOptions> = {},
): Promise<ExportResult> {
  const o: RasterExportOptions = { ...DEFAULT_EXPORT, ...opts };
  const plan = planExport(session, o);
  if (plan.width * plan.height > RASTER_LIMITS.maxMegapixels * 1_000_000)
    throw new Error("Image trop grande pour l'export.");
  const px = renderExportPixels(session, o, plan);
  const opaque = o.format === "jpeg" || o.format === "pdf" ? true : !o.transparent;
  if (opaque) flattenOnColor(px, parseHex(o.background));
  let bytes: Uint8Array;
  switch (o.format) {
    case "png":
      bytes = await encodePng(px, { dpi: o.dpi });
      bytes = withPngDpi(bytes, o.dpi);
      break;
    case "jpeg": {
      bytes = await canvasEncode(px, "image/jpeg", o.quality);
      bytes = withJpegDpi(bytes, o.dpi);
      break;
    }
    case "webp":
      bytes = await canvasEncode(px, "image/webp", o.quality);
      break;
    case "tiff":
      bytes = await writeTiff(
        {
          width: px.width,
          height: px.height,
          rgba: new Uint8Array(px.data.buffer, px.data.byteOffset, px.data.byteLength),
        },
        o.dpi,
      );
      break;
    case "pdf": {
      const pdf = await PDFDocument.create();
      pdf.setTitle(o.title ?? session.doc.source?.name ?? "Retouche");
      pdf.setProducer("Elium Retouche");
      pdf.setCreator("Elium Retouche");
      const jpg = await canvasEncode(px, "image/jpeg", Math.max(0.85, o.quality));
      const image = await pdf.embedJpg(jpg);
      const wPt = Math.max(1, (px.width * 72) / o.dpi);
      const hPt = Math.max(1, (px.height * 72) / o.dpi);
      pdf.addPage([wPt, hPt]).drawImage(image, { x: 0, y: 0, width: wPt, height: hPt });
      bytes = await pdf.save();
      break;
    }
  }
  const meta = o.sourceMeta ?? EMPTY_METADATA;
  const describe = describeMetadata(meta);
  let removed: string[] = [];
  let kept: string[] = [];
  if (o.stripMetadata || o.format !== "jpeg" || !o.exif) removed = describe;
  else {
    bytes = insertExif(bytes, o.exif);
    kept = describe;
  }
  return {
    bytes,
    mime: EXPORT_MIME[o.format],
    ext: EXPORT_EXT[o.format],
    width: px.width,
    height: px.height,
    removed,
    kept,
  };
}

export { createPixmap };
