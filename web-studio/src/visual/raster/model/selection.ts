/**
 * Sélection : un masque 8 bits pleine taille (0 = hors sélection, 255 = dans la sélection, valeurs intermédiaires =
 * contour progressif). Les outils (rectangle, ellipse, lasso, baguette) produisent un masque, `combineSelection`
 * l'ajoute, le soustrait ou l'intersecte à la sélection courante. Pur : aucun DOM.
 */
import type { Pixmap, Rect } from "../engine/pixmap";
import { intersectRect } from "./tiles";

export type SelectionMode = "replace" | "add" | "subtract" | "intersect";

export interface Selection {
  width: number;
  height: number;
  /** width × height octets. */
  mask: Uint8Array;
}

export const emptySelection = (width: number, height: number): Selection => ({
  width,
  height,
  mask: new Uint8Array(width * height),
});

export const selectAll = (width: number, height: number): Selection => ({
  width,
  height,
  mask: new Uint8Array(width * height).fill(255),
});

export function selectionBounds(s: Selection): Rect | null {
  let x0 = s.width;
  let y0 = s.height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < s.height; y++) {
    const row = y * s.width;
    for (let x = 0; x < s.width; x++)
      if (s.mask[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

export const isEmptySelection = (s: Selection | undefined): boolean => !s || selectionBounds(s) === null;

export const selectionAt = (s: Selection, x: number, y: number): number =>
  x < 0 || y < 0 || x >= s.width || y >= s.height ? 0 : s.mask[y * s.width + x]!;

// --- Formes ---------------------------------------------------------------------------------------

export function selectRect(width: number, height: number, r: Rect): Selection {
  const s = emptySelection(width, height);
  const c = intersectRect(
    { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) },
    { x: 0, y: 0, w: width, h: height },
  );
  if (!c) return s;
  for (let y = c.y; y < c.y + c.h; y++) s.mask.fill(255, y * width + c.x, y * width + c.x + c.w);
  return s;
}

/** Ellipse inscrite dans `r`, bord anti-aliasé (couverture approchée par 4×4 sous-échantillons). */
export function selectEllipse(width: number, height: number, r: Rect): Selection {
  const s = emptySelection(width, height);
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const rx = r.w / 2;
  const ry = r.h / 2;
  if (rx <= 0 || ry <= 0) return s;
  const x0 = Math.max(0, Math.floor(r.x));
  const x1 = Math.min(width - 1, Math.ceil(r.x + r.w));
  const y0 = Math.max(0, Math.floor(r.y));
  const y1 = Math.min(height - 1, Math.ceil(r.y + r.h));
  const N = 4;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      let hit = 0;
      for (let sy = 0; sy < N; sy++)
        for (let sx = 0; sx < N; sx++) {
          const dx = (x + (sx + 0.5) / N - cx) / rx;
          const dy = (y + (sy + 0.5) / N - cy) / ry;
          if (dx * dx + dy * dy <= 1) hit++;
        }
      s.mask[y * width + x] = Math.round((hit * 255) / (N * N));
    }
  return s;
}

/** Polygone (lasso libre ou polygonal), règle pair-impair, remplissage par balayage de lignes. */
export function selectPolygon(width: number, height: number, pts: Array<{ x: number; y: number }>): Selection {
  const s = emptySelection(width, height);
  if (pts.length < 3) return s;
  const minY = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.y))));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(...pts.map((p) => p.y))));
  for (let y = minY; y <= maxY; y++) {
    const yc = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      if ((a.y <= yc && b.y > yc) || (b.y <= yc && a.y > yc)) xs.push(a.x + ((yc - a.y) / (b.y - a.y)) * (b.x - a.x));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.round(xs[k]!));
      const xb = Math.min(width, Math.round(xs[k + 1]!));
      if (xb > xa) s.mask.fill(255, y * width + xa, y * width + xb);
    }
  }
  return s;
}

/**
 * Baguette magique : pixels proches (distance max par canal ≤ tolérance) de la couleur du point de départ.
 * `contiguous` : remplissage 4-connexe par pile (sans récursion) ; sinon toute l'image.
 */
export function selectWand(src: Pixmap, x: number, y: number, tolerance: number, contiguous = true): Selection {
  const { width, height, data } = src;
  const s = emptySelection(width, height);
  if (x < 0 || y < 0 || x >= width || y >= height) return s;
  const o = (y * width + x) * 4;
  const r0 = data[o]!;
  const g0 = data[o + 1]!;
  const b0 = data[o + 2]!;
  const a0 = data[o + 3]!;
  const tol = Math.max(0, Math.min(255, tolerance));
  const match = (i: number) =>
    Math.abs(data[i]! - r0) <= tol &&
    Math.abs(data[i + 1]! - g0) <= tol &&
    Math.abs(data[i + 2]! - b0) <= tol &&
    Math.abs(data[i + 3]! - a0) <= tol;
  if (!contiguous) {
    for (let p = 0; p < width * height; p++) if (match(p * 4)) s.mask[p] = 255;
    return s;
  }
  const stack: number[] = [y * width + x];
  while (stack.length) {
    const p = stack.pop()!;
    if (s.mask[p] || !match(p * 4)) continue;
    // Remplit la ligne vers la gauche et vers la droite, puis empile les lignes voisines.
    const py = Math.floor(p / width);
    let xl = p % width;
    let xr = xl;
    while (xl > 0 && !s.mask[py * width + xl - 1] && match((py * width + xl - 1) * 4)) xl--;
    while (xr < width - 1 && !s.mask[py * width + xr + 1] && match((py * width + xr + 1) * 4)) xr++;
    s.mask.fill(255, py * width + xl, py * width + xr + 1);
    for (const ny of [py - 1, py + 1]) {
      if (ny < 0 || ny >= height) continue;
      for (let xx = xl; xx <= xr; xx++) if (!s.mask[ny * width + xx]) stack.push(ny * width + xx);
    }
  }
  return s;
}

