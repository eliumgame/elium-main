/**
 * Outils de remplissage : pot de peinture, dégradé, formes d'annotation (rectangle, ellipse, ligne, flèche),
 * remplissage de la sélection. Chacun = UNE entrée d'historique, borné par la sélection, sans DOM.
 */
import type { RasterSession } from "../engine/session";
import { createPixmap, type Rect } from "../engine/pixmap";
import { intersectRect } from "../model/tiles";
import {
  selectWand,
  selectionAt,
  selectionBounds,
  combineSelection,
  type Selection,
  type SelectionMode,
} from "../model/selection";

export type Color = [number, number, number];

/** Compose `color` à l'opacité `a` (0..1) sur le pixel RGBA `p[i..]` (non prémultiplié). */
function over(p: Uint8ClampedArray, i: number, color: Color, a: number): void {
  if (a <= 0) return;
  const oa = p[i + 3]! / 255;
  const ra = a + oa * (1 - a);
  if (ra <= 0) return;
  p[i] = (color[0] * a + p[i]! * oa * (1 - a)) / ra;
  p[i + 1] = (color[1] * a + p[i + 1]! * oa * (1 - a)) / ra;
  p[i + 2] = (color[2] * a + p[i + 2]! * oa * (1 - a)) / ra;
  p[i + 3] = ra * 255;
}

/**
 * Applique `coverage(x, y)` (0..1, coordonnées de calque) sur un rectangle du calque : couleur + sélection + opacité,
 * en une seule entrée d'historique. `colorAt` permet un dégradé.
 */
export function paintRegion(
  session: RasterSession,
  layerId: string,
  rect: Rect,
  label: string,
  coverage: (x: number, y: number) => number,
  colorAt: (x: number, y: number) => Color,
  opacity = 1,
): Rect | null {
  const grid = session.gridOf(layerId);
  const off = session.layer(layerId)?.offset ?? { x: 0, y: 0 };
  const area = intersectRect(rect, { x: 0, y: 0, w: grid.width, h: grid.height });
  if (!area) return null;
  const sel = session.selection;
  const tx = session.history.begin(label);
  tx.touch(grid, area);
  for (const key of grid.keysInRect(area)) {
    const tr = grid.tileRect(key);
    const c = intersectRect(tr, area)!;
    const tile = grid.tileForWrite(key);
    for (let y = c.y; y < c.y + c.h; y++)
      for (let x = c.x; x < c.x + c.w; x++) {
        let a = coverage(x, y) * opacity;
        if (sel) a *= selectionAt(sel, x + off.x, y + off.y) / 255;
        if (a > 0) over(tile, ((y - tr.y) * tr.w + (x - tr.x)) * 4, colorAt(x, y), Math.min(1, a));
      }
  }
  grid.markRectDirty(area);
  tx.commit();
  const docArea = { x: area.x + off.x, y: area.y + off.y, w: area.w, h: area.h };
  session.pixelsChanged(docArea);
  return docArea;
}

/** Remplit la sélection (ou tout le calque s'il n'y en a pas) d'une couleur. */
export function fillSelection(
  session: RasterSession,
  layerId: string,
  color: Color,
  opacity = 1,
  label = "Remplir",
): Rect | null {
  const off = session.layer(layerId)?.offset ?? { x: 0, y: 0 };
  const sel = session.selection;
  const b = sel ? selectionBounds(sel) : { x: 0, y: 0, w: session.doc.width, h: session.doc.height };
  if (!b) return null;
  return paintRegion(
    session,
    layerId,
    { x: b.x - off.x, y: b.y - off.y, w: b.w, h: b.h },
    label,
    () => 1,
    () => color,
    opacity,
  );
}

/** Pot de peinture : colorie les pixels proches de celui cliqué (contigus ou non), dans la sélection. */
export function bucketFill(
  session: RasterSession,
  layerId: string,
  x: number,
  y: number,
  color: Color,
  opts: { tolerance: number; contiguous: boolean; opacity: number; sampleAll?: boolean },
): Rect | null {
  const off = session.layer(layerId)?.offset ?? { x: 0, y: 0 };
  const lx = Math.floor(x) - off.x;
  const ly = Math.floor(y) - off.y;
  const grid = session.gridOf(layerId);
  if (lx < 0 || ly < 0 || lx >= grid.width || ly >= grid.height) return null;
  const src = opts.sampleAll
    ? session.compose({ x: -off.x, y: -off.y, w: grid.width, h: grid.height })
    : grid.toPixmap();
  const region = selectWand(src, lx, ly, opts.tolerance, opts.contiguous);
  const b = selectionBounds(region);
  if (!b) return null;
  return paintRegion(
    session,
    layerId,
    b,
    "Pot de peinture",
    (px, py) => region.mask[py * region.width + px]! / 255,
    () => color,
    opts.opacity,
  );
}

export interface GradientOptions {
  type: "linear" | "radial";
  from: { x: number; y: number };
  to: { x: number; y: number };
  color1: Color;
  color2: Color;
  /** Opacité de départ / d'arrivée (dégradé vers transparent possible). */
  alpha1?: number;
  alpha2?: number;
  opacity?: number;
}

