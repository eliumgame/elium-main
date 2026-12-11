/**
 * Réglages d'image. Tous renvoient un NOUVEAU pixmap (la source n'est jamais modifiée) et
 * conservent l'alpha. Les réglages ponctuels passent par une LUT de 256 entrées quand c'est possible.
 * Signature commune : (src, params, job?) => Pixmap.
 *
 * `applyAdjustment(src, { type, values }, job?)` aiguille un calque de réglage vers la bonne fonction.
 * Noms des valeurs (`values`) par type :
 *   brightness    value (-100..100)
 *   contrast      value (-100..100)
 *   exposure      ev (en vues, ex. 1 = double la lumière)
 *   levels        inBlack, inWhite, gamma, outBlack, outWhite, channel ("rgb"|"r"|"g"|"b")
 *   curves        points (tableau PLAT [x0, y0, x1, y1, …], 0..255), channel
 *   hsl           hue (-180..180), saturation (-100..100), lightness (-100..100)
 *   saturation    value (-100..100)
 *   white-balance temperature (-100..100), tint (-100..100)
 *   threshold     level (0..255), softness (0..128, facultatif)
 *   posterize     levels (2..32)
 *   sharpen       amount (%) ; si `radius` est fourni → masque flou (amount, radius, threshold) ; sinon netteté simple
 *   blur          radius (flou gaussien) ; si `distance` est fourni → flou directionnel (angle, distance)
 *   noise         amount (0..100), monochrome (0|1), seed ; sans `amount` mais avec `strength` → réduction du bruit
 * Pur (aucun DOM) ; annulable via `Job`.
 */
import { createPixmap, tick, type Job, type Pixmap } from "../engine/pixmap";
import {
  SRGB_TO_LINEAR,
  buildCurveLut,
  hslToRgbInto,
  linearToSrgb,
  rgbToHslInto,
  whiteBalanceGains,
} from "../engine/color";
import { directionalBlur, gaussianBlur } from "./blur";
import { unsharpMask, sharpen } from "./sharpen";
import { addNoise, denoise } from "./noise";

export type Channel = "rgb" | "r" | "g" | "b";

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

function makeLut(f: (i: number) => number): Uint8Array {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) lut[i] = Math.round(clamp(f(i), 0, 255));
  return lut;
}

function identityLut(): Uint8Array {
  return makeLut((i) => i);
}

/** Une LUT appliquée à un seul canal (ou aux trois) : renvoie le triplet de LUT. */
function lutsForChannel(lut: Uint8Array, channel: Channel | undefined): [Uint8Array, Uint8Array, Uint8Array] {
  const id = identityLut();
  switch (channel ?? "rgb") {
    case "r":
      return [lut, id, id];
    case "g":
      return [id, lut, id];
    case "b":
      return [id, id, lut];
    default:
      return [lut, lut, lut];
  }
}

/** Applique une LUT par canal ; l'alpha est copié. */
function applyLuts(src: Pixmap, lr: Uint8Array, lg: Uint8Array, lb: Uint8Array, job?: Job): Pixmap {
  const out = createPixmap(src.width, src.height);
  const sd = src.data;
  const od = out.data;
  const h = src.height;
  const rowLen = src.width * 4;
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, y / h);
    const end = (y + 1) * rowLen;
    for (let i = y * rowLen; i < end; i += 4) {
      od[i] = lr[sd[i]!]!;
      od[i + 1] = lg[sd[i + 1]!]!;
      od[i + 2] = lb[sd[i + 2]!]!;
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}

/** Exposition : gain 2^ev appliqué en lumière linéaire. */
export function exposure(src: Pixmap, params: { ev: number }, job?: Job): Pixmap {
  const gain = Math.pow(2, params.ev);
  const lut = makeLut((i) => linearToSrgb(SRGB_TO_LINEAR[i]! * gain));
  return applyLuts(src, lut, lut, lut, job);
}

/** Luminosité : décalage additif de value × 2,55 niveaux (-100..100). */
export function brightness(src: Pixmap, params: { value: number }, job?: Job): Pixmap {
  const add = clamp(params.value, -100, 100) * 2.55;
  const lut = makeLut((i) => i + add);
  return applyLuts(src, lut, lut, lut, job);
}

/** Contraste (-100..100) : facteur classique f = 259(c+255) / (255(259−c)) autour du gris moyen 128. */
export function contrast(src: Pixmap, params: { value: number }, job?: Job): Pixmap {
  const c = clamp(params.value, -100, 100) * 2.55;
  const f = (259 * (c + 255)) / (255 * (259 - c));
  const lut = makeLut((i) => f * (i - 128) + 128);
  return applyLuts(src, lut, lut, lut, job);
}

