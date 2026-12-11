/**
 * Couleur : conversions sRGB ↔ linéaire, RGB ↔ HSL, luminance Rec.709, LUT de courbes
 * (interpolation monotone cubique de Fritsch–Carlson) et gains de balance des blancs.
 * Pur (aucun DOM) : utilisable sous Node et dans un Worker.
 *
 * Conventions : les canaux « 8 bits » vont de 0 à 255 ; le linéaire et le HSL (s, l) de 0 à 1 ;
 * la teinte h de 0 à 360 degrés.
 */

/** Valeur sRGB codée (0..1) → lumière linéaire (0..1). */
export function srgbToLinearUnit(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Lumière linéaire (0..1) → valeur sRGB codée (0..1). */
export function linearToSrgbUnit(l: number): number {
  if (l <= 0) return 0;
  if (l >= 1) return 1;
  return l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
}

/** LUT 256 entrées : octet sRGB → lumière linéaire (0..1). */
export const SRGB_TO_LINEAR: Float32Array = (() => {
  const t = new Float32Array(256);
  for (let i = 0; i < 256; i++) t[i] = srgbToLinearUnit(i / 255);
  return t;
})();

/** Octet sRGB (0..255, entier) → lumière linéaire (0..1), par LUT. */
export function srgbToLinear(c8: number): number {
  return SRGB_TO_LINEAR[c8 < 0 ? 0 : c8 > 255 ? 255 : c8 | 0]!;
}

/** Lumière linéaire (0..1) → octet sRGB en flottant (0..255, non arrondi, borné). */
export function linearToSrgb(l: number): number {
  return linearToSrgbUnit(l) * 255;
}

/** Lumière linéaire (0..1) → octet sRGB entier (0..255). */
export function linearToSrgb8(l: number): number {
  return Math.round(linearToSrgbUnit(l) * 255);
}

/** Luminance Rec.709 des composantes données (0..255) : renvoie une valeur 0..255 (non linéaire). */
export function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Luminance relative (CIE Y) 0..1 : pondération Rec.709 appliquée en lumière linéaire. */
export function relativeLuminance(r8: number, g8: number, b8: number): number {
  return 0.2126 * srgbToLinear(r8) + 0.7152 * srgbToLinear(g8) + 0.0722 * srgbToLinear(b8);
}

/**
 * RGB (0..255) → HSL, écrit dans `out` (h 0..360, s 0..1, l 0..1). Sans allocation.
 */
export function rgbToHslInto(r8: number, g8: number, b8: number, out: Float64Array): void {
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = r > g ? (r > b ? r : b) : g > b ? g : b;
  const min = r < g ? (r < b ? r : b) : g < b ? g : b;
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;
  if (d > 1e-12) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  out[0] = h;
  out[1] = s;
  out[2] = l;
}

function hueToChannel(p: number, q: number, t: number): number {
  if (t < 0) t += 1;
  else if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

/** HSL (h en degrés, s et l 0..1) → RGB 0..255 en flottant, écrit dans `out`. Sans allocation. */
export function hslToRgbInto(h: number, s: number, l: number, out: Float64Array): void {
  if (s <= 1e-12) {
    out[0] = out[1] = out[2] = l * 255;
    return;
  }
  const hh = (((h % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  out[0] = hueToChannel(p, q, hh + 1 / 3) * 255;
  out[1] = hueToChannel(p, q, hh) * 255;
  out[2] = hueToChannel(p, q, hh - 1 / 3) * 255;
}

/** RGB (0..255) → [h (0..360), s (0..1), l (0..1)]. */
export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const o = new Float64Array(3);
  rgbToHslInto(r, g, b, o);
  return [o[0]!, o[1]!, o[2]!];
}

/** HSL (h en degrés, s et l 0..1) → [r, g, b] flottants 0..255. */
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const o = new Float64Array(3);
  hslToRgbInto(h, s, l, o);
  return [o[0]!, o[1]!, o[2]!];
}

/**
 * Construit une LUT de 256 entrées à partir de points de courbe [x, y] (0..255).
 * Interpolation cubique monotone (Fritsch–Carlson) : pas de dépassement entre les points.
 * Hors de l'intervalle des points, la courbe reste constante. Moins de 2 points = identité.
 */
export function buildCurveLut(points: ReadonlyArray<readonly [number, number]>): Uint8Array {
  const lut = new Uint8Array(256);
  // Tri par x, abscisses dupliquées : la dernière gagne.
  const sorted = points
    .map((p) => [Math.min(255, Math.max(0, p[0])), Math.min(255, Math.max(0, p[1]))] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const pts: Array<[number, number]> = [];
  for (const p of sorted) {
    const last = pts[pts.length - 1];
    if (last && last[0] === p[0]) last[1] = p[1];
    else pts.push([p[0], p[1]]);
  }
  const n = pts.length;
  if (n < 2) {
    for (let i = 0; i < 256; i++) lut[i] = i;
    return lut;
  }
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const h = new Array<number>(n - 1);
  const d = new Array<number>(n - 1);
  for (let k = 0; k < n - 1; k++) {
    h[k] = xs[k + 1]! - xs[k]!;
    d[k] = (ys[k + 1]! - ys[k]!) / h[k]!;
  }
  const m = new Array<number>(n);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let k = 1; k < n - 1; k++) m[k] = d[k - 1]! * d[k]! <= 0 ? 0 : (d[k - 1]! + d[k]!) / 2;
  // Contrainte de monotonie de Fritsch–Carlson.
  for (let k = 0; k < n - 1; k++) {
    if (d[k] === 0) {
      m[k] = 0;
      m[k + 1] = 0;
      continue;
    }
    const a = m[k]! / d[k]!;
    const b = m[k + 1]! / d[k]!;
    const s = a * a + b * b;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      m[k] = tau * a * d[k]!;
      m[k + 1] = tau * b * d[k]!;
    }
  }
  let seg = 0;
  for (let x = 0; x < 256; x++) {
    let y: number;
    if (x <= xs[0]!) y = ys[0]!;
    else if (x >= xs[n - 1]!) y = ys[n - 1]!;
    else {
      while (seg < n - 2 && x > xs[seg + 1]!) seg++;
      const hk = h[seg]!;
      const t = (x - xs[seg]!) / hk;
      const t2 = t * t;
      const t3 = t2 * t;
      y =
        (2 * t3 - 3 * t2 + 1) * ys[seg]! +
        (t3 - 2 * t2 + t) * hk * m[seg]! +
        (-2 * t3 + 3 * t2) * ys[seg + 1]! +
        (t3 - t2) * hk * m[seg + 1]!;
    }
    lut[x] = Math.round(Math.min(255, Math.max(0, y)));
  }
  return lut;
}

/**
 * Température (-100 froid .. +100 chaud) et teinte (-100 vert .. +100 magenta) → gains RGB
 * à appliquer en lumière linéaire. (0, 0) donne (1, 1, 1). Les gains sont normalisés pour
 * conserver la luminance d'un gris moyen.
 */
export function whiteBalanceGains(temperature: number, tint: number): [number, number, number] {
  const t = Math.max(-100, Math.min(100, temperature)) / 100;
  const u = Math.max(-100, Math.min(100, tint)) / 100;
  let r = 1 + 0.35 * t;
  let b = 1 - 0.35 * t;
  let g = 1 - 0.25 * u;
  r *= 1 + 0.08 * u;
  b *= 1 + 0.08 * u;
  const norm = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  r /= norm;
  g /= norm;
  b /= norm;
  return [r, g, b];
}
