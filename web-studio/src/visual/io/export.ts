/**
 * Elium Studio — API d'export haut niveau : raster (PNG/JPEG/WebP) et SVG. Le PDF est dans pdf.ts.
 *
 * Tout est local : aucune requête réseau. Les tailles sont vérifiées AVANT d'allouer un canevas.
 */
import type { VisualDoc } from "../model/doc";
import { MAX_EXPORT_MP, MAX_EXPORT_SIDE, megapixels, rasterSize } from "../model/units";
import { renderPage, pageRenderGeometry, type Ctx2D, type ImageSource, type LayerCanvas } from "./render-canvas";
import { pageToSvg } from "./svg";
import {
  FALLBACK_FAMILY,
  baseRunStyle,
  collectTextFonts,
  fontShorthand,
  measureWith,
  sanitizeFontFamily,
  type MeasureFn,
} from "./text-layout";

/** Erreur d'export dont le message est destiné à l'utilisateur (français). */
export class ExportError extends Error {}

/** Canevas manipulable par l'export (`OffscreenCanvas` ou `HTMLCanvasElement`). */
export interface ExportCanvas extends LayerCanvas {
  convertToBlob?: (opts?: { type?: string; quality?: number }) => Promise<Blob>;
  toBlob?: (cb: (b: Blob | null) => void, type?: string, quality?: number) => void;
}

export interface ExportEnv {
  /** Image décodée d'un asset (sha256), ou undefined s'il manque. */
  getAssetImage(hash: string): Promise<ImageBitmap | HTMLImageElement | undefined>;
  /** Octets d'un asset (pour l'embarquer dans un SVG). */
  getAssetBytes(hash: string): Promise<Uint8Array | undefined>;
  /** Fabrique de canevas : par défaut OffscreenCanvas, sinon un <canvas> du document. */
  createCanvas?(w: number, h: number): ExportCanvas;
}

export type RasterFormat = "png" | "jpeg" | "webp";

export interface RasterOptions {
  format: RasterFormat;
  scale: 1 | 2 | 3;
  transparent: boolean;
  /** Qualité 0…1 (JPEG/WebP). Défaut 0,92. */
  quality?: number;
  /** Fond utilisé quand l'export n'est pas transparent (et toujours pour le JPEG). */
  background?: string;
  withBleed?: boolean;
}

export const RASTER_MIME: Record<RasterFormat, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

/** Fabrique de canevas par défaut. */
export function defaultCreateCanvas(w: number, h: number): ExportCanvas {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h) as unknown as ExportCanvas;
  if (typeof document === "undefined")
    throw new ExportError("Aucun canevas disponible dans cet environnement : export impossible.");
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c as unknown as ExportCanvas;
}

/** Refuse une taille d'export vide ou excessive, AVANT toute allocation. */
export function assertExportSize(size: { w: number; h: number }): void {
  if (!(size.w >= 1) || !(size.h >= 1) || !Number.isFinite(size.w + size.h))
    throw new ExportError("La taille d'export est invalide (zéro pixel).");
  const mp = megapixels(size);
  if (size.w > MAX_EXPORT_SIDE || size.h > MAX_EXPORT_SIDE)
    throw new ExportError(
      `Export trop grand : ${size.w} × ${size.h} px dépasse ${MAX_EXPORT_SIDE} px sur un côté. Choisissez une échelle ou une résolution plus faible.`,
    );
  if (mp > MAX_EXPORT_MP)
    throw new ExportError(
      `Export trop grand : ${mp.toFixed(1)} Mpx dépasse la limite de ${MAX_EXPORT_MP} Mpx. Choisissez une échelle ou une résolution plus faible.`,
    );
}

/** Taille en pixels d'un export raster de la page (sans rien allouer). */
export function planRaster(doc: VisualDoc, scale: number, withBleed: boolean): { w: number; h: number } {
  return rasterSize(doc.artboard, scale, withBleed);
}

function checkPage(doc: VisualDoc, pageIndex: number): void {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.pages.length)
    throw new ExportError(`La page ${pageIndex + 1} n'existe pas dans ce visuel.`);
}

/** Polices (shorthand, échantillon) utilisées par une page, pour les précharger. */
export function pageFonts(doc: VisualDoc, pageIndex: number): { font: string; sample: string }[] {
  const out = new Map<string, string>();
  const page = doc.pages[pageIndex];
  if (!page) return [];
  for (const n of page.layers) {
    if (!n.visible) continue;
    if (n.type === "text") for (const f of collectTextFonts(n.html, n.style)) out.set(f.font, f.sample);
    else if (n.type === "table") {
      const fam = sanitizeFontFamily(n.fontFamily);
      out.set(fontShorthand({ fontFamily: fam, fontSize: n.fontSize }), "Aa");
      out.set(fontShorthand({ fontFamily: fam, fontSize: n.fontSize, bold: true }), "Aa");
    } else if (n.type === "chart") {
      const base = baseRunStyle({ fontFamily: FALLBACK_FAMILY, fontSize: 10, color: "#000" });
      out.set(fontShorthand(base), "Aa");
      out.set(fontShorthand({ ...base, bold: true }), "Aa");
    }
  }
  return [...out].map(([font, sample]) => ({ font, sample }));
}

