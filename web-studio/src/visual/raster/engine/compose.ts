/**
 * Composition des calques : pure (aucun DOM), donc réutilisable par l'affichage, l'export, un Worker et les tests.
 * On ne compose que le rectangle demandé (zone sale). Les calques de réglage s'appliquent à tout ce qui est en
 * dessous ; avec `clipped` ils (comme un calque raster détouré) ne s'appliquent que là où le calque inférieur
 * non détouré est opaque.
 */
import type { AdjustmentParams, RasterDoc, RasterLayer } from "../model/doc";
import type { TileGrid } from "../model/tiles";
import { createPixmap, type Pixmap, type Rect } from "./pixmap";
import { compositeOver } from "./blend";
import { applyAdjustment } from "../filters/adjust";

export interface ComposeSource {
  doc: RasterDoc;
  grid(layerId: string): TileGrid | undefined;
  mask(layerId: string): TileGrid | undefined;
}

export interface ComposeOptions {
  /** Ne composer que les calques d'indice < `until` (pour les réglages à voisinage). */
  until?: number;
  /** Calque ignoré (aperçu d'un filtre sur ce calque). */
  skipLayerId?: string;
}

/** Marge de pixels voisins nécessaire à un réglage (flous, netteté, bruit médian). */
export function adjustmentPad(adj: AdjustmentParams): number {
  const v = adj.values;
  const num = (k: string) => (typeof v[k] === "number" ? (v[k] as number) : 0);
  if (adj.type === "blur") return Math.ceil(num("radius") * 3) + 1;
  if (adj.type === "sharpen") return Math.ceil(num("radius") || 1) * 3 + 1;
  if (adj.type === "noise") return 2;
  return 0;
}

const maskOf = (src: ComposeSource, layer: RasterLayer): TileGrid | undefined =>
  layer.maskEnabled === false ? undefined : src.mask(layer.id);

function alphaOf(p: Pixmap): Uint8ClampedArray {
  const a = new Uint8ClampedArray(p.width * p.height);
  for (let i = 0; i < a.length; i++) a[i] = p.data[i * 4 + 3]!;
  return a;
}

/** Compose le rectangle `rect` (coordonnées document) ; le résultat est un Pixmap de taille rect.w × rect.h. */
export function composeRect(src: ComposeSource, rect: Rect, opts: ComposeOptions = {}): Pixmap {
  const out = createPixmap(rect.w, rect.h);
  const layers = src.doc.layers;
  const end = Math.min(opts.until ?? layers.length, layers.length);
  /** Alpha (0..255) du dernier calque raster non détouré : base du détourage. */
  let base: Uint8ClampedArray | null = null;

  for (let i = 0; i < end; i++) {
    const layer = layers[i]!;
    if (!layer.visible || layer.id === opts.skipLayerId) continue;

    if (layer.kind === "raster") {
      const grid = src.grid(layer.id);
      const off = layer.offset ?? { x: 0, y: 0 };
      const mgrid = maskOf(src, layer);
      if (!grid || grid.tileCount === 0) {
        if (!layer.clipped) base = new Uint8ClampedArray(rect.w * rect.h);
        continue;
      }
      const area = { x: rect.x - off.x, y: rect.y - off.y, w: rect.w, h: rect.h };
      const pix = grid.readRect(area);
      const mask = mgrid ? mgrid.readRect(area) : undefined;
      const ownAlpha = alphaOf(pix);
      if (mask)
        for (let k = 0; k < ownAlpha.length; k++) ownAlpha[k] = Math.round((ownAlpha[k]! * mask.data[k * 4]!) / 255);
      if (layer.clipped && base)
        for (let k = 0; k < base.length; k++) pix.data[k * 4 + 3] = Math.round((pix.data[k * 4 + 3]! * base[k]!) / 255);
      compositeOver(out, pix, {
        dx: 0,
        dy: 0,
        opacity: layer.opacity,
        mode: layer.blendMode,
        ...(mask ? { mask } : {}),
      });
      if (!layer.clipped) base = ownAlpha;
      continue;
    }

    // Calque de réglage.
    const adj = layer.adjustment;
    if (!adj) continue;
    const pad = adjustmentPad(adj);
    let under: Pixmap;
    let crop = { x: 0, y: 0 };
    if (pad > 0) {
      const big = { x: rect.x - pad, y: rect.y - pad, w: rect.w + pad * 2, h: rect.h + pad * 2 };
      under = composeRect(src, big, { until: i, ...(opts.skipLayerId ? { skipLayerId: opts.skipLayerId } : {}) });
      crop = { x: pad, y: pad };
    } else under = out;
    const adjustedFull = applyAdjustment(under, adj);
    const mgrid = maskOf(src, layer);
    const mask = mgrid ? mgrid.readRect(rect) : undefined;
    for (let y = 0; y < rect.h; y++)
      for (let x = 0; x < rect.w; x++) {
        const k = y * rect.w + x;
        let s = layer.opacity;
        if (mask) s *= mask.data[k * 4]! / 255;
        if (layer.clipped && base) s *= base[k]! / 255;
        if (s <= 0) continue;
        const ai = ((y + crop.y) * adjustedFull.width + (x + crop.x)) * 4;
        const o = k * 4;
        if (s >= 1) {
          out.data[o] = adjustedFull.data[ai]!;
          out.data[o + 1] = adjustedFull.data[ai + 1]!;
          out.data[o + 2] = adjustedFull.data[ai + 2]!;
        } else {
          out.data[o] = out.data[o]! + (adjustedFull.data[ai]! - out.data[o]!) * s;
          out.data[o + 1] = out.data[o + 1]! + (adjustedFull.data[ai + 1]! - out.data[o + 1]!) * s;
          out.data[o + 2] = out.data[o + 2]! + (adjustedFull.data[ai + 2]! - out.data[o + 2]!) * s;
        }
      }
  }
  return out;
}

/** Document entier aplati (export, aplatissement). Attention à la mémoire : réservé aux tailles raisonnables. */
export function composeAll(src: ComposeSource): Pixmap {
  return composeRect(src, { x: 0, y: 0, w: src.doc.width, h: src.doc.height });
}
