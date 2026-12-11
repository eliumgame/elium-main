/**
 * Retouche de documents numérisés : binarisation (Otsu), estimation et correction d'inclinaison,
 * rotation bilinéaire, suppression de taches, nettoyage de fond et redressement de perspective.
 *
 * Conventions :
 *  - angles en degrés, positif = rotation horaire À L'ÉCRAN (axe y vers le bas) ;
 *  - `estimateSkewAngle` renvoie l'angle dont le CONTENU est tourné (même convention que
 *    `rotatePixmap`) : pour redresser, appeler `rotatePixmap(img, -angle, …)` ;
 *  - coordonnées « continues » : le pixel i occupe [i, i+1] (le quad d'une image entière est
 *    [[0,0],[w,0],[w,h],[0,h]]).
 * Pur (aucun DOM) ; annulable via `Job`.
 */
import { clonePixmap, createPixmap, tick, type Job, type Pixmap } from "../engine/pixmap";
import { gaussianBlur } from "./blur";

/** Luminance (0..255) d'un pixel composé sur blanc : les zones transparentes comptent comme du papier. */
function lumaOverWhite(d: Uint8ClampedArray, i: number): number {
  const a = d[i + 3]! / 255;
  const l = 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
  return l * a + 255 * (1 - a);
}

/** Seuil d'Otsu sur un histogramme de 256 classes (les valeurs ≤ seuil forment la classe sombre). */
function otsuFromHistogram(hist: Float64Array | Int32Array, total: number): number {
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t]!;
  let wB = 0;
  let sumB = 0;
  let best = -1;
  let first = 127;
  let last = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]!;
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t]!;
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best * (1 + 1e-12)) {
      best = between;
      first = t;
      last = t;
    } else if (between >= best * (1 - 1e-12)) {
      last = t;
    }
  }
  // Plateau (deux modes séparés par du vide) : on prend le milieu.
  return Math.round((first + last) / 2);
}

/** Seuil d'Otsu (0..255) sur la luminance : pixels ≤ seuil = sombres. Image uniforme : 127. */
export function otsuThreshold(src: Pixmap): number {
  const hist = new Int32Array(256);
  const d = src.data;
  const n = src.width * src.height;
  for (let p = 0, i = 0; p < n; p++, i += 4) hist[Math.round(lumaOverWhite(d, i))]!++;
  return otsuFromHistogram(hist, n);
}

/** Binarisation noir et blanc : luminance > level → blanc. Niveau par défaut : Otsu. L'alpha est conservé. */
export function binarize(src: Pixmap, params: { level?: number } = {}, job?: Job): Pixmap {
  const level = params.level ?? otsuThreshold(src);
  const out = createPixmap(src.width, src.height);
  const sd = src.data;
  const od = out.data;
  const h = src.height;
  const rowLen = src.width * 4;
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, y / h);
    const end = (y + 1) * rowLen;
    for (let i = y * rowLen; i < end; i += 4) {
      const v = lumaOverWhite(sd, i) > level ? 255 : 0;
      od[i] = v;
      od[i + 1] = v;
      od[i + 2] = v;
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}

/**
 * Estime l'inclinaison (degrés, ±15°) d'un document : maximise la variance du profil de lignes
 * (projection horizontale) de l'image binarisée, recherche grossière (0,5°) puis fine (0,1°).
 * L'image est sous-échantillonnée à ~800 px de large. Renvoie 0 si l'image n'a pas assez d'encre.
 */
