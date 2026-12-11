/**
 * Pinceau, gomme, tampon de clonage et correcteur : un seul moteur de « traces » (BrushStroke).
 *
 *  - Les empreintes (dabs) sont posées le long du tracé à intervalle `spacing × taille` ;
 *  - `flow` s'accumule à chaque empreinte, `opacity` plafonne l'effet TOTAL du trait (comme Photoshop) :
 *    la couverture du trait est suivie par pixel, le résultat est toujours recalculé depuis l'original du trait ;
 *  - le trait respecte la sélection (masque 8 bits) ;
 *  - tout le geste est UNE entrée d'historique, qui ne stocke que les tuiles touchées.
 * Pur : aucun DOM, aucune allocation par pixel.
 */
import type { RasterSession } from "../engine/session";
import { createPixmap, type Pixmap, type Rect } from "../engine/pixmap";
import { TILE, TileGrid, intersectRect, unionRects } from "../model/tiles";
import type { TileTransaction } from "../model/history";
import { selectionAt } from "../model/selection";

export interface BrushOptions {
  /** Diamètre en pixels. */
  size: number;
  /** 0 = bord très doux, 1 = bord net. */
  hardness: number;
  /** Plafond d'effet du trait entier, 0..1. */
  opacity: number;
  /** Quantité déposée par empreinte, 0..1. */
  flow: number;
  /** Écart entre empreintes, en fraction du diamètre (0.01..1). */
  spacing: number;
  color: [number, number, number];
  mode: "paint" | "erase";
  /** Peindre le calque ou son masque (noir = cacher, blanc = révéler). */
  target?: "layer" | "mask";
  /** Valeur peinte sur un masque (0 ou 255). */
  maskValue?: number;
}

export const DEFAULT_BRUSH: BrushOptions = {
  size: 24,
  hardness: 0.8,
  opacity: 1,
  flow: 1,
  spacing: 0.15,
  color: [0, 0, 0],
  mode: "paint",
};

/** Fournit les pixels sources d'une empreinte de clonage (rectangle en coordonnées de calque). */
export type SourceProvider = (dab: Rect) => Pixmap;

export interface StrokeExtras {
  /** Clonage : couleur lue ailleurs au lieu de `color`. */
  source?: SourceProvider;
  /** Correcteur : recale la moyenne des couleurs sources sur celle du voisinage de destination. */
  heal?: boolean;
}

interface Touched {
  orig: Uint8ClampedArray;
  cov: Float32Array;
}

export class BrushStroke {
  private readonly grid: TileGrid;
  private readonly tx: TileTransaction;
  private readonly touched = new Map<number, Touched>();
  private readonly off: { x: number; y: number };
  private readonly opts: BrushOptions;
  private dirty: Rect | null = null;
  private last: { x: number; y: number } | null = null;
  private carry = 0;
  private ended = false;

  constructor(
    private readonly session: RasterSession,
    layerId: string,
    opts: Partial<BrushOptions> = {},
    private readonly extras: StrokeExtras = {},
    label?: string,
  ) {
    this.opts = { ...DEFAULT_BRUSH, ...opts };
    const toMask = this.opts.target === "mask";
    const g = toMask ? session.masks.get(layerId) : session.gridOf(layerId);
    if (!g) throw new Error("Ce calque n'a pas de masque.");
    this.grid = g;
    this.off = toMask ? { x: 0, y: 0 } : (session.layer(layerId)?.offset ?? { x: 0, y: 0 });
    this.tx = session.history.begin(
      label ??
        (this.opts.mode === "erase" ? "Gomme" : extras.source ? (extras.heal ? "Correcteur" : "Tampon") : "Pinceau"),
    );
  }

  /** Premier point du trait (coordonnées document). */
  begin(x: number, y: number, pressure = 1): Rect | null {
    this.last = { x, y };
    this.carry = 0;
    return this.flush(this.stamp(x, y, pressure));
  }

  /** Point suivant : pose les empreintes intermédiaires. Renvoie la zone modifiée (pour recomposer). */
  move(x: number, y: number, pressure = 1): Rect | null {
    if (!this.last) return this.begin(x, y, pressure);
    const step = Math.max(1, this.opts.size * Math.min(1, Math.max(0.01, this.opts.spacing)));
    let dx = x - this.last.x;
    let dy = y - this.last.y;
    const dist = Math.hypot(dx, dy);
    if (dist === 0) return null;
    dx /= dist;
    dy /= dist;
    let area: Rect | null = null;
    let pos = step - this.carry;
    while (pos <= dist) {
      area = unionRects(area, this.stamp(this.last.x + dx * pos, this.last.y + dy * pos, pressure));
      pos += step;
    }
    this.carry = dist - (pos - step);
    this.last = { x, y };
    return this.flush(area);
  }

