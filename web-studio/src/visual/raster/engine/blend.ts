/**
 * Modes de fusion et composition de pixmaps (formules W3C Compositing and Blending Level 1).
 * Tout est calculé canal par canal sur 0..1, avec des pixels non prémultipliés :
 *   αr = αs + αb·(1 − αs)
 *   Cr = [ (1 − αb)·αs·Cs + αb·αs·B(Cb, Cs) + (1 − αs)·αb·Cb ] / αr
 * où αs inclut l'opacité du calque et le masque.
 * Pur (aucun DOM).
 */
import type { Pixmap, Rect } from "./pixmap";

export type BlendMode = "normal" | "multiply" | "screen" | "overlay" | "darken" | "lighten" | "soft-light";

type BlendFn = (cb: number, cs: number) => number;

function multiply(cb: number, cs: number): number {
  return cb * cs;
}
function screen(cb: number, cs: number): number {
  return cb + cs - cb * cs;
}
function hardLight(cb: number, cs: number): number {
  return cs <= 0.5 ? multiply(cb, 2 * cs) : screen(cb, 2 * cs - 1);
}
function softLight(cb: number, cs: number): number {
  if (cs <= 0.5) return cb - (1 - 2 * cs) * cb * (1 - cb);
  const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
  return cb + (2 * cs - 1) * (d - cb);
}

/** Fonction de fusion B(Cb, Cs) de chaque mode (arguments et résultat sur 0..1). */
export const BLEND_FUNCTIONS: Record<BlendMode, BlendFn> = {
  normal: (_cb, cs) => cs,
  multiply,
  screen,
  overlay: (cb, cs) => hardLight(cs, cb),
  darken: (cb, cs) => (cb < cs ? cb : cs),
  lighten: (cb, cs) => (cb > cs ? cb : cs),
  "soft-light": softLight,
};

export const BLEND_MODES: BlendMode[] = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "soft-light"];

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Compose UN pixel source sur UN pixel de fond (références des tests).
 * Entrées et sortie : [r, g, b, a] entiers 0..255, non prémultipliés ; `opacity` 0..1.
 */
export function blendPixel(
  backdrop: readonly [number, number, number, number],
  source: readonly [number, number, number, number],
  mode: BlendMode,
  opacity: number,
): [number, number, number, number] {
  const fn = BLEND_FUNCTIONS[mode];
  const as = (source[3] / 255) * clamp01(opacity);
  const ab = backdrop[3] / 255;
  const ar = as + ab * (1 - as);
  if (ar <= 0) return [0, 0, 0, 0];
  const out: [number, number, number, number] = [0, 0, 0, Math.round(ar * 255)];
  for (let c = 0; c < 3; c++) {
    const cb = backdrop[c]! / 255;
    const cs = source[c]! / 255;
    const b = fn(cb, cs);
    const cr = ((1 - ab) * as * cs + ab * as * b + (1 - as) * ab * cb) / ar;
    out[c] = Math.round(clamp01(cr) * 255);
  }
  return out;
}

export interface CompositeOptions {
  /** Position de `src` dans `dst` (arrondie à l'entier le plus proche). */
  dx: number;
  dy: number;
  /** Opacité du calque, 0..1. */
  opacity: number;
  mode: BlendMode;
  /** Masque : alpha lu dans le canal R, même taille que `src`. */
  mask?: Pixmap;
  /** Zone de `dst` (coordonnées de `dst`) à laquelle limiter l'écriture. */
  region?: Rect;
}

/**
 * Compose `src` sur `dst` EN PLACE (alpha non prémultiplié), avec opacité, masque et mode de fusion.
 * Les parties de `src` hors de `dst` (ou hors de `region`) sont ignorées.
 */
export function compositeOver(dst: Pixmap, src: Pixmap, opts: CompositeOptions): void {
  const ox = Math.round(opts.dx);
  const oy = Math.round(opts.dy);
  const opacity = clamp01(opts.opacity);
  if (opacity <= 0) return;
  const mask = opts.mask;
  if (mask && (mask.width !== src.width || mask.height !== src.height)) {
    throw new Error("Le masque doit avoir la même taille que le calque source.");
  }
  // Rectangle d'écriture dans les coordonnées de dst.
  let x0 = Math.max(0, ox);
  let y0 = Math.max(0, oy);
  let x1 = Math.min(dst.width, ox + src.width);
  let y1 = Math.min(dst.height, oy + src.height);
  if (opts.region) {
    x0 = Math.max(x0, Math.floor(opts.region.x));
    y0 = Math.max(y0, Math.floor(opts.region.y));
    x1 = Math.min(x1, Math.ceil(opts.region.x + opts.region.w));
    y1 = Math.min(y1, Math.ceil(opts.region.y + opts.region.h));
  }
  if (x1 <= x0 || y1 <= y0) return;

  const fn = BLEND_FUNCTIONS[opts.mode];
  const normal = opts.mode === "normal";
  const dd = dst.data;
  const sd = src.data;
  const md = mask?.data;
  const k255 = 1 / 255;

  for (let y = y0; y < y1; y++) {
    const sy = y - oy;
    let di = (y * dst.width + x0) * 4;
    let si = (sy * src.width + (x0 - ox)) * 4;
    for (let x = x0; x < x1; x++, di += 4, si += 4) {
      const sa8 = sd[si + 3]!;
      if (sa8 === 0) continue;
      let as = sa8 * k255 * opacity;
      if (md) as *= md[si]! * k255;
      if (as <= 0) continue;
      const da8 = dd[di + 3]!;
      // Fond transparent : le résultat est la source (aucune fusion possible).
      if (da8 === 0) {
        dd[di] = sd[si]!;
        dd[di + 1] = sd[si + 1]!;
        dd[di + 2] = sd[si + 2]!;
        dd[di + 3] = as * 255;
        continue;
      }
      const ab = da8 * k255;
      const ar = as + ab * (1 - as);
      const inv = 1 / ar;
      const wS = (1 - ab) * as; // poids de la source seule
      const wB = (1 - as) * ab; // poids du fond seul
      const wM = ab * as; // poids du résultat de fusion
      for (let c = 0; c < 3; c++) {
        const cb = dd[di + c]! * k255;
        const cs = sd[si + c]! * k255;
        const b = normal ? cs : fn(cb, cs);
        const cr = (wS * cs + wM * b + wB * cb) * inv;
        dd[di + c] = (cr < 0 ? 0 : cr > 1 ? 1 : cr) * 255;
      }
      dd[di + 3] = ar * 255;
    }
  }
}
