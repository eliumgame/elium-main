/**
 * Outil Texte : le texte est RASTÉRISÉ dans les pixels du calque actif (Retouche = pixels ; le texte éditable est
 * l'affaire de Studio). Rendu par un canvas 2D avec les polices embarquées de l'application. Un geste = une entrée.
 */
import { compositeOver } from "../engine/blend";
import type { Pixmap, Rect } from "../engine/pixmap";
import type { RasterSession } from "../engine/session";
import { intersectRect } from "../model/tiles";

export interface TextOptions {
  size: number;
  family: string;
  bold: boolean;
  italic: boolean;
  color: [number, number, number];
  align: "left" | "center" | "right";
}

export const DEFAULT_TEXT: TextOptions = {
  size: 48,
  family: "sans-serif",
  bold: false,
  italic: false,
  color: [0, 0, 0],
  align: "left",
};

/** Rend le texte (multi-lignes) dans un Pixmap transparent aux dimensions du texte. */
export function renderText(text: string, o: TextOptions): Pixmap | null {
  const lines = text.split(/\r?\n/);
  if (!lines.some((l) => l.length)) return null;
  const font = `${o.italic ? "italic " : ""}${o.bold ? "bold " : ""}${Math.max(4, o.size)}px ${o.family}`;
  const probe = document.createElement("canvas").getContext("2d")!;
  probe.font = font;
  const lineH = Math.round(o.size * 1.25);
  const widths = lines.map((l) => probe.measureText(l).width);
  const w = Math.max(1, Math.ceil(Math.max(...widths)) + 4);
  const h = Math.max(1, lineH * lines.length + 4);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.font = font;
  ctx.textBaseline = "top";
  ctx.fillStyle = `rgb(${o.color[0]},${o.color[1]},${o.color[2]})`;
  lines.forEach((l, i) => {
    const x = o.align === "center" ? (w - widths[i]!) / 2 : o.align === "right" ? w - widths[i]! - 2 : 2;
    ctx.fillText(l, x, 2 + i * lineH);
  });
  const img = ctx.getImageData(0, 0, w, h);
  return { width: w, height: h, data: img.data };
}

/** Pose le texte rendu à (x, y) (coin haut-gauche, coordonnées document) sur un calque raster : UNE entrée d'historique. */
export function drawTextOnLayer(
  session: RasterSession,
  layerId: string,
  text: string,
  x: number,
  y: number,
  o: TextOptions,
): Rect | null {
  const layer = session.layer(layerId);
  if (!layer || layer.kind !== "raster" || layer.locked) return null;
  const px = renderText(text, o);
  if (!px) return null;
  const off = layer.offset ?? { x: 0, y: 0 };
  const grid = session.gridOf(layerId);
  const dest = intersectRect(
    { x: Math.round(x) - off.x, y: Math.round(y) - off.y, w: px.width, h: px.height },
    { x: 0, y: 0, w: grid.width, h: grid.height },
  );
  if (!dest) return null;
  const tx = session.history.begin("Texte");
  tx.touch(grid, dest);
  const cur = grid.readRect(dest);
  compositeOver(cur, px, {
    dx: Math.round(x) - off.x - dest.x,
    dy: Math.round(y) - off.y - dest.y,
    opacity: 1,
    mode: "normal",
  });
  grid.writeRect(dest, cur);
  tx.commit();
  const area = { x: dest.x + off.x, y: dest.y + off.y, w: dest.w, h: dest.h };
  session.pixelsChanged(area);
  return area;
}