export function estimateSkewAngle(src: Pixmap, job?: Job): number {
  const MAX_W = 800;
  const factor = Math.max(1, Math.ceil(src.width / MAX_W));
  const gw = Math.max(1, Math.ceil(src.width / factor));
  const gh = Math.max(1, Math.ceil(src.height / factor));
  const gray = new Uint8Array(gw * gh);
  const sd = src.data;
  const hist = new Int32Array(256);
  for (let gy = 0; gy < gh; gy++) {
    if ((gy & 63) === 0) tick(job, (gy / gh) * 0.3);
    const y0 = gy * factor;
    const y1 = Math.min(src.height, y0 + factor);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * factor;
      const x1 = Math.min(src.width, x0 + factor);
      let s = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) s += lumaOverWhite(sd, (y * src.width + x) * 4);
      const v = Math.round(s / ((x1 - x0) * (y1 - y0)));
      gray[gy * gw + gx] = v;
      hist[v]!++;
    }
  }
  const thr = otsuFromHistogram(hist, gw * gh);
  // Points d'encre (sous-échantillonnés au-delà de 250 000 pour borner le coût).
  let inkCount = 0;
  for (let i = 0; i < gray.length; i++) if (gray[i]! <= thr) inkCount++;
  if (inkCount < 20 || inkCount === gray.length) return 0;
  const stride = Math.max(1, Math.ceil(inkCount / 250000));
  const px = new Int32Array(Math.ceil(inkCount / stride) + 1);
  const py = new Int32Array(px.length);
  let n = 0;
  let seen = 0;
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      if (gray[y * gw + x]! <= thr) {
        if (seen++ % stride === 0) {
          px[n] = x;
          py[n] = y;
          n++;
        }
      }
    }
  }
  const offset = Math.ceil(gw * 0.3) + 2;
  const bins = new Int32Array(gh + 2 * offset + 2);
  const score = (angleDeg: number): number => {
    const rad = (angleDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    bins.fill(0);
    for (let k = 0; k < n; k++) bins[(py[k]! * c - px[k]! * s + offset) | 0]!++;
    let sum = 0;
    for (let i = 0; i < bins.length; i++) sum += bins[i]! * bins[i]!;
    return sum;
  };
  const MAX_ANGLE = 15;
  // Candidats triés par |angle| croissant : en cas d'égalité, le plus proche de 0 l'emporte.
  const search = (center: number, half: number, step: number): number => {
    const cands: number[] = [];
    const steps = Math.round(half / step);
    for (let k = -steps; k <= steps; k++) {
      const a = center + k * step;
      if (a >= -MAX_ANGLE - 1e-9 && a <= MAX_ANGLE + 1e-9) cands.push(a);
    }
    cands.sort((a, b) => Math.abs(a) - Math.abs(b));
    let best = cands[0] ?? 0;
    let bestScore = -1;
    for (let i = 0; i < cands.length; i++) {
      tick(job, 0.3 + 0.7 * ((step >= 0.5 ? 0 : 0.6) + (i / cands.length) * (step >= 0.5 ? 0.6 : 0.4)));
      const sc = score(cands[i]!);
      if (sc > bestScore) {
        bestScore = sc;
        best = cands[i]!;
      }
    }
    return best;
  };
  const coarse = search(0, MAX_ANGLE, 0.5);
  const fine = search(coarse, 0.5, 0.1);
  tick(job, 1);
  return Math.round(fine * 100) / 100;
}

/**
 * Échantillonne `src` en (u, v) (coordonnées d'indices de pixels, centres aux entiers) par
 * interpolation bilinéaire PRÉMULTIPLIÉE. Hors image : couleur `bg` si fournie, sinon bords répliqués.
 * Écrit r, g, b (non prémultipliés) et a (0..255) dans `out`.
 */
function bilinear(src: Pixmap, u: number, v: number, out: Float64Array, bg: ArrayLike<number> | null): void {
  const w = src.width;
  const h = src.height;
  const d = src.data;
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const tx = u - x0;
  const ty = v - y0;
  let r = 0,
    g = 0,
    b = 0,
    a = 0;
  for (let j = 0; j < 2; j++) {
    const wy = j ? ty : 1 - ty;
    if (wy === 0) continue;
    let yy = y0 + j;
    for (let i = 0; i < 2; i++) {
      const wx = i ? tx : 1 - tx;
      if (wx === 0) continue;
      let xx = x0 + i;
      let pr: number, pg: number, pb: number, pa: number;
      if (bg === null) {
        if (xx < 0) xx = 0;
        else if (xx >= w) xx = w - 1;
        if (yy < 0) yy = 0;
        else if (yy >= h) yy = h - 1;
        const k = (yy * w + xx) * 4;
        pr = d[k]!;
        pg = d[k + 1]!;
        pb = d[k + 2]!;
        pa = d[k + 3]!;
      } else if (xx < 0 || yy < 0 || xx >= w || yy >= h) {
        pr = bg[0]!;
        pg = bg[1]!;
        pb = bg[2]!;
        pa = bg[3]!;
      } else {
        const k = (yy * w + xx) * 4;
        pr = d[k]!;
        pg = d[k + 1]!;
        pb = d[k + 2]!;
        pa = d[k + 3]!;
      }
      const wa = wx * wy * pa;
      r += pr * wa;
      g += pg * wa;
      b += pb * wa;
      a += wa;
    }
  }
  if (a <= 0) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 0;
  } else {
    out[0] = r / a;
    out[1] = g / a;
    out[2] = b / a;
    out[3] = a;
  }
}

