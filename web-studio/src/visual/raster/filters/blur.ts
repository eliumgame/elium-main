/**
 * Flous : gaussien (3 passes de flou de boîte séparables, coût linéaire en pixels et indépendant du
 * rayon) et directionnel (flou de bougé). Les calculs se font en alpha PRÉMULTIPLIÉ, donc l'alpha
 * est correctement traité et une image uniforme reste inchangée. Bords : réplication du pixel de bord.
 * Pur (aucun DOM) ; annulable via `Job`.
 */
import { createPixmap, clonePixmap, tick, type Job, type Pixmap } from "../engine/pixmap";

/** Rayons (entiers) des 3 boîtes dont la superposition approche un gaussien d'écart-type sigma. */
export function boxRadiiForSigma(sigma: number): [number, number, number] {
  const n = 3;
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  if (wl < 1) wl = 1;
  const wu = wl + 2;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < n; i++) out[i] = ((i < m ? wl : wu) - 1) / 2;
  return out;
}

/** Flou de boîte 1D (fenêtre 2r+1, bords répliqués) de a[aOff..aOff+n) vers b[bOff..bOff+n). */
function boxPass(a: Float32Array, aOff: number, b: Float32Array, bOff: number, n: number, r: number): void {
  if (r <= 0 || n <= 1) {
    for (let i = 0; i < n; i++) b[bOff + i] = a[aOff + i]!;
    return;
  }
  const inv = 1 / (2 * r + 1);
  let sum = a[aOff]! * (r + 1);
  for (let i = 1; i <= r; i++) sum += a[aOff + (i < n ? i : n - 1)]!;
  for (let i = 0; i < n; i++) {
    b[bOff + i] = sum * inv;
    const add = i + r + 1;
    const rem = i - r;
    sum += a[aOff + (add < n ? add : n - 1)]! - a[aOff + (rem > 0 ? rem : 0)]!;
  }
}

/** 3 passes de boîte : lit/écrit `buf` (zone aOff, n) en s'aidant de `tmp` ; le résultat est dans `tmp`. */
function box3(buf: Float32Array, tmp: Float32Array, off: number, n: number, radii: [number, number, number]): void {
  boxPass(buf, off, tmp, off, n, radii[0]);
  boxPass(tmp, off, buf, off, n, radii[1]);
  boxPass(buf, off, tmp, off, n, radii[2]);
}

/**
 * Flou gaussien. `radius` est l'écart-type (sigma) en pixels ; en dessous de ~0,5 px le résultat
 * est l'image d'origine. Renvoie un nouveau pixmap.
 */
export function gaussianBlur(src: Pixmap, params: { radius: number }, job?: Job): Pixmap {
  const sigma = params.radius;
  const w = src.width;
  const h = src.height;
  if (!(sigma > 0) || w === 0 || h === 0) return clonePixmap(src);
  const radii = boxRadiiForSigma(sigma);
  if (radii[0] === 0 && radii[1] === 0 && radii[2] === 0) return clonePixmap(src);

  const sd = src.data;
  // Intermédiaire prémultiplié sur 16 bits : P = c·a (0..65025), A = a·255 (0..65025) — exact.
  const mid = new Uint16Array(w * h * 4);
  {
    const planes = [0, 1, 2, 3].map(() => new Float32Array(w));
    const tmps = [0, 1, 2, 3].map(() => new Float32Array(w));
    for (let y = 0; y < h; y++) {
      tick(job, (y / h) * 0.5);
      let si = y * w * 4;
      const p0 = planes[0]!,
        p1 = planes[1]!,
        p2 = planes[2]!,
        p3 = planes[3]!;
      for (let x = 0; x < w; x++, si += 4) {
        const a = sd[si + 3]!;
        p0[x] = sd[si]! * a;
        p1[x] = sd[si + 1]! * a;
        p2[x] = sd[si + 2]! * a;
        p3[x] = a * 255;
      }
      for (let c = 0; c < 4; c++) box3(planes[c]!, tmps[c]!, 0, w, radii);
      let mi = y * w * 4;
      for (let x = 0; x < w; x++, mi += 4) {
        mid[mi] = tmps[0]![x]! + 0.5;
        mid[mi + 1] = tmps[1]![x]! + 0.5;
        mid[mi + 2] = tmps[2]![x]! + 0.5;
        mid[mi + 3] = tmps[3]![x]! + 0.5;
      }
    }
  }

  const out = createPixmap(w, h);
  const od = out.data;
  const STRIP = 16;
  const buf = new Float32Array(STRIP * 4 * h);
  const tmp = new Float32Array(STRIP * 4 * h);
  for (let x0 = 0; x0 < w; x0 += STRIP) {
    tick(job, 0.5 + (x0 / w) * 0.5);
    const sw = Math.min(STRIP, w - x0);
    for (let y = 0; y < h; y++) {
      for (let cc = 0; cc < sw; cc++) {
        const mi = (y * w + x0 + cc) * 4;
        const bi = cc * 4 * h + y;
        buf[bi] = mid[mi]!;
        buf[bi + h] = mid[mi + 1]!;
        buf[bi + 2 * h] = mid[mi + 2]!;
        buf[bi + 3 * h] = mid[mi + 3]!;
      }
    }
    for (let k = 0; k < sw * 4; k++) box3(buf, tmp, k * h, h, radii);
    for (let y = 0; y < h; y++) {
      for (let cc = 0; cc < sw; cc++) {
        const bi = cc * 4 * h + y;
        const a = tmp[bi + 3 * h]!;
        const oi = (y * w + x0 + cc) * 4;
        if (a <= 0) continue; // pixel resté transparent (0,0,0,0)
        const k = 255 / a;
        od[oi] = tmp[bi]! * k;
        od[oi + 1] = tmp[bi + h]! * k;
        od[oi + 2] = tmp[bi + 2 * h]! * k;
        od[oi + 3] = a / 255;
      }
    }
  }
  tick(job, 1);
  return out;
}