  private flush(area: Rect | null): Rect | null {
    if (area) {
      this.dirty = unionRects(this.dirty, area);
      this.session.pixelsChanged(this.target(area));
    }
    return area;
  }

  /** Zone de COMPOSITION concernée (le masque ou le calque décalé : on repasse en coordonnées document). */
  private target(area: Rect): Rect {
    return { x: area.x + this.off.x, y: area.y + this.off.y, w: area.w, h: area.h };
  }

  /** Pose une empreinte centrée sur (x, y) document ; renvoie la zone touchée (coordonnées de calque). */
  private stamp(docX: number, docY: number, pressure: number): Rect | null {
    const o = this.opts;
    const cx = docX - this.off.x;
    const cy = docY - this.off.y;
    const radius = Math.max(0.5, o.size / 2);
    const bbox = intersectRect(
      {
        x: Math.floor(cx - radius - 1),
        y: Math.floor(cy - radius - 1),
        w: Math.ceil(radius * 2 + 3),
        h: Math.ceil(radius * 2 + 3),
      },
      { x: 0, y: 0, w: this.grid.width, h: this.grid.height },
    );
    if (!bbox) return null;
    const hard = Math.min(0.999, Math.max(0, o.hardness));
    const edge = Math.min(hard, 1 - 1 / radius); // transition d au moins 1 px (bord net lissé)
    const flow = Math.min(1, Math.max(0, o.flow)) * Math.min(1, Math.max(0.05, pressure));
    const sel = this.session.selection;
    const isMask = o.target === "mask";
    const maskValue = o.maskValue ?? 0;
    const src = this.extras.source ? this.extras.source(bbox) : undefined;
    let correction: [number, number, number] | null = null;
    if (src && this.extras.heal) correction = this.healShift(src, bbox);
    const [cr, cg, cb] = o.color;
    const erase = o.mode === "erase";

    for (const key of this.grid.keysInRect(bbox)) {
      const tr = this.grid.tileRect(key);
      const area = intersectRect(tr, bbox)!;
      let st = this.touched.get(key);
      if (!st) {
        this.tx.touch(this.grid, tr);
        const live = this.grid.tileForWrite(key);
        st = { orig: new Uint8ClampedArray(live), cov: new Float32Array(tr.w * tr.h) };
        this.touched.set(key, st);
      }
      const tile = this.grid.tileForWrite(key);
      for (let y = area.y; y < area.y + area.h; y++) {
        const dy = y + 0.5 - cy;
        for (let x = area.x; x < area.x + area.w; x++) {
          const dx = x + 0.5 - cx;
          const t = Math.sqrt(dx * dx + dy * dy) / radius;
          if (t >= 1) continue;
          let a = 1;
          if (t > edge) {
            const k = (t - edge) / (1 - edge);
            a = 1 - k * k * (3 - 2 * k);
          }
          a *= flow;
          if (sel) a *= selectionAt(sel, x + this.off.x, y + this.off.y) / 255;
          if (a <= 0) continue;
          const ti = (y - tr.y) * tr.w + (x - tr.x);
          const cov0 = st.cov[ti]!;
          const cov = cov0 + (1 - cov0) * a;
          st.cov[ti] = cov;
          const sa = cov * o.opacity;
          const p = ti * 4;
          const or = st.orig[p]!;
          const og = st.orig[p + 1]!;
          const ob = st.orig[p + 2]!;
          const oa = st.orig[p + 3]!;
          if (isMask) {
            tile[p] = tile[p + 1] = tile[p + 2] = or + (maskValue - or) * sa;
            tile[p + 3] = 255;
          } else if (erase) {
            tile[p + 3] = oa * (1 - sa);
          } else {
            let r = cr;
            let g = cg;
            let b = cb;
            let ca = 1;
            if (src) {
              const si = ((y - bbox.y) * src.width + (x - bbox.x)) * 4;
              r = src.data[si]! + (correction ? correction[0] : 0);
              g = src.data[si + 1]! + (correction ? correction[1] : 0);
              b = src.data[si + 2]! + (correction ? correction[2] : 0);
              ca = src.data[si + 3]! / 255;
            }
            const aa = sa * ca;
            const oaf = oa / 255;
            const ra = aa + oaf * (1 - aa);
            if (ra <= 0) {
              tile[p + 3] = 0;
            } else {
              tile[p] = (r * aa + or * oaf * (1 - aa)) / ra;
              tile[p + 1] = (g * aa + og * oaf * (1 - aa)) / ra;
              tile[p + 2] = (b * aa + ob * oaf * (1 - aa)) / ra;
              tile[p + 3] = ra * 255;
            }
          }
        }
      }
    }
    this.grid.markRectDirty(bbox);
    return bbox;
  }

