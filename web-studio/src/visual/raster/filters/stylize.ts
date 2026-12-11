/**
 * Filtres de style : pixelisation et vignettage. L'alpha est conservé (pixelisation : moyenné).
 * Pur (aucun DOM) ; annulable via `Job`.
 */
import { createPixmap, tick, type Job, type Pixmap } from "../engine/pixmap";

/**
 * Pixelisation : chaque bloc de `size` × `size` pixels prend la moyenne de ses pixels (couleur
 * pondérée par l'alpha, alpha moyen). Les blocs du bord droit et du bas peuvent être partiels.
 */
export function pixelate(src: Pixmap, params: { size: number }, job?: Job): Pixmap {
  const size = Math.max(1, Math.round(params.size));
  const w = src.width;
  const h = src.height;
  const out = createPixmap(w, h);
  const sd = src.data;
  const od = out.data;
  if (size === 1) {
    od.set(sd);
    return out;
  }
  for (let by = 0; by < h; by += size) {
    tick(job, by / h);
    const bh = Math.min(size, h - by);
    for (let bx = 0; bx < w; bx += size) {
      const bw = Math.min(size, w - bx);
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (let y = by; y < by + bh; y++) {
        let i = (y * w + bx) * 4;
        for (let x = 0; x < bw; x++, i += 4) {
          const al = sd[i + 3]!;
          r += sd[i]! * al;
          g += sd[i + 1]! * al;
          b += sd[i + 2]! * al;
          a += al;
        }
      }
      const n = bw * bh;
      const cr = a > 0 ? r / a : 0;
      const cg = a > 0 ? g / a : 0;
      const cb = a > 0 ? b / a : 0;
      const ca = a / n;
      for (let y = by; y < by + bh; y++) {
        let i = (y * w + bx) * 4;
        for (let x = 0; x < bw; x++, i += 4) {
          od[i] = cr;
          od[i + 1] = cg;
          od[i + 2] = cb;
          od[i + 3] = ca;
        }
      }
    }
  }
  tick(job, 1);
  return out;
}

function smoothstep01(t: number): number {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

/**
 * Vignettage elliptique (aux proportions de l'image). La distance normalisée vaut 0 au centre et 1
 * dans les coins.
 *  - `amount` -100..100 : > 0 assombrit les bords (vers le noir), < 0 les éclaircit (vers le blanc).
 *  - `size` 0..100 : taille de la zone centrale épargnée (100 = pas d'effet visible).
 *  - `feather` 0..100 : largeur de la transition (0 = bord net).
 */
export function vignette(src: Pixmap, params: { amount: number; size: number; feather: number }, job?: Job): Pixmap {
  const w = src.width;
  const h = src.height;
  const out = createPixmap(w, h);
  const sd = src.data;
  const od = out.data;
  const amount = Math.max(-100, Math.min(100, params.amount)) / 100;
  const r0 = Math.max(0, Math.min(100, params.size)) / 100;
  const width = Math.max(0.01, Math.max(0, Math.min(100, params.feather)) / 100);
  const cx = w / 2;
  const cy = h / 2;
  const invHx = 1 / Math.max(1e-9, w / 2);
  const invHy = 1 / Math.max(1e-9, h / 2);
  const invSqrt2 = Math.SQRT1_2;
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, y / h);
    const ny = (y + 0.5 - cy) * invHy;
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      const nx = (x + 0.5 - cx) * invHx;
      const d = Math.sqrt(nx * nx + ny * ny) * invSqrt2;
      const t = smoothstep01((d - r0) / width) * Math.abs(amount);
      if (t <= 0) {
        od[i] = sd[i]!;
        od[i + 1] = sd[i + 1]!;
        od[i + 2] = sd[i + 2]!;
      } else if (amount > 0) {
        const k = 1 - t;
        od[i] = sd[i]! * k;
        od[i + 1] = sd[i + 1]! * k;
        od[i + 2] = sd[i + 2]! * k;
      } else {
        od[i] = sd[i]! + (255 - sd[i]!) * t;
        od[i + 1] = sd[i + 1]! + (255 - sd[i + 1]!) * t;
        od[i + 2] = sd[i + 2]! + (255 - sd[i + 2]!) * t;
      }
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}