/**
 * Flou directionnel (bougé) : moyenne de `distance` pixels le long de la direction `angle`
 * (degrés, 0 = horizontal vers la droite, sens horaire à l'écran), centrée sur le pixel.
 * Échantillonnage bilinéaire prémultiplié ; coût proportionnel à `distance`.
 */
export function directionalBlur(src: Pixmap, params: { angle: number; distance: number }, job?: Job): Pixmap {
  const w = src.width;
  const h = src.height;
  const dist = params.distance;
  if (!(dist >= 0.5) || w === 0 || h === 0) return clonePixmap(src);
  const rad = (params.angle * Math.PI) / 180;
  const cs = Math.cos(rad);
  const sn = Math.sin(rad);
  const n = Math.max(2, Math.round(dist) + 1);
  const step = dist / (n - 1);
  const stepX = cs * step;
  const stepY = sn * step;
  const startX = -cs * dist * 0.5;
  const startY = -sn * dist * 0.5;
  const sd = src.data;
  const out = createPixmap(w, h);
  const od = out.data;
  const wm = w - 1;
  const hm = h - 1;
  for (let y = 0; y < h; y++) {
    tick(job, y / h);
    for (let x = 0; x < w; x++) {
      let ar = 0,
        ag = 0,
        ab = 0,
        aa = 0;
      let px = x + startX;
      let py = y + startY;
      for (let k = 0; k < n; k++, px += stepX, py += stepY) {
        const fx0 = px < 0 ? 0 : px > wm ? wm : px;
        const fy0 = py < 0 ? 0 : py > hm ? hm : py;
        const x0 = Math.floor(fx0);
        const y0 = Math.floor(fy0);
        const x1 = x0 < wm ? x0 + 1 : x0;
        const y1 = y0 < hm ? y0 + 1 : y0;
        const tx = fx0 - x0;
        const ty = fy0 - y0;
        const i00 = (y0 * w + x0) * 4;
        const i10 = (y0 * w + x1) * 4;
        const i01 = (y1 * w + x0) * 4;
        const i11 = (y1 * w + x1) * 4;
        const w00 = (1 - tx) * (1 - ty);
        const w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty;
        const w11 = tx * ty;
        const a00 = sd[i00 + 3]! * w00;
        const a10 = sd[i10 + 3]! * w10;
        const a01 = sd[i01 + 3]! * w01;
        const a11 = sd[i11 + 3]! * w11;
        ar += sd[i00]! * a00 + sd[i10]! * a10 + sd[i01]! * a01 + sd[i11]! * a11;
        ag += sd[i00 + 1]! * a00 + sd[i10 + 1]! * a10 + sd[i01 + 1]! * a01 + sd[i11 + 1]! * a11;
        ab += sd[i00 + 2]! * a00 + sd[i10 + 2]! * a10 + sd[i01 + 2]! * a01 + sd[i11 + 2]! * a11;
        aa += a00 + a10 + a01 + a11;
      }
      if (aa <= 0) continue;
      const oi = (y * w + x) * 4;
      od[oi] = ar / aa;
      od[oi + 1] = ag / aa;
      od[oi + 2] = ab / aa;
      od[oi + 3] = aa / n;
    }
  }
  tick(job, 1);
  return out;
}