  /** Différence de moyenne (destination − source) sur la zone, pour que la correction se fonde dans l'existant. */
  private healShift(src: Pixmap, bbox: Rect): [number, number, number] {
    const dst = this.grid.readRect(bbox);
    let n = 0;
    const s = [0, 0, 0];
    const d = [0, 0, 0];
    for (let i = 0; i < src.data.length; i += 4) {
      if (src.data[i + 3]! < 128 || dst.data[i + 3]! < 128) continue;
      n++;
      for (let c = 0; c < 3; c++) {
        s[c] = s[c]! + src.data[i + c]!;
        d[c] = d[c]! + dst.data[i + c]!;
      }
    }
    return n ? [(d[0]! - s[0]!) / n, (d[1]! - s[1]!) / n, (d[2]! - s[2]!) / n] : [0, 0, 0];
  }

  /** Termine le geste : une seule entrée d'historique. Renvoie la zone totale modifiée. */
  end(): Rect | null {
    if (this.ended) return this.dirty;
    this.ended = true;
    this.tx.commit();
    this.touched.clear();
    this.session.pixelsChanged(this.dirty ? this.target(this.dirty) : null);
    return this.dirty;
  }

  /** Abandonne le trait (Échap) : remet l'état d'avant. */
  cancel(): void {
    if (this.ended) return;
    this.ended = true;
    this.tx.cancel();
    this.touched.clear();
    this.session.pixelsChanged(this.dirty ? this.target(this.dirty) : null);
  }
}

// --- Sources de clonage -----------------------------------------------------------------------------------

/**
 * Source de clonage : lit le calque (ou tous les calques visibles) à un décalage fixe.
 * `offset` = (source − destination), fixé par Alt+clic puis par le premier point du trait.
 */
export function cloneSource(
  session: RasterSession,
  layerId: string,
  offset: { x: number; y: number },
  sampleAll: boolean,
): SourceProvider {
  const lo = session.layer(layerId)?.offset ?? { x: 0, y: 0 };
  return (dab) => {
    const area = { x: dab.x + offset.x, y: dab.y + offset.y, w: dab.w, h: dab.h };
    if (sampleAll) return session.compose({ x: area.x + lo.x, y: area.y + lo.y, w: area.w, h: area.h });
    return session.gridOf(layerId).readRect(area);
  };
}

/**
 * Correcteur ponctuel : « moyenne la zone et fond les bords ». Remplit un disque par la couleur moyenne de la couronne
 * qui l'entoure, avec un bord adouci. Ce n'est pas une retouche générative.
 */
export function spotHeal(session: RasterSession, layerId: string, x: number, y: number, radius: number): Rect | null {
  const g = session.gridOf(layerId);
  const off = session.layer(layerId)?.offset ?? { x: 0, y: 0 };
  const cx = x - off.x;
  const cy = y - off.y;
  const outer = Math.ceil(radius * 1.6);
  const ring = g.readRect({ x: Math.round(cx) - outer, y: Math.round(cy) - outer, w: outer * 2 + 1, h: outer * 2 + 1 });
  let n = 0;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  for (let j = 0; j < ring.height; j++)
    for (let i = 0; i < ring.width; i++) {
      const d = Math.hypot(i - outer, j - outer);
      if (d < radius || d > radius * 1.6) continue;
      const p = (j * ring.width + i) * 4;
      if (ring.data[p + 3]! < 128) continue;
      n++;
      sr += ring.data[p]!;
      sg += ring.data[p + 1]!;
      sb += ring.data[p + 2]!;
    }
  if (!n) return null;
  const color: [number, number, number] = [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)];
  const stroke = new BrushStroke(
    session,
    layerId,
    { size: radius * 2, hardness: 0.55, opacity: 1, flow: 1, color, mode: "paint" },
    {},
    "Correcteur",
  );
  stroke.begin(x, y);
  return stroke.end();
}

/** Pipette : couleur (RGBA) d'un point du calque actif ou de l'image composée. */
export function samplePixel(
  session: RasterSession,
  x: number,
  y: number,
  sampleAll: boolean,
): [number, number, number, number] {
  const px = Math.floor(x);
  const py = Math.floor(y);
  if (px < 0 || py < 0 || px >= session.doc.width || py >= session.doc.height) return [0, 0, 0, 0];
  if (sampleAll) {
    const p = session.compose({ x: px, y: py, w: 1, h: 1 });
    return [p.data[0]!, p.data[1]!, p.data[2]!, p.data[3]!];
  }
  const off = session.active.offset ?? { x: 0, y: 0 };
  return session.gridOf(session.active.id).getPixel(px - off.x, py - off.y);
}

export { TILE, createPixmap };
