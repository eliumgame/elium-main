/**
 * Elium Studio — unités et formats.
 *
 * Convention : TOUTE la géométrie des nœuds est stockée en pixels CSS (96 par pouce), quelle que soit
 * l'unité de l'artboard. `artboard.width/height` sont exprimés dans `artboard.unit` (px ou mm) ; les
 * conversions passent par ces fonctions. `dpi` ne sert qu'à l'export : il donne la taille en pixels
 * d'un document défini en millimètres (85 mm à 300 dpi = 1004 px).
 */

export type Unit = "px" | "mm";

export const CSS_DPI = 96;
export const MM_PER_INCH = 25.4;
export const PT_PER_INCH = 72;

export const mmToPx = (mm: number) => (mm * CSS_DPI) / MM_PER_INCH;
export const pxToMm = (px: number) => (px * MM_PER_INCH) / CSS_DPI;
export const pxToPt = (px: number) => (px * PT_PER_INCH) / CSS_DPI;
export const ptToPx = (pt: number) => (pt * CSS_DPI) / PT_PER_INCH;

/** Valeur d'une unité vers des pixels CSS. */
export const toPx = (value: number, unit: Unit) => (unit === "mm" ? mmToPx(value) : value);
/** Pixels CSS vers une unité. */
export const fromPx = (px: number, unit: Unit) => (unit === "mm" ? pxToMm(px) : px);

export interface ArtboardLike {
  width: number;
  height: number;
  unit: Unit;
  dpi: number;
  bleed?: number;
}

/** Taille de la page en pixels CSS. */
export function artboardPx(a: ArtboardLike): { w: number; h: number } {
  return { w: toPx(a.width, a.unit), h: toPx(a.height, a.unit) };
}

/** Fond perdu en pixels CSS (dans l'unité de l'artboard). */
export const bleedPx = (a: ArtboardLike) => toPx(a.bleed ?? 0, a.unit);

/**
 * Dimensions d'un export raster. Document en px : largeur × échelle. Document en mm : taille physique
 * × dpi du document × échelle (un badge 85×55 mm à 300 dpi sort à 1004×650 px).
 */
export function rasterSize(a: ArtboardLike, scale = 1, withBleed = false): { w: number; h: number } {
  const b = withBleed ? (a.bleed ?? 0) * 2 : 0;
  if (a.unit === "px") return { w: Math.round((a.width + b) * scale), h: Math.round((a.height + b) * scale) };
  const k = (a.dpi / MM_PER_INCH) * scale;
  return { w: Math.round((a.width + b) * k), h: Math.round((a.height + b) * k) };
}

/** Taille de page PDF en points (1/72 de pouce), fonds perdus inclus si demandé. */
export function pdfPageSizePt(a: ArtboardLike, withBleed = false): { w: number; h: number } {
  const b = withBleed ? (a.bleed ?? 0) * 2 : 0;
  const wpx = toPx(a.width + b, a.unit);
  const hpx = toPx(a.height + b, a.unit);
  return { w: pxToPt(wpx), h: pxToPt(hpx) };
}

export interface ArtboardPreset {
  id: string;
  /** Clé i18n (`visual.preset.<id>`). */
  width: number;
  height: number;
  unit: Unit;
  dpi: number;
  bleed?: number;
}

export const ARTBOARD_PRESETS: ArtboardPreset[] = [
  { id: "a4-portrait", width: 210, height: 297, unit: "mm", dpi: 300, bleed: 3 },
  { id: "a4-landscape", width: 297, height: 210, unit: "mm", dpi: 300, bleed: 3 },
  { id: "a3-portrait", width: 297, height: 420, unit: "mm", dpi: 300, bleed: 3 },
  { id: "a5-portrait", width: 148, height: 210, unit: "mm", dpi: 300, bleed: 3 },
  { id: "square-1080", width: 1080, height: 1080, unit: "px", dpi: 72 },
  { id: "story-1080", width: 1080, height: 1920, unit: "px", dpi: 72 },
  { id: "linkedin", width: 1200, height: 628, unit: "px", dpi: 72 },
  { id: "badge", width: 85, height: 55, unit: "mm", dpi: 300, bleed: 2 },
  { id: "business-card", width: 85, height: 55, unit: "mm", dpi: 300, bleed: 3 },
];

export const presetById = (id: string): ArtboardPreset | undefined => ARTBOARD_PRESETS.find((p) => p.id === id);

/** Bornes d'une dimension d'artboard (évite un canevas absurde ou une saturation mémoire). */
export const ARTBOARD_LIMITS = {
  px: { min: 16, max: 8000 },
  mm: { min: 5, max: 2000 },
  dpi: { min: 72, max: 600 },
} as const;

export function clampArtboardSize(value: number, unit: Unit): number {
  const { min, max } = ARTBOARD_LIMITS[unit];
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

/** Pixels d'un export, pour avertir AVANT d'allouer un canevas trop grand. */
export function megapixels(size: { w: number; h: number }): number {
  return (size.w * size.h) / 1_000_000;
}

/** Plafond de canevas navigateur raisonnable (côté et surface) pour un export raster. */
export const MAX_EXPORT_SIDE = 16384;
export const MAX_EXPORT_MP = 120;