/**
 * Rotation bilinéaire autour du centre (angle en degrés, positif = sens horaire à l'écran).
 * `expand` agrandit le canevas pour tout contenir ; sinon la taille est conservée (coins coupés).
 * Les zones sans source prennent `background`. Les multiples de 90° sont exacts.
 */
export function rotatePixmap(
  src: Pixmap,
  angleDeg: number,
  opts: { background: [number, number, number, number]; expand?: boolean },
  job?: Job,
): Pixmap {
  const w = src.width;
  const h = src.height;
  let a = angleDeg % 360;
  if (a < 0) a += 360;
  let cos: number;
  let sin: number;
  if (a === 0) {
    cos = 1;
    sin = 0;
  } else if (a === 90) {
    cos = 0;
    sin = 1;
  } else if (a === 180) {
    cos = -1;
    sin = 0;
  } else if (a === 270) {
    cos = 0;
    sin = -1;
  } else {
    const rad = (a * Math.PI) / 180;
    cos = Math.cos(rad);
    sin = Math.sin(rad);
  }
  let W = w;
  let H = h;
  if (opts.expand) {
    W = Math.max(1, Math.ceil(Math.abs(w * cos) + Math.abs(h * sin) - 1e-9));
    H = Math.max(1, Math.ceil(Math.abs(w * sin) + Math.abs(h * cos) - 1e-9));
  }
  const out = createPixmap(W, H, opts.background);
  if (w === 0 || h === 0) return out;
  const od = out.data;
  const bg = opts.background;
  const tmp = new Float64Array(4);
  const hw = w / 2;
  const hh = h / 2;
  const hW = W / 2;
  const hH = H / 2;
  for (let y = 0; y < H; y++) {
    if ((y & 31) === 0) tick(job, y / H);
    const dcy = y + 0.5 - hH;
    let i = y * W * 4;
    for (let x = 0; x < W; x++, i += 4) {
      const dcx = x + 0.5 - hW;
      const u = cos * dcx + sin * dcy + hw - 0.5;
      const v = -sin * dcx + cos * dcy + hh - 0.5;
      if (u < -1 || v < -1 || u > w || v > h) continue; // hors source : fond déjà rempli
      bilinear(src, u, v, tmp, bg);
      od[i] = tmp[0]!;
      od[i + 1] = tmp[1]!;
      od[i + 2] = tmp[2]!;
      od[i + 3] = tmp[3]!;
    }
  }
  tick(job, 1);
  return out;
}

/**
 * Supprime les petites taches : composantes sombres (luminance < `level`, 128 par défaut)
 * 8-connexes de surface ≤ `maxArea` pixels, repeintes en blanc. Étiquetage itératif (pas de récursion).
 * Conçu pour une image binarisée mais tolérant sur une image en niveaux de gris.
 */
export function despeckle(src: Pixmap, params: { maxArea: number; level?: number }, job?: Job): Pixmap {
  const w = src.width;
  const h = src.height;
  const out = clonePixmap(src);
  const od = out.data;
  const level = params.level ?? 128;
  const n = w * h;
  const ink = new Uint8Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) if (lumaOverWhite(od, i) < level) ink[p] = 1;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qEnd = 0;
  for (let start = 0; start < n; start++) {
    if ((start & 0xffff) === 0) tick(job, start / n);
    if (!ink[start] || visited[start]) continue;
    const qStart = qEnd;
    queue[qEnd++] = start;
    visited[start] = 1;
    for (let head = qStart; head < qEnd; head++) {
      const p = queue[head]!;
      const px = p % w;
      const py = (p - px) / w;
      const xa = px > 0 ? px - 1 : 0;
      const xb = px < w - 1 ? px + 1 : w - 1;
      const ya = py > 0 ? py - 1 : 0;
      const yb = py < h - 1 ? py + 1 : h - 1;
      for (let yy = ya; yy <= yb; yy++) {
        for (let xx = xa; xx <= xb; xx++) {
          const q = yy * w + xx;
          if (ink[q] && !visited[q]) {
            visited[q] = 1;
            queue[qEnd++] = q;
          }
        }
      }
    }
    if (qEnd - qStart <= params.maxArea) {
      for (let k = qStart; k < qEnd; k++) {
        const i = queue[k]! * 4;
        od[i] = 255;
        od[i + 1] = 255;
        od[i + 2] = 255;
      }
    }
  }
  tick(job, 1);
  return out;
}

