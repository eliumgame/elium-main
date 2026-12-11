/**
 * Affichage : cache LRU de tuiles 512×512 de l'image COMPOSÉE. Seules les zones sales sont recomposées (sur la
 * sous-zone modifiée, pas la tuile entière), et seules les tuiles visibles sont créées. Budget mémoire configurable ;
 * les tuiles les moins récemment vues sont évincées d'abord (elles se recomposent à la demande).
 * Le dessin utilise un canvas 2D accéléré ; aucune dépendance au DOM en dehors de la fabrique de canvas injectée.
 */
import type { Rect } from "./pixmap";
import type { RasterSession, SessionEvent } from "./session";
import { TILE } from "../model/tiles";

export type TileCanvas = {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
};
export type CanvasFactory = (w: number, h: number) => TileCanvas;

export const defaultCanvasFactory: CanvasFactory = (w, h) => {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(w, h);
    return { canvas, ctx: canvas.getContext("2d")! };
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return { canvas, ctx: canvas.getContext("2d")! };
};

interface CachedTile {
  tc: TileCanvas;
  w: number;
  h: number;
  /** Sous-zone à recomposer (coordonnées document) ; null = à jour. */
  dirty: Rect | null;
  used: number;
}

const key = (tx: number, ty: number) => tx * 100_000 + ty;

export class DisplayCache {
  private tiles = new Map<number, CachedTile>();
  private clock = 0;
  private off: (() => void) | null = null;
  /** Octets de tuiles en cache (RGBA). */
  bytes = 0;

  constructor(
    private readonly session: RasterSession,
    private readonly makeCanvas: CanvasFactory = defaultCanvasFactory,
    /** Budget mémoire du cache d'affichage. */
    public budget = 192 * 1024 * 1024,
    private readonly onInvalidate?: (area: Rect | null) => void,
  ) {
    this.off = session.subscribe((e) => this.handle(e));
  }

  dispose(): void {
    this.off?.();
    this.tiles.clear();
    this.bytes = 0;
  }

  private handle(e: SessionEvent): void {
    if (e.kind === "pixels") this.invalidate(e.area ?? null);
    else if (e.kind === "structure") this.invalidate(null);
  }

  /** Marque une zone (ou tout, si null) à recomposer. */
  invalidate(area: Rect | null): void {
    if (area === null) {
      for (const t of this.tiles.values())
        t.dirty = { x: 0, y: 0, w: Number.MAX_SAFE_INTEGER, h: Number.MAX_SAFE_INTEGER };
      this.onInvalidate?.(null);
      return;
    }
    const x0 = Math.floor(area.x / TILE);
    const y0 = Math.floor(area.y / TILE);
    const x1 = Math.floor((area.x + area.w - 1) / TILE);
    const y1 = Math.floor((area.y + area.h - 1) / TILE);
    for (let ty = y0; ty <= y1; ty++)
      for (let tx = x0; tx <= x1; tx++) {
        const t = this.tiles.get(key(tx, ty));
        if (!t) continue;
        t.dirty = t.dirty ? union(t.dirty, area) : { ...area };
      }
    this.onInvalidate?.(area);
  }

  /** Tuile prête à dessiner (recomposée si besoin) ou null si hors du document. */
  tile(tx: number, ty: number): { canvas: CanvasImageSource; x: number; y: number; w: number; h: number } | null {
    const { width, height } = this.session.doc;
    const x = tx * TILE;
    const y = ty * TILE;
    if (x >= width || y >= height || tx < 0 || ty < 0) return null;
    const w = Math.min(TILE, width - x);
    const h = Math.min(TILE, height - y);
    let t = this.tiles.get(key(tx, ty));
    if (t && (t.w !== w || t.h !== h)) {
      this.bytes -= t.w * t.h * 4;
      this.tiles.delete(key(tx, ty));
      t = undefined;
    }
    if (!t) {
      t = { tc: this.makeCanvas(w, h), w, h, dirty: { x, y, w, h }, used: 0 };
      this.tiles.set(key(tx, ty), t);
      this.bytes += w * h * 4;
    }
    t.used = ++this.clock;
    if (t.dirty) {
      const full: Rect = { x, y, w, h };
      const d = clip(t.dirty, full);
      if (d) {
        const px = this.session.compose(d);
        const img = new ImageData(px.data as unknown as Uint8ClampedArray<ArrayBuffer>, px.width, px.height);
        (t.tc.ctx as CanvasRenderingContext2D).putImageData(img, d.x - x, d.y - y);
      }
      t.dirty = null;
    }
    return { canvas: t.tc.canvas as CanvasImageSource, x, y, w, h };
  }

  /** Évince les tuiles les moins récemment utilisées hors budget (appelé après chaque rendu). */
  trim(): void {
    if (this.bytes <= this.budget) return;
    const order = [...this.tiles.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [k, t] of order) {
      if (this.bytes <= this.budget * 0.8) break;
      this.tiles.delete(k);
      this.bytes -= t.w * t.h * 4;
    }
  }

  get tileCount(): number {
    return this.tiles.size;
  }
}

const clip = (a: Rect, b: Rect): Rect | null => {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
};
const union = (a: Rect, b: Rect): Rect => {
  if (a.w >= Number.MAX_SAFE_INTEGER / 2) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};
