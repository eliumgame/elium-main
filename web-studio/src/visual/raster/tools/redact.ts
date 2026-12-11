/**
 * Caviardage irréversible : les pixels de la zone sont remplacés par un aplat noir OPAQUE sur TOUS les calques
 * raster (un simple rectangle par-dessus resterait supprimable), les masques sont aplatis dans la zone, le texte
 * OCR éventuel est effacé et l'historique est purgé — sinon « Annuler » ou le fichier enregistré pourraient
 * restituer le texte caché. À la sauvegarde, seuls les pixels courants sont écrits dans le `.elium`.
 */
import type { RasterSession } from "../engine/session";
import type { Rect } from "../engine/pixmap";
import { intersectRect, unionRects } from "../model/tiles";
import { selectionAt, selectionBounds } from "../model/selection";

export interface RedactResult {
  area: Rect | null;
  /** Nombre de calques modifiés. */
  layers: number;
  ocrCleared: boolean;
}

/**
 * Caviarde `rect` (ou la sélection courante si `rect` est omis). Si `purgeHistory` (défaut), toute l'historique est
 * supprimée : l'action ne peut plus être annulée.
 */
export function redact(session: RasterSession, rect?: Rect, purgeHistory = true): RedactResult {
  const sel = rect ? undefined : session.selection;
  const area = intersectRect(rect ?? selectionBounds(sel!) ?? { x: 0, y: 0, w: 0, h: 0 }, {
    x: 0,
    y: 0,
    w: session.doc.width,
    h: session.doc.height,
  });
  if (!area) return { area: null, layers: 0, ocrCleared: false };
  let layers = 0;
  let touched: Rect | null = null;
  for (const l of session.doc.layers) {
    if (l.kind !== "raster") continue;
    const grid = session.gridOf(l.id);
    const off = l.offset ?? { x: 0, y: 0 };
    const local = intersectRect(
      { x: area.x - off.x, y: area.y - off.y, w: area.w, h: area.h },
      { x: 0, y: 0, w: grid.width, h: grid.height },
    );
    if (!local) continue;
    for (const key of grid.keysInRect(local)) {
      const tr = grid.tileRect(key);
      const c = intersectRect(tr, local)!;
      const tile = grid.tileForWrite(key);
      for (let y = c.y; y < c.y + c.h; y++)
        for (let x = c.x; x < c.x + c.w; x++) {
          // Pleine opacité même sous un masque ou sur un fond transparent : le noir est dans les pixels.
          if (sel && selectionAt(sel, x + off.x, y + off.y) < 128) continue;
          const i = ((y - tr.y) * tr.w + (x - tr.x)) * 4;
          tile[i] = tile[i + 1] = tile[i + 2] = 0;
          tile[i + 3] = 255;
        }
    }
    grid.markRectDirty(local);
    // Le masque ne doit pas pouvoir « révéler » autre chose : on le rend opaque dans la zone.
    const mask = session.masks.get(l.id);
    if (mask) {
      for (const key of mask.keysInRect(local)) {
        const tr = mask.tileRect(key);
        const c = intersectRect(tr, local)!;
        const tile = mask.tileForWrite(key);
        for (let y = c.y; y < c.y + c.h; y++)
          for (let x = c.x; x < c.x + c.w; x++) {
            const i = ((y - tr.y) * tr.w + (x - tr.x)) * 4;
            tile[i] = tile[i + 1] = tile[i + 2] = 255;
            tile[i + 3] = 255;
          }
      }
      mask.markRectDirty(local);
    }
    layers++;
    touched = unionRects(touched, { x: local.x + off.x, y: local.y + off.y, w: local.w, h: local.h });
  }
  let ocrCleared = false;
  if (session.doc.ocr) {
    session.doc = { ...session.doc };
    delete session.doc.ocr; // le texte reconnu pourrait contenir ce qu'on vient de cacher
    ocrCleared = true;
  }
  if (purgeHistory) session.history.clear();
  session.pixelsChanged(touched);
  session.emit({ kind: "structure" });
  return { area: touched, layers, ocrCleared };
}
