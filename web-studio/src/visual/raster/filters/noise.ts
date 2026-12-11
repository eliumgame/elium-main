/**
 * Bruit : ajout d'un bruit gaussien déterministe (PRNG à graine) et réduction par médian 3×3.
 * L'alpha est conservé. Pur (aucun DOM) ; annulable via `Job`.
 */
import { createPixmap, tick, type Job, type Pixmap } from "../engine/pixmap";

/** PRNG déterministe mulberry32 : renvoie des flottants uniformes dans [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Ajoute un bruit gaussien centré. `amount` 0..100 (100 ⇒ écart-type ≈ 64 niveaux).
 * `monochrome` : le même bruit sur R, V et B (sinon indépendant par canal). Même graine = même résultat.
 */
export function addNoise(
  src: Pixmap,
  params: { amount: number; monochrome?: boolean; seed?: number },
  job?: Job,
): Pixmap {
  const sigma = (Math.max(0, Math.min(100, params.amount)) / 100) * 64;
  const rnd = mulberry32(params.seed ?? 1);
  const mono = !!params.monochrome;
  const out = createPixmap(src.width, src.height);
  const sd = src.data;
  const od = out.data;
  const h = src.height;
  const rowLen = src.width * 4;
  // Box–Muller : chaque appel produit deux tirages gaussiens ; on garde le second en réserve.
  let spare = 0;
  let hasSpare = false;
  const gauss = (): number => {
    if (hasSpare) {
      hasSpare = false;
      return spare;
    }
    let u = rnd();
    if (u < 1e-12) u = 1e-12;
    const v = rnd();
    const m = Math.sqrt(-2 * Math.log(u));
    spare = m * Math.sin(2 * Math.PI * v);
    hasSpare = true;
    return m * Math.cos(2 * Math.PI * v);
  };
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, y / h);
    const end = (y + 1) * rowLen;
    for (let i = y * rowLen; i < end; i += 4) {
      if (mono) {
        const n = gauss() * sigma;
        od[i] = sd[i]! + n;
        od[i + 1] = sd[i + 1]! + n;
        od[i + 2] = sd[i + 2]! + n;
      } else {
        od[i] = sd[i]! + gauss() * sigma;
        od[i + 1] = sd[i + 1]! + gauss() * sigma;
        od[i + 2] = sd[i + 2]! + gauss() * sigma;
      }
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}

/**
 * Réduction du bruit : mélange du pixel et de la médiane de son voisinage 3×3 (bords répliqués).
 * `strength` 0..100 (0 = inchangé, 100 = médiane pure). L'alpha n'est pas modifié.
 */
export function denoise(src: Pixmap, params: { strength: number }, job?: Job): Pixmap {
  const t = Math.max(0, Math.min(100, params.strength)) / 100;
  const w = src.width;
  const h = src.height;
  const out = createPixmap(w, h);
  const sd = src.data;
  const od = out.data;
  if (t === 0 || w === 0 || h === 0) {
    od.set(sd);
    return out;
  }
  const p = new Int32Array(9);
  const sort = (a: number, b: number) => {
    const x = p[a]!;
    const y = p[b]!;
    if (x > y) {
      p[a] = y;
      p[b] = x;
    }
  };
  for (let y = 0; y < h; y++) {
    if ((y & 31) === 0) tick(job, y / h);
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < h - 1 ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < w - 1 ? x + 1 : w - 1;
      const i0 = (ym * w + xm) * 4,
        i1 = (ym * w + x) * 4,
        i2 = (ym * w + xp) * 4;
      const i3 = (y * w + xm) * 4,
        i4 = (y * w + x) * 4,
        i5 = (y * w + xp) * 4;
      const i6 = (yp * w + xm) * 4,
        i7 = (yp * w + x) * 4,
        i8 = (yp * w + xp) * 4;
      for (let c = 0; c < 3; c++) {
        p[0] = sd[i0 + c]!;
        p[1] = sd[i1 + c]!;
        p[2] = sd[i2 + c]!;
        p[3] = sd[i3 + c]!;
        p[4] = sd[i4 + c]!;
        p[5] = sd[i5 + c]!;
        p[6] = sd[i6 + c]!;
        p[7] = sd[i7 + c]!;
        p[8] = sd[i8 + c]!;
        // Réseau de tri optimal pour la médiane de 9 valeurs.
        sort(1, 2);
        sort(4, 5);
        sort(7, 8);
        sort(0, 1);
        sort(3, 4);
        sort(6, 7);
        sort(1, 2);
        sort(4, 5);
        sort(7, 8);
        sort(0, 3);
        sort(5, 8);
        sort(4, 7);
        sort(3, 6);
        sort(1, 4);
        sort(2, 5);
        sort(4, 7);
        sort(4, 2);
        sort(6, 4);
        sort(4, 2);
        const orig = sd[i4 + c]!;
        od[i4 + c] = orig + (p[4]! - orig) * t;
      }
      od[i4 + 3] = sd[i4 + 3]!;
    }
  }
  tick(job, 1);
  return out;
}