/**
 * Niveaux : entrée [inBlack, inWhite] → gamma → sortie [outBlack, outWhite].
 * gamma > 1 éclaircit les tons moyens. `channel` limite l'effet à un canal.
 */
export function levels(
  src: Pixmap,
  params: { inBlack: number; inWhite: number; gamma: number; outBlack: number; outWhite: number; channel?: Channel },
  job?: Job,
): Pixmap {
  const inB = clamp(params.inBlack, 0, 254);
  const inW = Math.max(inB + 1, clamp(params.inWhite, 1, 255));
  const g = params.gamma > 0 ? params.gamma : 1;
  const outB = clamp(params.outBlack, 0, 255);
  const outW = clamp(params.outWhite, 0, 255);
  const lut = makeLut((i) => {
    const t = clamp((i - inB) / (inW - inB), 0, 1);
    return outB + (outW - outB) * Math.pow(t, 1 / g);
  });
  const [lr, lg, lb] = lutsForChannel(lut, params.channel);
  return applyLuts(src, lr, lg, lb, job);
}

/** Courbes : points [x, y] (0..255), interpolation monotone ; `channel` limite l'effet à un canal. */
export function curves(src: Pixmap, params: { points: Array<[number, number]>; channel?: Channel }, job?: Job): Pixmap {
  const lut = buildCurveLut(params.points);
  const [lr, lg, lb] = lutsForChannel(lut, params.channel);
  return applyLuts(src, lr, lg, lb, job);
}

/**
 * Teinte / saturation / luminosité. hue en degrés (-180..180) ; saturation et lightness -100..100
 * (saturation : multiplicatif, -100 = gris, +100 = ×2 ; lightness : vers le noir ou vers le blanc).
 */
export function hsl(src: Pixmap, params: { hue: number; saturation: number; lightness: number }, job?: Job): Pixmap {
  const out = createPixmap(src.width, src.height);
  const sd = src.data;
  const od = out.data;
  const hueShift = params.hue;
  const sFactor = 1 + clamp(params.saturation, -100, 100) / 100;
  const lShift = clamp(params.lightness, -100, 100) / 100;
  if (hueShift === 0 && sFactor === 1 && lShift === 0) {
    od.set(sd);
    return out;
  }
  const tmp = new Float64Array(3);
  const hgt = src.height;
  const rowLen = src.width * 4;
  for (let y = 0; y < hgt; y++) {
    if ((y & 63) === 0) tick(job, y / hgt);
    const end = (y + 1) * rowLen;
    for (let i = y * rowLen; i < end; i += 4) {
      rgbToHslInto(sd[i]!, sd[i + 1]!, sd[i + 2]!, tmp);
      const h = tmp[0]! + hueShift;
      let s = tmp[1]! * sFactor;
      if (s > 1) s = 1;
      let l = tmp[2]!;
      l = lShift >= 0 ? l + (1 - l) * lShift : l * (1 + lShift);
      hslToRgbInto(h, s, l, tmp);
      od[i] = tmp[0]!;
      od[i + 1] = tmp[1]!;
      od[i + 2] = tmp[2]!;
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}

/** Saturation (-100..100) : écart à la luminance Rec.709 multiplié par (1 + value/100). */
export function saturation(src: Pixmap, params: { value: number }, job?: Job): Pixmap {
  const f = 1 + clamp(params.value, -100, 100) / 100;
  const out = createPixmap(src.width, src.height);
  const sd = src.data;
  const od = out.data;
  const h = src.height;
  const rowLen = src.width * 4;
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, y / h);
    const end = (y + 1) * rowLen;
    for (let i = y * rowLen; i < end; i += 4) {
      const r = sd[i]!;
      const g = sd[i + 1]!;
      const b = sd[i + 2]!;
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      od[i] = l + (r - l) * f;
      od[i + 1] = l + (g - l) * f;
      od[i + 2] = l + (b - l) * f;
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}

/** Balance des blancs : température (froid -100 … chaud +100) et teinte (vert -100 … magenta +100). */
export function whiteBalance(src: Pixmap, params: { temperature: number; tint: number }, job?: Job): Pixmap {
  const [gr, gg, gb] = whiteBalanceGains(params.temperature, params.tint);
  const mk = (gain: number) => makeLut((i) => linearToSrgb(SRGB_TO_LINEAR[i]! * gain));
  return applyLuts(src, mk(gr), mk(gg), mk(gb), job);
}

/**
 * Seuil noir et blanc sur la luminance Rec.709 : ≥ level → blanc. `softness` (en niveaux, 0 = net)
 * adoucit la transition sur ±softness autour du seuil.
 */
export function threshold(src: Pixmap, params: { level: number; softness?: number }, job?: Job): Pixmap {
  const level = params.level;
  const soft = Math.max(0, params.softness ?? 0);
  const out = createPixmap(src.width, src.height);
  const sd = src.data;
  const od = out.data;
  const h = src.height;
  const rowLen = src.width * 4;
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, y / h);
    const end = (y + 1) * rowLen;
    for (let i = y * rowLen; i < end; i += 4) {
      const l = 0.2126 * sd[i]! + 0.7152 * sd[i + 1]! + 0.0722 * sd[i + 2]!;
      let v: number;
      if (soft > 0) {
        const t = clamp((l - (level - soft)) / (2 * soft), 0, 1);
        v = t * t * (3 - 2 * t) * 255;
      } else v = l >= level ? 255 : 0;
      od[i] = v;
      od[i + 1] = v;
      od[i + 2] = v;
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}

/** Postérisation à `levels` niveaux par canal (2..32). */
export function posterize(src: Pixmap, params: { levels: number }, job?: Job): Pixmap {
  const n = Math.round(clamp(params.levels, 2, 32));
  const lut = makeLut((i) => (Math.floor((i / 256) * n) / (n - 1)) * 255);
  return applyLuts(src, lut, lut, lut, job);
}

type AdjValues = Record<string, number | number[] | string>;

function num(v: AdjValues, key: string, def: number): number {
  const x = v[key];
  if (typeof x === "number" && Number.isFinite(x)) return x;
  if (typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x))) return Number(x);
  return def;
}