// --- Combinaison et opérations ----------------------------------------------------------------

export function combineSelection(current: Selection | undefined, next: Selection, mode: SelectionMode): Selection {
  if (!current || mode === "replace") return mode === "subtract" ? emptySelection(next.width, next.height) : next;
  const out = emptySelection(next.width, next.height);
  const a = current.mask;
  const b = next.mask;
  for (let i = 0; i < out.mask.length; i++) {
    out.mask[i] =
      mode === "add"
        ? Math.max(a[i]!, b[i]!)
        : mode === "subtract"
          ? Math.round((a[i]! * (255 - b[i]!)) / 255)
          : Math.round((a[i]! * b[i]!) / 255);
  }
  return out;
}

export function invertSelection(s: Selection): Selection {
  const out = emptySelection(s.width, s.height);
  for (let i = 0; i < out.mask.length; i++) out.mask[i] = 255 - s.mask[i]!;
  return out;
}

/** Passe de flou rapide (somme glissante) sur le masque, horizontale puis verticale. */
function boxBlurMask(m: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return m;
  const tmp = new Float32Array(w * h);
  const out = new Uint8Array(w * h);
  const win = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    let sum = 0;
    const row = y * w;
    for (let x = -radius; x <= radius; x++) sum += m[row + Math.min(w - 1, Math.max(0, x))]!;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / win;
      sum += m[row + Math.min(w - 1, x + radius + 1)]! - m[row + Math.max(0, x - radius)]!;
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]!;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = Math.round(sum / win);
      sum += tmp[Math.min(h - 1, y + radius + 1) * w + x]! - tmp[Math.max(0, y - radius) * w + x]!;
    }
  }
  return out;
}

/** Contour progressif : flou du masque (3 passes de boîte ≈ gaussienne), rayon en pixels. */
export function featherSelection(s: Selection, radius: number): Selection {
  const r = Math.round(radius / 2);
  let m: Uint8Array = s.mask;
  if (r >= 1) for (let i = 0; i < 3; i++) m = boxBlurMask(m, s.width, s.height, r);
  return { width: s.width, height: s.height, mask: m === s.mask ? new Uint8Array(m) : m };
}

/** Dilate (+) ou contracte (−) de `px` pixels (élément structurant carré, séparable : max/min glissants). */
export function growSelection(s: Selection, px: number): Selection {
  const n = Math.round(Math.abs(px));
  if (!n) return { ...s, mask: new Uint8Array(s.mask) };
  const grow = px > 0;
  const { width: w, height: h } = s;
  const pass = (src: Uint8Array, horizontal: boolean): Uint8Array => {
    const out = new Uint8Array(w * h);
    const len = horizontal ? w : h;
    const lines = horizontal ? h : w;
    for (let l = 0; l < lines; l++)
      for (let i = 0; i < len; i++) {
        let v = grow ? 0 : 255;
        const lo = Math.max(0, i - n);
        const hi = Math.min(len - 1, i + n);
        for (let k = lo; k <= hi; k++) {
          const val = src[horizontal ? l * w + k : k * w + l]!;
          v = grow ? Math.max(v, val) : Math.min(v, val);
        }
        // Hors du document : un bord contracte seulement si le pixel de bord est lui-même hors sélection.
        out[horizontal ? l * w + i : i * w + l] = v;
      }
    return out;
  };
  return { width: w, height: h, mask: pass(pass(s.mask, true), false) };
}

/** Lisse les contours : flou puis seuillage à 50 %. */
export function smoothSelection(s: Selection, radius: number): Selection {
  const blurred = boxBlurMask(
    boxBlurMask(s.mask, s.width, s.height, Math.max(1, Math.round(radius))),
    s.width,
    s.height,
    Math.max(1, Math.round(radius)),
  );
  const out = new Uint8Array(blurred.length);
  for (let i = 0; i < out.length; i++) out[i] = blurred[i]! >= 128 ? 255 : 0;
  return { width: s.width, height: s.height, mask: out };
}

/** Contour (« fourmis ») : pixels sélectionnés ayant au moins un voisin 4-connexe non sélectionné. Pour l'affichage. */
export function selectionOutline(s: Selection, rect?: Rect): Array<[number, number]> {
  const r = intersectRect(rect ?? { x: 0, y: 0, w: s.width, h: s.height }, { x: 0, y: 0, w: s.width, h: s.height });
  const pts: Array<[number, number]> = [];
  if (!r) return pts;
  const on = (x: number, y: number) => selectionAt(s, x, y) >= 128;
  for (let y = r.y; y < r.y + r.h; y++)
    for (let x = r.x; x < r.x + r.w; x++)
      if (on(x, y) && (!on(x - 1, y) || !on(x + 1, y) || !on(x, y - 1) || !on(x, y + 1))) pts.push([x, y]);
  return pts;
}
