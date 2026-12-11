/**
 * Géométrie pure de la scène : zoom/pan, boîtes de sélection, redimensionnement d'un nœud pivoté.
 * Aucune dépendance React : testable seul. Coordonnées de page en px CSS ; le zoom n'est qu'un facteur
 * d'affichage (transformation CSS de la scène), jamais appliqué aux coordonnées du modèle.
 */
import {
  resizeRect,
  rotatePoint,
  rotatedBounds,
  unionRect,
  type HandleMode,
  type Rect,
  type ResizeBounds,
} from "../../canvas-kit/geometry";

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;
export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

export interface View {
  zoom: number;
  /** Position (px écran) de l'origine de la page dans la zone de travail. */
  x: number;
  y: number;
}

/** Zoom qui fait tenir la page dans la zone (avec marge), page centrée. */
export function fitView(area: { w: number; h: number }, page: { w: number; h: number }, margin = 48): View {
  const zoom = clampZoom(Math.min((area.w - margin * 2) / page.w, (area.h - margin * 2) / page.h));
  return { zoom, x: (area.w - page.w * zoom) / 2, y: (area.h - page.h * zoom) / 2 };
}

/** Zoom autour d'un point de l'écran : le point de la page sous le pointeur ne bouge pas. */
export function zoomAt(v: View, factorOrZoom: number, at: { x: number; y: number }, absolute = false): View {
  const zoom = clampZoom(absolute ? factorOrZoom : v.zoom * factorOrZoom);
  const px = (at.x - v.x) / v.zoom;
  const py = (at.y - v.y) / v.zoom;
  return { zoom, x: at.x - px * zoom, y: at.y - py * zoom };
}

export const screenToPage = (v: View, sx: number, sy: number) => ({ x: (sx - v.x) / v.zoom, y: (sy - v.y) / v.zoom });

/** Boîte englobante (axes) d'un nœud, rotation comprise. */
export const nodeBounds = (n: Rect & { rotation?: number }): Rect =>
  rotatedBounds({ x: n.x, y: n.y, w: n.w, h: n.h }, n.rotation ?? 0);

/** Boîte englobante d'une sélection. */
export function selectionBounds(nodes: Array<Rect & { rotation?: number }>): Rect | undefined {
  return unionRect(nodes.map(nodeBounds));
}

export const HANDLES: HandleMode[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

/** Position d'une poignée dans le repère local (non pivoté) de la boîte. */
export function handleLocal(r: Rect, mode: HandleMode): { x: number; y: number } {
  const cx = mode.includes("w") ? r.x : mode.includes("e") ? r.x + r.w : r.x + r.w / 2;
  const cy = mode.includes("n") ? r.y : mode.includes("s") ? r.y + r.h : r.y + r.h / 2;
  return { x: cx, y: cy };
}

const OPPOSITE: Record<HandleMode, HandleMode> = {
  nw: "se",
  n: "s",
  ne: "sw",
  e: "w",
  se: "nw",
  s: "n",
  sw: "ne",
  w: "e",
};

/**
 * Redimensionne un nœud éventuellement pivoté par une poignée : le delta écran est ramené dans le repère du
 * nœud, la boîte est recalculée, puis recalée pour que le point OPPOSÉ à la poignée reste fixe dans la page.
 */
export function resizeNodeRect(
  start: Rect,
  rotation: number,
  mode: HandleMode,
  dx: number,
  dy: number,
  proportional: boolean,
  minSize = 4,
): Rect {
  const rad = (-rotation * Math.PI) / 180;
  const ldx = dx * Math.cos(rad) - dy * Math.sin(rad);
  const ldy = dx * Math.sin(rad) + dy * Math.cos(rad);
  const huge: ResizeBounds = { minX: -1e9, minY: -1e9, maxX: 1e9, maxY: 1e9, minSize };
  const next = resizeRect(start, mode, ldx, ldy, proportional, huge, (v) => Math.round(v * 100) / 100);
  if (!rotation) return next;
  const opp = OPPOSITE[mode];
  const c0 = { x: start.x + start.w / 2, y: start.y + start.h / 2 };
  const c1 = { x: next.x + next.w / 2, y: next.y + next.h / 2 };
  const a0 = handleLocal(start, opp);
  const a1 = handleLocal(next, opp);
  const w0 = rotatePoint(a0.x, a0.y, c0.x, c0.y, rotation);
  const w1 = rotatePoint(a1.x, a1.y, c1.x, c1.y, rotation);
  return { ...next, x: next.x + (w0.x - w1.x), y: next.y + (w0.y - w1.y) };
}

/** Curseur CSS d'une poignée selon la rotation du nœud (la poignée tourne avec lui). */
export function handleCursor(mode: HandleMode, rotation: number): string {
  const base: Record<HandleMode, number> = { n: 0, ne: 45, e: 90, se: 135, s: 180, sw: 225, w: 270, nw: 315 };
  const a = (((base[mode] + rotation) % 180) + 180) % 180;
  const idx = Math.round(a / 45) % 4;
  return ["ns-resize", "nesw-resize", "ew-resize", "nwse-resize"][idx]!;
}

/** Pas « lisible » d'une règle selon le zoom (en unités de la règle). */
export function rulerStep(zoom: number, unitPx: number): number {
  const target = 60 / (zoom * unitPx); // ~60 px écran entre deux graduations principales
  const pow = Math.pow(10, Math.floor(Math.log10(target)));
  for (const m of [1, 2, 5, 10]) if (m * pow >= target) return m * pow;
  return 10 * pow;
}