/** Attend que les polices de la page soient chargées (sans effet hors navigateur). Jamais bloquant en cas d'échec. */
export async function loadPageFonts(doc: VisualDoc, pageIndex: number): Promise<void> {
  const fonts = typeof document !== "undefined" ? (document as Document & { fonts?: FontFaceSet }).fonts : undefined;
  if (!fonts || typeof fonts.load !== "function") return;
  await Promise.all(
    pageFonts(doc, pageIndex).map((f) =>
      fonts.load(f.font, f.sample).catch(() => {
        /* police absente : le navigateur utilisera la suivante de la pile */
      }),
    ),
  );
  try {
    await fonts.ready;
  } catch {
    /* ignoré */
  }
}

/** Fonction de mesure basée sur un canevas fourni par l'environnement (repli : mesure par défaut). */
export function envMeasure(env: ExportEnv): MeasureFn | undefined {
  try {
    const ctx = env.createCanvas?.(1, 1).getContext("2d");
    return ctx ? measureWith(ctx as Ctx2D) : undefined;
  } catch {
    return undefined;
  }
}

/** Convertit un canevas en Blob (OffscreenCanvas.convertToBlob ou HTMLCanvasElement.toBlob). */
export async function canvasToBlob(canvas: ExportCanvas, type: string, quality?: number): Promise<Blob> {
  let blob: Blob | null = null;
  if (typeof canvas.convertToBlob === "function")
    blob = await canvas.convertToBlob({ type, ...(quality !== undefined ? { quality } : {}) });
  else if (typeof canvas.toBlob === "function")
    blob = await new Promise<Blob | null>((res) => canvas.toBlob!((b) => res(b), type, quality));
  if (!blob)
    throw new ExportError("Le navigateur n'a pas pu produire l'image (canevas trop grand ou mémoire insuffisante).");
  return blob;
}

/** Rend une page sur un nouveau canevas de taille `size` (px) avec l'échelle donnée. */
export async function renderPageToCanvas(
  doc: VisualDoc,
  pageIndex: number,
  size: { w: number; h: number },
  o: { transparent: boolean; background?: string; withBleed: boolean },
  env: ExportEnv,
): Promise<{ canvas: ExportCanvas; warnings: string[] }> {
  assertExportSize(size);
  await loadPageFonts(doc, pageIndex);
  const create = env.createCanvas ?? defaultCreateCanvas;
  const canvas = create(size.w, size.h);
  canvas.width = size.w;
  canvas.height = size.h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new ExportError("Impossible d'obtenir un contexte de dessin 2d : export impossible.");
  const geo = pageRenderGeometry(doc, o.withBleed);
  const measure = envMeasure(env);
  const res = await renderPage(ctx, doc, pageIndex, {
    scale: size.w / geo.w,
    bleed: o.withBleed,
    transparent: o.transparent,
    ...(o.background ? { background: o.background } : {}),
    getAssetImage: (h) => env.getAssetImage(h) as Promise<ImageSource | undefined>,
    createCanvas: create,
    ...(measure ? { measure } : {}),
  });
  return { canvas, warnings: res.warnings };
}

/**
 * Export raster d'une page. JPEG : jamais transparent (aplati sur `background`, sinon le fond de la page).
 * Lève `ExportError` (message français) si la taille dépasse `MAX_EXPORT_SIDE` / `MAX_EXPORT_MP`.
 */
export async function exportRaster(
  doc: VisualDoc,
  pageIndex: number,
  opts: RasterOptions,
  env: ExportEnv,
): Promise<Blob> {
  checkPage(doc, pageIndex);
  const withBleed = !!opts.withBleed;
  const size = planRaster(doc, opts.scale, withBleed);
  assertExportSize(size); // avant toute allocation
  const transparent = opts.transparent && opts.format !== "jpeg";
  const { canvas } = await renderPageToCanvas(
    doc,
    pageIndex,
    size,
    { transparent, ...(opts.background ? { background: opts.background } : {}), withBleed },
    env,
  );
  const quality = opts.format === "png" ? undefined : Math.min(1, Math.max(0.05, opts.quality ?? 0.92));
  return canvasToBlob(canvas, RASTER_MIME[opts.format], quality);
}

export interface SvgExportOptions {
  withBleed?: boolean;
  transparent?: boolean;
  background?: string;
}

/** Export SVG d'une page ; les avertissements listent polices non embarquées et dégradations. */
export async function exportSvg(
  doc: VisualDoc,
  pageIndex: number,
  opts: SvgExportOptions,
  env: ExportEnv,
): Promise<{ blob: Blob; warnings: string[] }> {
  checkPage(doc, pageIndex);
  await loadPageFonts(doc, pageIndex);
  const bytes = new Map<string, Uint8Array>();
  for (const n of doc.pages[pageIndex]!.layers) {
    if (n.type === "image" && n.visible && n.assetId && !bytes.has(n.assetId)) {
      const b = await env.getAssetBytes(n.assetId);
      if (b) bytes.set(n.assetId, b);
    }
  }
  const measure = envMeasure(env);
  const { svg, warnings } = pageToSvg(doc, pageIndex, {
    ...opts,
    getAssetBytes: (h) => bytes.get(h),
    ...(measure ? { measure } : {}),
  });
  return { blob: new Blob([svg], { type: "image/svg+xml;charset=utf-8" }), warnings };
}
