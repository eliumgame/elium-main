/**
 * Netteté : masque flou (unsharp mask) et netteté simple. L'alpha est conservé.
 * Pur (aucun DOM) ; annulable via `Job`.
 */
import { createPixmap, tick, type Job, type Pixmap } from "../engine/pixmap";
import { gaussianBlur } from "./blur";

/**
 * Masque flou : sortie = original + (original − flou) × amount/100, pour les canaux dont l'écart
 * avec le flou atteint `threshold` (0..255). `radius` est l'écart-type du flou, en pixels.
 */
export function unsharpMask(
  src: Pixmap,
  params: { amount: number; radius: number; threshold?: number },
  job?: Job,
): Pixmap {
  const amount = params.amount / 100;
  const threshold = Math.max(0, params.threshold ?? 0);
  const blurred = gaussianBlur(src, { radius: params.radius }, job);
  const out = createPixmap(src.width, src.height);
  const sd = src.data;
  const bd = blurred.data;
  const od = out.data;
  const h = src.height;
  const rowLen = src.width * 4;
  for (let y = 0; y < h; y++) {
    if ((y & 63) === 0) tick(job, y / h);
    const end = (y + 1) * rowLen;
    for (let i = y * rowLen; i < end; i += 4) {
      for (let c = 0; c < 3; c++) {
        const s = sd[i + c]!;
        const diff = s - bd[i + c]!;
        od[i + c] = Math.abs(diff) >= threshold ? s + diff * amount : s;
      }
      od[i + 3] = sd[i + 3]!;
    }
  }
  tick(job, 1);
  return out;
}

/** Netteté simple : masque flou de rayon 1, sans seuil. `amount` en pourcentage (100 = standard). */
export function sharpen(src: Pixmap, params: { amount: number }, job?: Job): Pixmap {
  return unsharpMask(src, { amount: params.amount, radius: 1, threshold: 0 }, job);
}
