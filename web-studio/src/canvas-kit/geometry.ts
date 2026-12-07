/**
 * canvas-kit — géométrie pure partagée par Présentations et Elium Studio.
 * Aucune dépendance au DOM ni à React : tout est testable sous Node.
 * Les unités sont celles de l'appelant (% pour une diapositive, px pour une page Studio).
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const round1 = (v: number) => Math.round(v * 10) / 10;

/** Deux rectangles se recouvrent-ils (bords qui se touchent = non) ? */
export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Rectangle normalisé (largeur/hauteur positives) — un lasso peut se tracer vers le haut/gauche. */
export function normalizeRect(r: Rect): Rect {
  return { x: Math.min(r.x, r.x + r.w), y: Math.min(r.y, r.y + r.h), w: Math.abs(r.w), h: Math.abs(r.h) };
}

/** Plus petit rectangle contenant tous les rectangles (undefined si la liste est vide). */
export function unionRect(rects: Rect[]): Rect | undefined {
  if (!rects.length) return undefined;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Rectangle englobant d'un rectangle pivoté de `deg` degrés autour de son centre. */
export function rotatedBounds(r: Rect, deg: number): Rect {
  if (!deg || deg % 360 === 0) return { ...r };
  const a = (deg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(a));
  const sin = Math.abs(Math.sin(a));
  const w = r.w * cos + r.h * sin;
  const h = r.w * sin + r.h * cos;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** Angle (degrés, 0 = haut) du centre vers le pointeur, aimanté par pas de `step` degrés si `snap`. */
export function rotationFromPointer(cx: number, cy: number, px: number, py: number, snap: boolean, step = 15): number {
  let ang = (Math.atan2(py - cy, px - cx) * 180) / Math.PI + 90;
  if (snap) ang = Math.round(ang / step) * step;
  ang = ((((ang + 180) % 360) + 360) % 360) - 180; // −180…180
  return Math.round(ang);
}

export type HandleMode = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export interface ResizeBounds {
  /** Limites de la zone de travail dans l'unité de l'appelant (défaut : 0…100). */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Taille minimale d'un objet (défaut : 3). */
  minSize: number;
}
export const PERCENT_BOUNDS: ResizeBounds = { minX: 0, minY: 0, maxX: 100, maxY: 100, minSize: 3 };

/**
 * Redimensionnement par poignée. `dx`/`dy` : déplacement du pointeur dans l'unité de l'appelant.
 * Les poignées d'angle avec `proportional` conservent le rapport largeur/hauteur (Maj).
 */
export function resizeRect(
  o: Rect,
  mode: HandleMode | string,
  dx: number,
  dy: number,
  proportional: boolean,
  bounds: ResizeBounds = PERCENT_BOUNDS,
  round: (v: number) => number = round1,
): Rect {
  let { x, y, w, h } = o;
  const { minX, minY, maxX, maxY, minSize } = bounds;
  if (mode.includes("e")) w = clamp(o.w + dx, minSize, maxX - o.x);
  if (mode.includes("s")) h = clamp(o.h + dy, minSize, maxY - o.y);
  if (mode.includes("w")) {
    const nx = clamp(o.x + dx, minX, o.x + o.w - minSize);
    w = o.w + (o.x - nx);
    x = nx;
  }
  if (mode.includes("n")) {
    const ny = clamp(o.y + dy, minY, o.y + o.h - minSize);
    h = o.h + (o.y - ny);
    y = ny;
  }
  const corner = mode.length === 2;
  if (proportional && corner && o.w > 0 && o.h > 0) {
    const ratio = o.w / o.h;
    const nh = w / ratio;
    if (mode.includes("n")) y = o.y + o.h - nh;
    h = nh;
  }
  return { x: round(x), y: round(y), w: round(w), h: round(h) };
}

export type AlignMode = "left" | "centerX" | "right" | "top" | "centerY" | "bottom";

/** Alignement sur le cadre de la sélection (ou sur `frame` — la page — si fourni). Renvoie les nouveaux x/y par indice. */
export function alignRects(rects: Rect[], mode: AlignMode, frame?: Rect): Array<{ x: number; y: number }> {
  const box = frame ?? unionRect(rects);
  if (!box) return [];
  return rects.map((r) => {
    switch (mode) {
      case "left":
        return { x: box.x, y: r.y };
      case "centerX":
        return { x: box.x + (box.w - r.w) / 2, y: r.y };
      case "right":
        return { x: box.x + box.w - r.w, y: r.y };
      case "top":
        return { x: r.x, y: box.y };
      case "centerY":
        return { x: r.x, y: box.y + (box.h - r.h) / 2 };
      case "bottom":
        return { x: r.x, y: box.y + box.h - r.h };
    }
  });
}

/** Répartition régulière (écarts égaux) le long d'un axe ; moins de 3 objets : inchangé. */
export function distributeRects(rects: Rect[], axis: "x" | "y"): Array<{ x: number; y: number }> {
  const out = rects.map((r) => ({ x: r.x, y: r.y }));
  if (rects.length < 3) return out;
  const size = axis === "x" ? "w" : "h";
  const order = rects.map((_, i) => i).sort((a, b) => rects[a]![axis] - rects[b]![axis]);
  const first = rects[order[0]!]!;
  const last = rects[order[order.length - 1]!]!;
  const total = last[axis] + last[size] - first[axis];
  const used = order.reduce((s, i) => s + rects[i]![size], 0);
  const gap = (total - used) / (order.length - 1);
  let cursor = first[axis];
  for (const i of order) {
    out[i]![axis] = cursor;
    cursor += rects[i]![size] + gap;
  }
  return out;
}

/** Rotation d'un point autour d'un centre (degrés, sens horaire à l'écran). */
export function rotatePoint(px: number, py: number, cx: number, cy: number, deg: number): { x: number; y: number } {
  const a = (deg * Math.PI) / 180;
  const dx = px - cx;
  const dy = py - cy;
  return { x: cx + dx * Math.cos(a) - dy * Math.sin(a), y: cy + dx * Math.sin(a) + dy * Math.cos(a) };
}

/** Le point est-il dans le rectangle pivoté ? (test de sélection au clic) */
export function pointInRotatedRect(px: number, py: number, r: Rect, deg: number): boolean {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const p = rotatePoint(px, py, cx, cy, -deg);
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}