export function gradientFill(session: RasterSession, layerId: string, o: GradientOptions): Rect | null {
  const off = session.layer(layerId)?.offset ?? { x: 0, y: 0 };
  const ax = o.from.x - off.x;
  const ay = o.from.y - off.y;
  const bx = o.to.x - off.x;
  const by = o.to.y - off.y;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy || 1;
  const a1 = o.alpha1 ?? 1;
  const a2 = o.alpha2 ?? 1;
  const tAt = (x: number, y: number) => {
    const t =
      o.type === "linear"
        ? ((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / len2
        : Math.hypot(x + 0.5 - ax, y + 0.5 - ay) / Math.sqrt(len2);
    return Math.min(1, Math.max(0, t));
  };
  const sel = session.selection;
  const b = sel ? selectionBounds(sel) : session.bounds;
  if (!b) return null;
  return paintRegion(
    session,
    layerId,
    { x: b.x - off.x, y: b.y - off.y, w: b.w, h: b.h },
    "Dégradé",
    (x, y) => {
      const t = tAt(x, y);
      return a1 + (a2 - a1) * t;
    },
    (x, y) => {
      const t = tAt(x, y);
      return [
        o.color1[0] + (o.color2[0] - o.color1[0]) * t,
        o.color1[1] + (o.color2[1] - o.color1[1]) * t,
        o.color1[2] + (o.color2[2] - o.color1[2]) * t,
      ];
    },
    o.opacity ?? 1,
  );
}

// --- Formes d'annotation --------------------------------------------------------------------------------

export interface ShapeOptions {
  kind: "rect" | "ellipse" | "line" | "arrow" | "highlight";
  from: { x: number; y: number };
  to: { x: number; y: number };
  color: Color;
  /** Épaisseur du trait (px). */
  stroke: number;
  /** Remplissage (rect, ellipse). */
  fill?: boolean;
  /** Opacité globale (le surligneur utilise ~0,35). */
  opacity?: number;
}

const distSeg = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

/** Dessine une forme (anti-aliasée) sur le calque : rectangle, ellipse, ligne, flèche, surlignage. */
export function drawShape(session: RasterSession, layerId: string, o: ShapeOptions): Rect | null {
  const off = session.layer(layerId)?.offset ?? { x: 0, y: 0 };
  const ax = o.from.x - off.x;
  const ay = o.from.y - off.y;
  const bx = o.to.x - off.x;
  const by = o.to.y - off.y;
  const half = Math.max(0.5, o.stroke / 2);
  const x0 = Math.min(ax, bx);
  const y0 = Math.min(ay, by);
  const x1 = Math.max(ax, bx);
  const y1 = Math.max(ay, by);
  const pad = Math.ceil(half + (o.kind === "arrow" ? o.stroke * 6 : 2));
  const bounds: Rect = {
    x: Math.floor(x0 - pad),
    y: Math.floor(y0 - pad),
    w: Math.ceil(x1 - x0 + pad * 2),
    h: Math.ceil(y1 - y0 + pad * 2),
  };
  const edge = (d: number) => Math.min(1, Math.max(0, 0.5 - d)); // couverture d'un pixel à distance signée d du bord
  let cov: (x: number, y: number) => number;
  switch (o.kind) {
    case "line":
      cov = (x, y) => edge(distSeg(x + 0.5, y + 0.5, ax, ay, bx, by) - half);
      break;
    case "arrow": {
      const ang = Math.atan2(by - ay, bx - ax);
      const head = Math.max(10, o.stroke * 4.5);
      const hx1 = bx - head * Math.cos(ang - 0.45);
      const hy1 = by - head * Math.sin(ang - 0.45);
      const hx2 = bx - head * Math.cos(ang + 0.45);
      const hy2 = by - head * Math.sin(ang + 0.45);
      cov = (x, y) => {
        const px = x + 0.5;
        const py = y + 0.5;
        return Math.max(
          edge(distSeg(px, py, ax, ay, bx, by) - half),
          edge(distSeg(px, py, bx, by, hx1, hy1) - half),
          edge(distSeg(px, py, bx, by, hx2, hy2) - half),
        );
      };
      break;
    }
    case "ellipse": {
      const cx = (ax + bx) / 2;
      const cy = (ay + by) / 2;
      const rx = Math.max(0.5, (x1 - x0) / 2);
      const ry = Math.max(0.5, (y1 - y0) / 2);
      cov = (x, y) => {
        const nx = (x + 0.5 - cx) / rx;
        const ny = (y + 0.5 - cy) / ry;
        const rr = Math.hypot(nx, ny);
        const d = (rr - 1) * Math.min(rx, ry); // distance approchée au contour
        return o.fill ? edge(d) : edge(Math.abs(d) - half);
      };
      break;
    }
    case "highlight":
    case "rect":
    default:
      cov = (x, y) => {
        const px = x + 0.5;
        const py = y + 0.5;
        const dx = Math.max(x0 - px, 0, px - x1);
        const dy = Math.max(y0 - py, 0, py - y1);
        const outside = Math.hypot(dx, dy);
        const inside = Math.min(px - x0, x1 - px, py - y0, y1 - py);
        if (o.fill || o.kind === "highlight") return edge(outside > 0 ? outside : -inside);
        const d = outside > 0 ? outside : -inside; // distance signée au bord du rectangle
        return edge(Math.abs(d) - half);
      };
  }
  const opacity = o.kind === "highlight" ? (o.opacity ?? 0.35) : (o.opacity ?? 1);
  return paintRegion(
    session,
    layerId,
    bounds,
    o.kind === "highlight" ? "Surlignage" : "Forme",
    cov,
    () => o.color,
    opacity,
  );
}

/** Remplace la sélection par une forme (ou l'ajoute, la soustrait, l'intersecte) : un seul pas d'historique. */
export function applySelection(
  session: RasterSession,
  next: Selection,
  mode: SelectionMode,
  label = "Sélection",
): void {
  session.setSelection(combineSelection(session.selection, next, mode), label);
}

export { createPixmap };