/** Filtre maximum séparable (rayon r) sur les canaux R, V, B d'un pixmap opaque, en place via un tampon. */
function maxFilterRgb(p: Pixmap, r: number): Pixmap {
  const w = p.width;
  const h = p.height;
  const tmp = createPixmap(w, h);
  const out = createPixmap(w, h);
  const s = p.data;
  const t = tmp.data;
  const o = out.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = x - r < 0 ? 0 : x - r;
      const b = x + r > w - 1 ? w - 1 : x + r;
      let m0 = 0,
        m1 = 0,
        m2 = 0;
      for (let k = a; k <= b; k++) {
        const i = (y * w + k) * 4;
        if (s[i]! > m0) m0 = s[i]!;
        if (s[i + 1]! > m1) m1 = s[i + 1]!;
        if (s[i + 2]! > m2) m2 = s[i + 2]!;
      }
      const j = (y * w + x) * 4;
      t[j] = m0;
      t[j + 1] = m1;
      t[j + 2] = m2;
      t[j + 3] = 255;
    }
  }
  for (let y = 0; y < h; y++) {
    const a = y - r < 0 ? 0 : y - r;
    const b = y + r > h - 1 ? h - 1 : y + r;
    for (let x = 0; x < w; x++) {
      let m0 = 0,
        m1 = 0,
        m2 = 0;
      for (let k = a; k <= b; k++) {
        const i = (k * w + x) * 4;
        if (t[i]! > m0) m0 = t[i]!;
        if (t[i + 1]! > m1) m1 = t[i + 1]!;
        if (t[i + 2]! > m2) m2 = t[i + 2]!;
      }
      const j = (y * w + x) * 4;
      o[j] = m0;
      o[j + 1] = m1;
      o[j + 2] = m2;
      o[j + 3] = 255;
    }
  }
  return out;
}

/**
 * Normalisation d'arrière-plan : estime le fond par un maximum local large (puis lissé), et divise
 * l'image par ce fond, ce qui blanchit un papier inégalement éclairé sans effacer le texte.
 *  - `radius` (px) : doit dépasser l'épaisseur des traits à conserver (≈ 2 à 3 fois l'épaisseur d'un trait).
 *  - `strength` 0..100 : part de la correction appliquée (100 = complète).
 * L'estimation se fait sur une version réduite : coût quasi indépendant du rayon.
 */
