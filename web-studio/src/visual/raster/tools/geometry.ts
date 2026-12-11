/**
 * Géométrie du document : recadrage, taille de l'image (rééchantillonnage), taille du canevas, rotation 90°/180°,
 * retournement, redressement d'un angle. Chaque opération remplace les grilles de TOUS les calques
 * (`RasterSession.transformAll`, annulable) et reste pure.
 */
import { createPixmap, type Pixmap, type Rect } from "../engine/pixmap";
import type { RasterSession } from "../engine/session";
import { TileGrid } from "../model/tiles";
import { rotatePixmap } from "../filters/document";

/** Applique `fn` au Pixmap complet d'une grille et renvoie une nouvelle grille (même `fill`). */
function remap(g: TileGrid, width: number, height: number, fn: (p: Pixmap) => Pixmap): TileGrid {
  const out = TileGrid.fromPixmap(fn(g.toPixmap()), g.fill);
  void width;
  void height;
  return out;
}

function emptyLike(g: TileGrid, w: number, h: number): TileGrid {
  return new TileGrid(w, h, g.fill);
}

/** Recadre le document sur un rectangle (coordonnées document). */
export function cropCanvas(session: RasterSession, r: Rect): void {
  const x = Math.max(0, Math.round(r.x));
  const y = Math.max(0, Math.round(r.y));
  const w = Math.min(session.doc.width - x, Math.round(r.w));
  const h = Math.min(session.doc.height - y, Math.round(r.h));
  if (w < 1 || h < 1) return;
  if (w === session.doc.width && h === session.doc.height) return;
  session.transformAll("Recadrer", w, h, (g) => {
    const out = emptyLike(g, w, h);
    out.writeRect({ x: 0, y: 0, w, h }, g.readRect({ x, y, w, h }));
    out.clearDirty();
    return out;
  });
}

/** Taille du canevas : ajoute ou retire de la place autour (ancre en fraction : 0 = haut/gauche, 0.5 = centre, 1 = bas/droite). */
export function resizeCanvas(session: RasterSession, width: number, height: number, anchor = { x: 0.5, y: 0.5 }): void {
  const W = Math.round(width);
  const H = Math.round(height);
  const dx = Math.round((W - session.doc.width) * anchor.x);
  const dy = Math.round((H - session.doc.height) * anchor.y);
  session.transformAll("Taille du canevas", W, H, (g) => {
    const out = emptyLike(g, W, H);
    const src = g.readRect({ x: -dx, y: -dy, w: W, h: H });
    out.writeRect({ x: 0, y: 0, w: W, h: H }, src);
    out.clearDirty();
    return out;
  });
}

/** Rééchantillonnage bilinéaire (réduction : moyenne par boîtes pour éviter le crénelage). */
export function resamplePixmap(src: Pixmap, w: number, h: number): Pixmap {
  const out = createPixmap(w, h);
  const sx = src.width / w;
  const sy = src.height / h;
  const d = src.data;
  for (let y = 0; y < h; y++) {
    const y0 = y * sy;
    const y1 = Math.min(src.height, (y + 1) * sy);
    for (let x = 0; x < w; x++) {
      const x0 = x * sx;
      const x1 = Math.min(src.width, (x + 1) * sx);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let wsum = 0;
      if (sx <= 1 && sy <= 1) {
        // Agrandissement : bilinéaire centré.
        const fx = Math.max(0, Math.min(src.width - 1, (x + 0.5) * sx - 0.5));
        const fy = Math.max(0, Math.min(src.height - 1, (y + 0.5) * sy - 0.5));
        const ix = Math.floor(fx);
        const iy = Math.floor(fy);
        const tx = fx - ix;
        const ty = fy - iy;
        const ix1 = Math.min(src.width - 1, ix + 1);
        const iy1 = Math.min(src.height - 1, iy + 1);
        for (const [px, py, wt] of [
          [ix, iy, (1 - tx) * (1 - ty)],
          [ix1, iy, tx * (1 - ty)],
          [ix, iy1, (1 - tx) * ty],
          [ix1, iy1, tx * ty],
        ] as Array<[number, number, number]>) {
          const i = (py * src.width + px) * 4;
          const wa = wt * d[i + 3]!;
          r += d[i]! * wa;
          g += d[i + 1]! * wa;
          b += d[i + 2]! * wa;
          a += d[i + 3]! * wt;
          wsum += wa;
        }
        const o = (y * w + x) * 4;
        if (wsum > 0) {
          out.data[o] = r / wsum;
          out.data[o + 1] = g / wsum;
          out.data[o + 2] = b / wsum;
        }
        out.data[o + 3] = a;
        continue;
      }
      for (let yy = Math.floor(y0); yy < Math.ceil(y1); yy++) {
        const wy = Math.min(yy + 1, y1) - Math.max(yy, y0);
        for (let xx = Math.floor(x0); xx < Math.ceil(x1); xx++) {
          const wx = Math.min(xx + 1, x1) - Math.max(xx, x0);
          const wt = wx * wy;
          const i = (yy * src.width + xx) * 4;
          const wa = wt * d[i + 3]!;
          r += d[i]! * wa;
          g += d[i + 1]! * wa;
          b += d[i + 2]! * wa;
          a += d[i + 3]! * wt;
          wsum += wa;
        }
      }
      const o = (y * w + x) * 4;
      const area = (x1 - x0) * (y1 - y0);
      if (wsum > 0) {
        out.data[o] = r / wsum;
        out.data[o + 1] = g / wsum;
        out.data[o + 2] = b / wsum;
      }
      out.data[o + 3] = a / area;
    }
  }
  return out;
}