function channelOf(v: AdjValues): Channel {
  const c = v.channel;
  return c === "r" || c === "g" || c === "b" ? c : "rgb";
}

function pointsOf(v: AdjValues): Array<[number, number]> {
  const p = v.points;
  if (!Array.isArray(p))
    return [
      [0, 0],
      [255, 255],
    ];
  const pts: Array<[number, number]> = [];
  for (let i = 0; i + 1 < p.length; i += 2) pts.push([p[i]!, p[i + 1]!]);
  return pts;
}

/** Aiguille un calque de réglage vers la bonne fonction (voir l'en-tête pour les noms de valeurs). */
export function applyAdjustment(src: Pixmap, adj: { type: string; values: AdjValues }, job?: Job): Pixmap {
  const v = adj.values ?? {};
  switch (adj.type) {
    case "brightness":
      return brightness(src, { value: num(v, "value", 0) }, job);
    case "contrast":
      return contrast(src, { value: num(v, "value", 0) }, job);
    case "exposure":
      return exposure(src, { ev: num(v, "ev", 0) }, job);
    case "levels":
      return levels(
        src,
        {
          inBlack: num(v, "inBlack", 0),
          inWhite: num(v, "inWhite", 255),
          gamma: num(v, "gamma", 1),
          outBlack: num(v, "outBlack", 0),
          outWhite: num(v, "outWhite", 255),
          channel: channelOf(v),
        },
        job,
      );
    case "curves":
      return curves(src, { points: pointsOf(v), channel: channelOf(v) }, job);
    case "hsl":
      return hsl(
        src,
        { hue: num(v, "hue", 0), saturation: num(v, "saturation", 0), lightness: num(v, "lightness", 0) },
        job,
      );
    case "saturation":
      return saturation(src, { value: num(v, "value", 0) }, job);
    case "white-balance":
      return whiteBalance(src, { temperature: num(v, "temperature", 0), tint: num(v, "tint", 0) }, job);
    case "threshold":
      return threshold(src, { level: num(v, "level", 128), softness: num(v, "softness", 0) }, job);
    case "posterize":
      return posterize(src, { levels: num(v, "levels", 4) }, job);
    case "sharpen":
      if ("radius" in v) {
        return unsharpMask(
          src,
          { amount: num(v, "amount", 100), radius: num(v, "radius", 1), threshold: num(v, "threshold", 0) },
          job,
        );
      }
      return sharpen(src, { amount: num(v, "amount", 100) }, job);
    case "blur":
      if ("distance" in v) {
        return directionalBlur(src, { angle: num(v, "angle", 0), distance: num(v, "distance", 0) }, job);
      }
      return gaussianBlur(src, { radius: num(v, "radius", 0) }, job);
    case "noise":
      if (!("amount" in v) && "strength" in v) return denoise(src, { strength: num(v, "strength", 0) }, job);
      return addNoise(
        src,
        { amount: num(v, "amount", 0), monochrome: num(v, "monochrome", 0) > 0, seed: num(v, "seed", 1) },
        job,
      );
    default:
      throw new Error(`Type de réglage inconnu : « ${adj.type} ».`);
  }
}