export function cleanBackground(src: Pixmap, params: { radius: number; strength: number }, job?: Job): Pixmap {
  const w = src.width;
  const h = src.height;
  const out = clonePixmap(src);
  const k = Math.max(0, Math.min(100, params.strength)) / 100;
  if (w === 0 || h === 0 || k === 0) return out;
  const r = Math.max(1, params.radius);
  const f = Math.max(1, Math.round(r / 6));
  const sw = Math.ceil(w / f);
  const sh = Math.ceil(h / f);
  const sd = src.data;
  // 1) Maximum par bloc f×f.
  const small = createPixmap(sw, sh);
  const smd = small.data;
  for (let by = 0; by < sh; by++) {
    if ((by & 15) === 0) tick(job, (by / sh) * 0.4);
    const y1 = Math.min(h, (by + 1) * f);
    for (let bx = 0; bx < sw; bx++) {
      const x1 = Math.min(w, (bx + 1) * f);
      let m0 = 0,
        m1 = 0,
        m2 = 0;
      for (let y = by * f; y < y1; y++) {
        for (let x = bx * f; x < x1; x++) {
          const i = (y * w + x) * 4;
          if (sd[i]! > m0) m0 = sd[i]!;
          if (sd[i + 1]! > m1) m1 = sd[i + 1]!;
          if (sd[i + 2]! > m2) m2 = sd[i + 2]!;
        }
      }
      const j = (by * sw + bx) * 4;
      smd[j] = m0;
      smd[j + 1] = m1;
      smd[j + 2] = m2;
      smd[j + 3] = 255;
    }
  }
  // 2) Maximum local de rayon r, puis lissage.
  const rs = Math.max(1, Math.round(r / f));
  tick(job, 0.45);
  const bgSmall = gaussianBlur(maxFilterRgb(small, rs), { radius: Math.max(1, rs / 2) }, job);
  tick(job, 0.6);
  // 3) Agrandissement bilinéaire du fond et division.
  const bd = bgSmall.data;
  const x0s = new Int32Array(w);
  const x1s = new Int32Array(w);
  const txs = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    let u = (x + 0.5) / f - 0.5;
    if (u < 0) u = 0;
    if (u > sw - 1) u = sw - 1;
    const x0 = Math.floor(u);
    x0s[x] = x0;
    x1s[x] = x0 < sw - 1 ? x0 + 1 : x0;
    txs[x] = u - x0;
  }
  const od = out.data;
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, 0.6 + 0.4 * (y / h));
    let v = (y + 0.5) / f - 0.5;
    if (v < 0) v = 0;
    if (v > sh - 1) v = sh - 1;
    const y0 = Math.floor(v);
    const y1 = y0 < sh - 1 ? y0 + 1 : y0;
    const ty = v - y0;
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      const tx = txs[x]!;
      const a = (y0 * sw + x0s[x]!) * 4;
      const b = (y0 * sw + x1s[x]!) * 4;
      const c = (y1 * sw + x0s[x]!) * 4;
      const d = (y1 * sw + x1s[x]!) * 4;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      for (let ch = 0; ch < 3; ch++) {
        const bg = bd[a + ch]! * w00 + bd[b + ch]! * w10 + bd[c + ch]! * w01 + bd[d + ch]! * w11;
        const orig = sd[i + ch]!;
        const norm = bg > 1 ? Math.min(255, (orig * 255) / bg) : orig;
        od[i + ch] = orig + (norm - orig) * k;
      }
    }
  }
  tick(job, 1);
  return out;
}

/** Quadrilatère : coins haut-gauche, haut-droit, bas-droit, bas-gauche (coordonnées continues de la source). */
export type Quad = [[number, number], [number, number], [number, number], [number, number]];

/**
 * Redressement de perspective : le quadrilatère `quad` de la source devient un rectangle
 * outWidth × outHeight (homographie, échantillonnage bilinéaire, bords répliqués).
 */
export function perspectiveWarp(
  src: Pixmap,
  params: { quad: Quad; outWidth: number; outHeight: number },
  job?: Job,
): Pixmap {
  const W = Math.max(1, Math.round(params.outWidth));
  const H = Math.max(1, Math.round(params.outHeight));
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = params.quad;
  // Homographie du carré unité vers le quad (Heckbert).
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2,
    dy2 = y3 - y2,
    dy3 = y0 - y1 + y2 - y3;
  let g = 0;
  let hh = 0;
  if (Math.abs(dx3) > 1e-12 || Math.abs(dy3) > 1e-12) {
    const den = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(den) < 1e-12) throw new Error("Quadrilatère invalide : les coins sont alignés.");
    g = (dx3 * dy2 - dx2 * dy3) / den;
    hh = (dx1 * dy3 - dx3 * dy1) / den;
  }
  const a = x1 - x0 + g * x1;
  const b = x3 - x0 + hh * x3;
  const c = x0;
  const d = y1 - y0 + g * y1;
  const e = y3 - y0 + hh * y3;
  const f = y0;
  const out = createPixmap(W, H);
  const od = out.data;
  const tmp = new Float64Array(4);
  for (let y = 0; y < H; y++) {
    if ((y & 31) === 0) tick(job, y / H);
    const v = (y + 0.5) / H;
    let i = y * W * 4;
    for (let x = 0; x < W; x++, i += 4) {
      const u = (x + 0.5) / W;
      const q = g * u + hh * v + 1;
      const sx = (a * u + b * v + c) / q;
      const sy = (d * u + e * v + f) / q;
      bilinear(src, sx - 0.5, sy - 0.5, tmp, null);
      od[i] = tmp[0]!;
      od[i + 1] = tmp[1]!;
      od[i + 2] = tmp[2]!;
      od[i + 3] = tmp[3]!;
    }
  }
  tick(job, 1);
  return out;
}