/** Taille de l'image : rééchantillonne tous les calques. */
export function resizeImage(session: RasterSession, width: number, height: number, dpi?: number): void {
  const W = Math.round(width);
  const H = Math.round(height);
  if (W === session.doc.width && H === session.doc.height) return;
  session.transformAll("Taille de l'image", W, H, (g) => remap(g, W, H, (p) => resamplePixmap(p, W, H)), dpi);
}

export function rotate90(session: RasterSession, clockwise = true): void {
  const { width: W, height: H } = session.doc;
  session.transformAll(clockwise ? "Rotation 90° horaire" : "Rotation 90° antihoraire", H, W, (g) =>
    remap(g, H, W, (p) => {
      const out = createPixmap(p.height, p.width);
      for (let y = 0; y < p.height; y++)
        for (let x = 0; x < p.width; x++) {
          const s = (y * p.width + x) * 4;
          const nx = clockwise ? p.height - 1 - y : y;
          const ny = clockwise ? x : p.width - 1 - x;
          out.data.set(p.data.subarray(s, s + 4), (ny * out.width + nx) * 4);
        }
      return out;
    }),
  );
}

export function rotate180(session: RasterSession): void {
  const { width: W, height: H } = session.doc;
  session.transformAll("Rotation 180°", W, H, (g) =>
    remap(g, W, H, (p) => {
      const out = createPixmap(p.width, p.height);
      const n = p.width * p.height;
      for (let i = 0; i < n; i++) out.data.set(p.data.subarray(i * 4, i * 4 + 4), (n - 1 - i) * 4);
      return out;
    }),
  );
}

export function flip(session: RasterSession, axis: "horizontal" | "vertical"): void {
  const { width: W, height: H } = session.doc;
  session.transformAll(axis === "horizontal" ? "Retourner horizontalement" : "Retourner verticalement", W, H, (g) =>
    remap(g, W, H, (p) => {
      const out = createPixmap(p.width, p.height);
      for (let y = 0; y < p.height; y++)
        for (let x = 0; x < p.width; x++) {
          const nx = axis === "horizontal" ? p.width - 1 - x : x;
          const ny = axis === "vertical" ? p.height - 1 - y : y;
          out.data.set(p.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 4), (ny * p.width + nx) * 4);
        }
      return out;
    }),
  );
}

/**
 * Redresse l'image d'un angle (degrés, sens horaire) en gardant la taille du document : les coins vides prennent la
 * couleur de fond donnée (transparent par défaut). `expand` agrandirait le canevas, volontairement non utilisé ici
 * pour ne pas dépasser les plafonds mémoire sans prévenir.
 */
export function straighten(
  session: RasterSession,
  angle: number,
  background: [number, number, number, number] = [0, 0, 0, 0],
): void {
  if (!angle) return;
  const { width: W, height: H } = session.doc;
  session.transformAll("Redresser", W, H, (g) => remap(g, W, H, (p) => rotatePixmap(p, angle, { background })));
}
