/**
 * canvas-kit — aimantation (guides magnétiques) vers les bords/centres de la page,
 * des autres objets et d'une grille. Pur : renvoie la position corrigée + les guides à tracer.
 */
import type { Rect } from "./geometry";

export interface SnapGuide {
  /** Guide vertical à cette abscisse. */
  x?: number;
  /** Guide horizontal à cette ordonnée. */
  y?: number;
}

export interface SnapOptions {
  /** Distance d'aimantation (même unité que les rectangles). */
  threshold: number;
  /** Cadre de la page : bords et centre servent de cibles. */
  frame?: Rect;
  /** Autres objets : bords et centres servent de cibles. */
  others?: Rect[];
  /** Pas de grille (0/absent = pas de grille). */
  grid?: number;
}

export interface SnapResult {
  x: number;
  y: number;
  guides: SnapGuide[];
}

function targetsFor(axis: "x" | "y", opts: SnapOptions): number[] {
  const t: number[] = [];
  const add = (r: Rect) => {
    const [a, s] = axis === "x" ? [r.x, r.w] : [r.y, r.h];
    t.push(a, a + s / 2, a + s);
  };
  if (opts.frame) add(opts.frame);
  for (const o of opts.others ?? []) add(o);
  return t;
}

/** Meilleure correction sur un axe : bord/centre/bord opposé de l'objet comparés aux cibles. */
function bestAxis(pos: number, size: number, targets: number[], threshold: number) {
  let best: { delta: number; guide: number } | null = null;
  for (const anchor of [0, size / 2, size]) {
    for (const t of targets) {
      const delta = t - (pos + anchor);
      if (Math.abs(delta) <= threshold && (!best || Math.abs(delta) < Math.abs(best.delta))) best = { delta, guide: t };
    }
  }
  return best;
}

/** Aimante `r` (position proposée) ; la grille ne s'applique que si aucun guide d'objet ne capte l'axe. */
export function snapRect(r: Rect, opts: SnapOptions): SnapResult {
  const guides: SnapGuide[] = [];
  let x = r.x;
  let y = r.y;
  const bx = bestAxis(r.x, r.w, targetsFor("x", opts), opts.threshold);
  if (bx) {
    x = r.x + bx.delta;
    guides.push({ x: bx.guide });
  } else if (opts.grid && opts.grid > 0) {
    x = Math.round(r.x / opts.grid) * opts.grid;
  }
  const by = bestAxis(r.y, r.h, targetsFor("y", opts), opts.threshold);
  if (by) {
    y = r.y + by.delta;
    guides.push({ y: by.guide });
  } else if (opts.grid && opts.grid > 0) {
    y = Math.round(r.y / opts.grid) * opts.grid;
  }
  return { x, y, guides };
}
