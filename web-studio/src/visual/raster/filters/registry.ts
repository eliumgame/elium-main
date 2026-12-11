/**
 * Registre des opérations de pixels nommées : partagé par le Worker (calcul lourd hors du fil principal) et le repli
 * sur le fil principal (tests, navigateurs sans Worker). Chaque opération est une fonction pure `(pixmap, params, job)`.
 */
import type { Job, Pixmap } from "../engine/pixmap";
import { applyAdjustment } from "./adjust";
import { directionalBlur, gaussianBlur } from "./blur";
import { binarize, cleanBackground, despeckle } from "./document";
import { addNoise, denoise } from "./noise";
import { sharpen, unsharpMask } from "./sharpen";
import { pixelate, vignette } from "./stylize";

export type PixelOp = (src: Pixmap, params: Record<string, unknown>, job?: Job) => Pixmap;

const n = (p: Record<string, unknown>, k: string, d: number) =>
  typeof p[k] === "number" && Number.isFinite(p[k]) ? (p[k] as number) : d;

export const PIXEL_OPS: Record<string, PixelOp> = {
  adjust: (s, p, j) =>
    applyAdjustment(
      s,
      { type: String(p.type), values: (p.values ?? {}) as Record<string, number | number[] | string> },
      j,
    ),
  gaussianBlur: (s, p, j) => gaussianBlur(s, { radius: n(p, "radius", 2) }, j),
  directionalBlur: (s, p, j) => directionalBlur(s, { angle: n(p, "angle", 0), distance: n(p, "distance", 10) }, j),
  sharpen: (s, p, j) => sharpen(s, { amount: n(p, "amount", 50) }, j),
  unsharpMask: (s, p, j) =>
    unsharpMask(s, { amount: n(p, "amount", 100), radius: n(p, "radius", 1.5), threshold: n(p, "threshold", 0) }, j),
  noise: (s, p, j) => addNoise(s, { amount: n(p, "amount", 20), monochrome: !!p.monochrome, seed: n(p, "seed", 1) }, j),
  denoise: (s, p, j) => denoise(s, { strength: n(p, "strength", 40) }, j),
  pixelate: (s, p, j) => pixelate(s, { size: n(p, "size", 8) }, j),
  vignette: (s, p, j) =>
    vignette(s, { amount: n(p, "amount", -50), size: n(p, "size", 60), feather: n(p, "feather", 50) }, j),
  binarize: (s, p, j) => binarize(s, typeof p.level === "number" ? { level: p.level } : {}, j),
  despeckle: (s, p, j) =>
    despeckle(s, { maxArea: n(p, "maxArea", 6), level: typeof p.level === "number" ? p.level : undefined }, j),
  cleanBackground: (s, p, j) => cleanBackground(s, { radius: n(p, "radius", 25), strength: n(p, "strength", 80) }, j),
};

export type PixelOpName = keyof typeof PIXEL_OPS;
