/**
 * Elium Studio — rendu d'une page sur un contexte canevas 2d (base de l'export PNG/JPEG/WebP/PDF).
 *
 * `renderPage(ctx, doc, pageIndex, opts)` dessine le fond puis chaque nœud visible dans l'ordre
 * d'empilement. Le module contient aussi des fonctions PURES partagées avec la sérialisation SVG
 * (`svg.ts`) : géométrie des formes, dégradés, placement des images, cellules de tableau, graphiques,
 * têtes de flèche, transformation d'un chemin SVG (`transformPathData`).
 *
 * Convention : la géométrie des nœuds est en px CSS ; `opts.scale` donne le nombre de pixels canevas
 * par px CSS. Le contexte appartient à `renderPage` : il y pose sa propre matrice de base.
 */
import type { VisualDoc } from "../model/doc";
import type {
  BlendMode,
  ChartNode,
  Fill,
  GradientStop,
  ImageFit,
  NodeBase,
  NodeMask,
  Stroke,
  TableNode,
  TextNode,
  VisualNode,
} from "../model/nodes";
import { artboardPx, bleedPx } from "../model/units";
import { shapePrimitive } from "../../canvas-kit/shapes";
import { layoutChart, type Prim } from "../../sheet/chart-layout";
import { chartSeriesOf } from "../../slides/model";
import { isCovered, mergeAt } from "../../slides/table";
import {
  baseRunStyle,
  defaultMeasure,
  FALLBACK_FAMILY,
  layoutParagraphs,
  layoutText,
  plainParagraphs,
  sanitizeColor,
  sanitizeFontFamily,
  type MeasureFn,
  type PlacedRun,
  type TextLayout,
} from "./text-layout";

// --- Types publics -------------------------------------------------------------------------------

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type ImageSource = CanvasImageSource & { width: number; height: number };

/** Canevas intermédiaire (calques d'effets). `OffscreenCanvas` et `HTMLCanvasElement` conviennent. */
export interface LayerCanvas {
  width: number;
  height: number;
  getContext(id: "2d"): Ctx2D | null;
}

export interface RenderOptions {
  /** Pixels canevas par px CSS (défaut 1). */
  scale?: number;
  /** Inclure les fonds perdus (l'origine est décalée de `bleed`). */
  bleed?: boolean;
  /** Ne pas peindre de fond (PNG/WebP transparents). */
  transparent?: boolean;
  /** Surcharge la couleur de fond (sinon : fond de la page, puis de l'artboard). */
  background?: string;
  /** Fournit l'image décodée d'un asset (sha256). Absente : les images ne sont pas dessinées. */
  getAssetImage?: (hash: string) => Promise<ImageSource | undefined> | ImageSource | undefined;
  /** Mesure du texte (défaut : canevas 2d partagé). */
  measure?: MeasureFn;
  /** Fabrique de canevas intermédiaires (ombres, flous, opacité de groupe). Sans elle : effets dégradés. */
  createCanvas?: (w: number, h: number) => LayerCanvas;
}

export interface RenderResult {
  warnings: string[];
}

// --- Couleurs ------------------------------------------------------------------------------------

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED: Record<string, Rgba> = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  transparent: { r: 0, g: 0, b: 0, a: 0 },
};

/** Lit #rgb, #rrggbb, #rrggbbaa, rgb(), rgba() et quelques mots-clés ; null sinon. */
export function parseColor(input: string): Rgba | null {
  const c = input.trim().toLowerCase();
  const named = NAMED[c];
  if (named) return named;
  let m = /^#([0-9a-f]{3,4})$/.exec(c);
  if (m) {
    const [r, g, b, a] = [...m[1]!].map((ch) => parseInt(ch + ch, 16));
    return { r: r!, g: g!, b: b!, a: a === undefined ? 1 : a / 255 };
  }
  m = /^#([0-9a-f]{6}|[0-9a-f]{8})$/.exec(c);
  if (m) {
    const h = m[1]!;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(c);
  if (m) {
    const a = m[4] === undefined ? 1 : m[5] ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return { r: +m[1]!, g: +m[2]!, b: +m[3]!, a: Math.min(1, Math.max(0, a)) };
  }
  return null;
}

/** Couleur avec une opacité supplémentaire (ombres). Couleur non reconnue : renvoyée telle quelle. */
export function withAlpha(color: string, alpha: number): string {
  const p = parseColor(color);
  if (!p) return color;
  const a = Math.round(p.a * Math.min(1, Math.max(0, alpha)) * 1000) / 1000;
  return `rgba(${Math.round(p.r)},${Math.round(p.g)},${Math.round(p.b)},${a})`;
}

/** Couleur entièrement transparente (fond « transparent » ⇒ export PNG avec alpha). */
export function isTransparentColor(c: string | undefined): boolean {
  if (!c) return false;
  const p = parseColor(c);
  return !!p && p.a === 0;
}

// --- Géométrie pure ------------------------------------------------------------------------------

export type Geometry =
  | { kind: "rect"; x: number; y: number; w: number; h: number; r: number }
  | { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number }
  | { kind: "poly"; pts: [number, number][] }
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "path"; d: string };

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

/** Rayon d'arrondi en px pour un pourcentage de la boîte (cercle de coin uniforme, borné à la moitié du petit côté). */
export function roundedRadius(pct: number, w: number, h: number): number {
  return Math.max(0, Math.min((Math.max(0, pct) / 100) * Math.min(w, h), Math.min(w, h) / 2));
}

const NUM = /[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/y;
const ARG_COUNT: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

/**
 * Applique x' = x·sx + tx, y' = y·sy + ty à un chemin SVG (commandes M L H V C S Q T A Z, absolues et
 * relatives) et le ré-sérialise. Retourne null si le chemin est mal formé. La sortie ne contient que
 * des lettres de commande et des nombres : aucune injection possible. Limite : un arc avec rotation
 * n'est exact que si l'échelle est uniforme.
 */
export function transformPathData(d: string, sx: number, sy: number, tx = 0, ty = 0): string | null {
  if (d.length > 400_000 || !Number.isFinite(sx + sy + tx + ty)) return null;
  const n = d.length;
  let i = 0;
  let cmd = "";
  const out: string[] = [];
  const sep = () => {
    while (i < n && /[\s,]/.test(d[i]!)) i++;
  };
  const num = (): number | null => {
    sep();
    NUM.lastIndex = i;
    const m = NUM.exec(d);
    if (!m) return null;
    i = NUM.lastIndex;
    return parseFloat(m[0]);
  };
  const flag = (): number | null => {
    sep();
    const ch = d[i];
    if (ch !== "0" && ch !== "1") return null;
    i++;
    return ch === "1" ? 1 : 0;
  };
  let guard = 0;
  for (;;) {
    sep();
    if (i >= n) break;
    if (++guard > 200_000) return null;
    const ch = d[i]!;
    if (/[A-Za-z]/.test(ch)) {
      if (!(ch.toLowerCase() in ARG_COUNT)) return null;
      cmd = ch;
      i++;
      if (cmd === "z" || cmd === "Z") {
        out.push("Z");
        continue;
      }
    } else if (!cmd || cmd === "z" || cmd === "Z") return null;
    const abs = cmd === cmd.toUpperCase();
    const lower = cmd.toLowerCase();
    const X = (v: number) => (abs ? v * sx + tx : v * sx);
    const Y = (v: number) => (abs ? v * sy + ty : v * sy);
    const args: number[] = [];
    if (lower === "h") {
      const v = num();
      if (v === null) return null;
      args.push(X(v));
    } else if (lower === "v") {
      const v = num();
      if (v === null) return null;
      args.push(Y(v));
    } else if (lower === "a") {
      const rx = num(),
        ry = num(),
        rot = num(),
        large = flag(),
        sweep = flag(),
        x = num(),
        y = num();
      if (rx === null || ry === null || rot === null || large === null || sweep === null || x === null || y === null)
        return null;
      args.push(Math.abs(rx * sx), Math.abs(ry * sy), rot, large, sx * sy < 0 ? 1 - sweep : sweep, X(x), Y(y));
    } else {
      for (let k = 0; k < ARG_COUNT[lower]! / 2; k++) {
        const x = num(),
          y = num();
        if (x === null || y === null) return null;
        args.push(X(x), Y(y));
      }
    }
    out.push(`${cmd}${args.map(fmt).join(" ")}`);
    // Un « M » suivi de paires supplémentaires équivaut à des « L ».
    if (cmd === "M") cmd = "L";
    else if (cmd === "m") cmd = "l";
  }
  return out.length ? out.join(" ") : null;
}

/**
 * Géométrie d'une forme dans le repère de sa boîte (origine en haut à gauche, px). Rectangles et
 * ellipses sont rentrés de la moitié du trait pour que le contour reste DANS la boîte ; les formes
 * prédéfinies suivent `shapePrimitive` (viewBox 0…100, avec leur marge propre).
 */
export function geometryOf(node: VisualNode): Geometry | null {
  const { w, h } = node;
  if (node.type === "rect" || node.type === "ellipse") {
    const inset = Math.min((node.stroke?.width ?? 0) / 2, Math.min(w, h) / 2 - 0.01);
    const iw = Math.max(0.01, w - inset * 2);
    const ih = Math.max(0.01, h - inset * 2);
    if (node.type === "ellipse") return { kind: "ellipse", cx: w / 2, cy: h / 2, rx: iw / 2, ry: ih / 2 };
    return {
      kind: "rect",
      x: inset,
      y: inset,
      w: iw,
      h: ih,
      r: Math.max(0, Math.min(node.radius, Math.min(iw, ih) / 2)),
    };
  }
  if (node.type !== "path") return null;
  if (node.d) {
    const vb = node.viewBox && node.viewBox.w > 0 && node.viewBox.h > 0 ? node.viewBox : { w, h };
    const d = transformPathData(node.d, w / vb.w, h / vb.h);
    return d ? { kind: "path", d } : null;
  }
  const kind = node.shape ?? "rect";
  const p = shapePrimitive(kind, node.radius ?? 12);
  const kx = w / 100;
  const ky = h / 100;
  switch (p.tag) {
    case "line":
      return { kind: "line", x1: p.x1 * kx, y1: p.y1 * ky, x2: p.x2 * kx, y2: p.y2 * ky };
    case "ellipse":
      return { kind: "ellipse", cx: p.cx * kx, cy: p.cy * ky, rx: p.rx * kx, ry: p.ry * ky };
    case "rect":
      return {
        kind: "rect",
        x: p.x * kx,
        y: p.y * ky,
        w: p.width * kx,
        h: p.height * ky,
        r: roundedRadius(p.rx, p.width * kx, p.height * ky),
      };
    case "polygon":
      return {
        kind: "poly",
        pts: p.points.split(/\s+/).map((pt) => {
          const [x, y] = pt.split(",").map(Number);
          return [x! * kx, y! * ky] as [number, number];
        }),
      };
    case "path": {
      const d = transformPathData(p.d, kx, ky);
      return d ? { kind: "path", d } : null;
    }
  }
}

/** Silhouette du masque d'un nœud (clip des images, contour extérieur des nœuds non vectoriels). */
export function maskGeometry(mask: NodeMask | undefined, w: number, h: number): Geometry {
  if (mask?.shape === "ellipse") return { kind: "ellipse", cx: w / 2, cy: h / 2, rx: w / 2, ry: h / 2 };
  if (mask?.shape === "roundRect") return { kind: "rect", x: 0, y: 0, w, h, r: roundedRadius(mask.radius ?? 12, w, h) };
  return { kind: "rect", x: 0, y: 0, w, h, r: 0 };
}

/** Extrémités (CSS : 0° = vers le haut, 90° = vers la droite) d'un dégradé linéaire dans une boîte. */
export function linearGradientPoints(
  angleDeg: number,
  w: number,
  h: number,
): { x1: number; y1: number; x2: number; y2: number } {
  const a = (angleDeg * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const len = Math.abs(w * dx) + Math.abs(h * dy);
  const cx = w / 2;
  const cy = h / 2;
  return { x1: cx - (dx * len) / 2, y1: cy - (dy * len) / 2, x2: cx + (dx * len) / 2, y2: cy + (dy * len) / 2 };
}

/** Rayon d'un dégradé radial : le cercle touche le côté le plus éloigné de la boîte. */
export const radialGradientRadius = (w: number, h: number) => Math.max(w, h) / 2;

/** Arrêts de dégradé triés, bornés à 0…1, couleurs assainies. */
export function gradientStops(stops: GradientStop[]): GradientStop[] {
  return stops
    .map((s) => ({
      offset: Math.min(1, Math.max(0, Number.isFinite(s.offset) ? s.offset : 0)),
      color: sanitizeColor(s.color),
    }))
    .sort((a, b) => a.offset - b.offset);
}

/** Rectangles source/destination du dessin d'une image (recadrage puis ajustement). Tout en px. */
export interface ImagePlacement {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

export function imagePlacement(
  srcW: number,
  srcH: number,
  crop: { x: number; y: number; w: number; h: number } | undefined,
  fit: ImageFit,
  w: number,
  h: number,
): ImagePlacement {
  const cx = crop ? Math.min(0.999, Math.max(0, crop.x)) : 0;
  const cy = crop ? Math.min(0.999, Math.max(0, crop.y)) : 0;
  const cw = crop ? Math.min(1 - cx, Math.max(0.001, crop.w)) : 1;
  const ch = crop ? Math.min(1 - cy, Math.max(0.001, crop.h)) : 1;
  let sx = cx * srcW;
  let sy = cy * srcH;
  let sw = Math.max(1, cw * srcW);
  let sh = Math.max(1, ch * srcH);
  if (fit === "contain") {
    const k = Math.min(w / sw, h / sh);
    const dw = sw * k;
    const dh = sh * k;
    return { sx, sy, sw, sh, dx: (w - dw) / 2, dy: (h - dh) / 2, dw, dh };
  }
  if (fit === "cover") {
    const k = Math.max(w / sw, h / sh);
    const vw = w / k;
    const vh = h / k;
    sx += (sw - vw) / 2;
    sy += (sh - vh) / 2;
    sw = vw;
    sh = vh;
  }
  return { sx, sy, sw, sh, dx: 0, dy: 0, dw: w, dh: h };
}

/** Motif de pointillés (px) d'un trait. */
export function dashArray(stroke: Stroke): number[] {
  const w = Math.max(1, stroke.width);
  if (stroke.dash === "dashed") return [w * 3, w * 2];
  if (stroke.dash === "dotted") return stroke.cap === "round" ? [0.01, w * 2] : [w, w];
  return [];
}

export type ArrowShape =
  { kind: "arrow"; pts: [number, number][] } | { kind: "dot"; cx: number; cy: number; r: number };

/**
 * Tête de flèche placée à `tip`, orientée selon `dir` (vecteur unitaire, vers l'extérieur de la ligne).
 * `inset` : longueur dont il faut raccourcir la ligne pour que son extrémité ne dépasse pas de la tête.
 */
export function arrowHead(
  kind: "arrow" | "dot",
  tip: { x: number; y: number },
  dir: { x: number; y: number },
  width: number,
): { shape: ArrowShape; inset: number } {
  const w = Math.max(1, width);
  if (kind === "dot") {
    const r = Math.max(4, w * 1.8);
    return { shape: { kind: "dot", cx: tip.x - dir.x * r, cy: tip.y - dir.y * r, r }, inset: r };
  }
  const len = Math.max(8, w * 4);
  const half = Math.max(4, w * 2);
  const bx = tip.x - dir.x * len;
  const by = tip.y - dir.y * len;
  return {
    shape: {
      kind: "arrow",
      pts: [
        [tip.x, tip.y],
        [bx - dir.y * half, by + dir.x * half],
        [bx + dir.y * half, by - dir.x * half],
      ],
    },
    inset: len * 0.9,
  };
}

export interface LineWithArrows {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  heads: ArrowShape[];
}

/** Ligne raccourcie + têtes de flèche selon `startArrow`/`endArrow` du trait. */
export function lineWithArrows(g: { x1: number; y1: number; x2: number; y2: number }, stroke: Stroke): LineWithArrows {
  const len = Math.hypot(g.x2 - g.x1, g.y2 - g.y1);
  const heads: ArrowShape[] = [];
  if (len < 1e-6) return { ...g, heads };
  const dir = { x: (g.x2 - g.x1) / len, y: (g.y2 - g.y1) / len };
  let { x1, y1, x2, y2 } = g;
  if (stroke.endArrow && stroke.endArrow !== "none") {
    const a = arrowHead(stroke.endArrow, { x: g.x2, y: g.y2 }, dir, stroke.width);
    heads.push(a.shape);
    x2 -= dir.x * a.inset;
    y2 -= dir.y * a.inset;
  }
  if (stroke.startArrow && stroke.startArrow !== "none") {
    const a = arrowHead(stroke.startArrow, { x: g.x1, y: g.y1 }, { x: -dir.x, y: -dir.y }, stroke.width);
    heads.push(a.shape);
    x1 += dir.x * a.inset;
    y1 += dir.y * a.inset;
  }
  return { x1, y1, x2, y2, heads };
}

// --- Tableaux ------------------------------------------------------------------------------------

export interface TableCellBox {
  r: number;
  c: number;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  bg?: string;
  color: string;
  bold: boolean;
  borderWidth: number;
}

export const TABLE_BORDER = "#cbd5e1";
export const CELL_PAD_X = 8;
export const CELL_PAD_Y = 3;

/** Cellules visibles d'un tableau (fusions résolues), colonnes et lignes de taille égale, styles du module Présentations. */
export function tableCells(node: TableNode): TableCellBox[] {
  const t = node.table;
  if (!t || t.rows < 1 || t.cols < 1) return [];
  const cw = node.w / t.cols;
  const rh = node.h / t.rows;
  const style = t.style ?? "banded";
  const headerRow = t.headerRow !== false;
  const out: TableCellBox[] = [];
  for (let r = 0; r < t.rows; r++) {
    for (let c = 0; c < t.cols; c++) {
      if (isCovered(t, r, c)) continue;
      const m = mergeAt(t, r, c);
      const header = headerRow && r === 0;
      const banded = style === "banded" && !header && (r - (headerRow ? 1 : 0)) % 2 === 1;
      let bg: string | undefined;
      if (header) bg = style === "accent" ? "#2563eb" : "rgba(148,163,184,0.16)";
      else if (banded) bg = "rgba(148,163,184,0.12)";
      out.push({
        r,
        c,
        x: c * cw,
        y: r * rh,
        w: cw * Math.max(1, m?.cs ?? 1),
        h: rh * Math.max(1, m?.rs ?? 1),
        text: String(t.cells[r]?.[c] ?? ""),
        ...(bg ? { bg } : {}),
        color: header && style === "accent" ? "#ffffff" : sanitizeColor(node.color, "#0f172a"),
        bold: header || (!!t.firstCol && c === 0),
        borderWidth: style === "grid" ? 1.5 : 1,
      });
    }
  }
  return out;
}

/** Met en page le texte d'une cellule (retrait 8 × 3 px, centré verticalement). */
export function layoutTableCell(cell: TableCellBox, node: TableNode, measure: MeasureFn): TextLayout {
  const base = {
    ...baseRunStyle({ fontFamily: sanitizeFontFamily(node.fontFamily), fontSize: node.fontSize, color: cell.color }),
    bold: cell.bold,
  };
  return layoutParagraphs(
    plainParagraphs(cell.text, base),
    base,
    { align: "left", valign: "middle", lineHeight: 1.25, letterSpacing: 0 },
    { w: Math.max(1, cell.w - CELL_PAD_X * 2), h: Math.max(1, cell.h - CELL_PAD_Y * 2) },
    measure,
  );
}

// --- Graphiques ----------------------------------------------------------------------------------

/** Largeur de référence de la mise en page d'un graphique (celle de Présentations/Tableur). */
export const CHART_REF_W = 280;

export interface ChartDrawing {
  prims: Prim[];
  /** Facteur d'échelle de la mise en page vers la boîte du nœud. */
  k: number;
}

/** Primitives du graphique d'un nœud, mises en page à 280 px de large puis agrandies à la boîte. */
export function chartDrawing(node: ChartNode): ChartDrawing | null {
  const c = node.chart;
  if (!c || !Array.isArray(c.labels) || !Array.isArray(c.values)) return null;
  const H = Math.max(60, Math.round((CHART_REF_W * node.h) / Math.max(1, node.w)));
  const lay = layoutChart({
    type: c.kind,
    labels: c.labels,
    series: c.kind === "pie" ? chartSeriesOf(c).slice(0, 1) : chartSeriesOf(c),
    title: c.title,
    opts: c.kind === "bar" && c.stacked ? { grouping: "stacked" } : undefined,
    width: CHART_REF_W,
    height: H,
  });
  if (lay.empty) return null;
  return { prims: lay.prims, k: node.w / CHART_REF_W };
}

/** Style des textes d'un graphique (reprend chart.css / App.css). */
export const CHART_TEXT: Record<Extract<Prim, { k: "text" }>["cls"], { size: number; weight: number; color: string }> =
  {
    label: { size: 9, weight: 400, color: "#64748b" },
    legend: { size: 8, weight: 400, color: "#64748b" },
    title: { size: 11, weight: 600, color: "#0f172a" },
    "axis-title": { size: 9, weight: 400, color: "#64748b" },
    value: { size: 8, weight: 400, color: "#0f172a" },
  };

export const chartLineStyle = (p: Extract<Prim, { k: "line" }>): { stroke: string; width: number } =>
  p.cls === "grid"
    ? { stroke: "#e2e8f0", width: 0.6 }
    : p.cls === "axis"
      ? { stroke: "#cbd5e1", width: 1 }
      : { stroke: sanitizeColor(p.stroke, "#64748b"), width: 1 };

// --- Page ----------------------------------------------------------------------------------------

/** Dimensions CSS de la zone rendue (fonds perdus inclus si demandé) et décalage d'origine. */
export function pageRenderGeometry(
  doc: VisualDoc,
  withBleed: boolean,
): { w: number; h: number; ox: number; oy: number; bleed: number } {
  const { w, h } = artboardPx(doc.artboard);
  const b = withBleed ? bleedPx(doc.artboard) : 0;
  return { w: w + 2 * b, h: h + 2 * b, ox: b, oy: b, bleed: b };
}

const COMPOSITE: Record<BlendMode, GlobalCompositeOperation> = {
  normal: "source-over",
  multiply: "multiply",
  screen: "screen",
  overlay: "overlay",
  darken: "darken",
  lighten: "lighten",
};

interface RC {
  scale: number;
  ox: number;
  oy: number;
  /** Taille du canevas en px de périphérique. */
  cw: number;
  ch: number;
  measure: MeasureFn;
  images: Map<string, ImageSource | undefined>;
  warnings: Set<string>;
  createCanvas?: (w: number, h: number) => LayerCanvas;
  layouts: Map<VisualNode, TextLayout>;
}

function textLayoutOf(rc: RC, node: TextNode): TextLayout {
  let l = rc.layouts.get(node);
  if (!l) {
    l = layoutText(node.html, node.style, { w: node.w, h: node.h }, rc.measure);
    rc.layouts.set(node, l);
  }
  return l;
}

/** Dessine le fond puis tous les nœuds visibles de la page `pageIndex`. */
export async function renderPage(
  ctx: Ctx2D,
  doc: VisualDoc,
  pageIndex: number,
  opts: RenderOptions = {},
): Promise<RenderResult> {
  const page = doc.pages[pageIndex];
  if (!page) throw new RangeError(`La page ${pageIndex + 1} n'existe pas dans ce visuel.`);
  const scale = opts.scale && opts.scale > 0 ? opts.scale : 1;
  const geo = pageRenderGeometry(doc, !!opts.bleed);
  const rc: RC = {
    scale,
    ox: geo.ox,
    oy: geo.oy,
    cw: Math.max(1, Math.round(geo.w * scale)),
    ch: Math.max(1, Math.round(geo.h * scale)),
    measure: opts.measure ?? defaultMeasure,
    images: new Map(),
    warnings: new Set(),
    ...(opts.createCanvas ? { createCanvas: opts.createCanvas } : {}),
    layouts: new Map(),
  };

  // Les images sont décodées AVANT de dessiner : le dessin lui-même est synchrone.
  if (opts.getAssetImage) {
    const ids = new Set<string>();
    for (const n of page.layers) if (n.type === "image" && n.visible && n.assetId) ids.add(n.assetId);
    for (const id of ids) {
      try {
        rc.images.set(id, await opts.getAssetImage(id));
      } catch {
        rc.images.set(id, undefined);
      }
    }
  }

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, rc.cw, rc.ch);
  ctx.setTransform(scale, 0, 0, scale, geo.ox * scale, geo.oy * scale);
  if (!opts.transparent) {
    ctx.fillStyle = sanitizeColor(opts.background ?? page.background ?? doc.artboard.background, "#ffffff");
    const o = geo.bleed ? -geo.bleed : 0;
    ctx.fillRect(o, o, geo.w, geo.h);
  }
  for (const node of page.layers) drawNode(ctx, node, rc);
  ctx.restore();
  return { warnings: [...rc.warnings] };
}

// --- Nœuds ---------------------------------------------------------------------------------------

const hasStroke = (n: VisualNode) =>
  (n.type === "rect" || n.type === "ellipse" || n.type === "path") && !!n.stroke && n.stroke.width > 0;
const hasFill = (n: VisualNode) =>
  (n.type === "rect" || n.type === "ellipse" || n.type === "path") && n.fill.type !== "none";

/** Pose la matrice du nœud : centre, rotation, miroirs (sauf texte), puis origine au coin haut-gauche. */
function applyNodeTransform(ctx: Ctx2D, n: NodeBase & { type: string }): void {
  ctx.translate(n.x + n.w / 2, n.y + n.h / 2);
  if (n.rotation) ctx.rotate((n.rotation * Math.PI) / 180);
  if (n.type !== "text" && (n.flipX || n.flipY)) ctx.scale(n.flipX ? -1 : 1, n.flipY ? -1 : 1);
  ctx.translate(-n.w / 2, -n.h / 2);
}

function drawNode(ctx: Ctx2D, node: VisualNode, rc: RC): void {
  if (!node.visible || node.type === "group" || !(node.w > 0) || !(node.h > 0) || node.opacity <= 0) return;
  const fx = node.effects;
  const blur = fx?.blur && fx.blur > 0 ? fx.blur : 0;
  const shadow = fx?.shadow;
  const effects = blur > 0 || !!shadow;
  const groupOpacity = node.opacity < 1 && hasFill(node) && hasStroke(node);
  const op = COMPOSITE[node.blendMode] ?? "source-over";

  if (effects || groupOpacity) {
    const layer = drawLayered(ctx, node, rc, { blur, shadow, op });
    if (layer) return;
    if (effects)
      rc.warnings.add(`Effets (ombre, flou) de « ${node.name} » simplifiés : calques intermédiaires indisponibles.`);
  }
  ctx.save();
  ctx.globalAlpha = node.opacity;
  ctx.globalCompositeOperation = op;
  if (shadow && !blur) setShadow(ctx, shadow, rc.scale);
  applyNodeTransform(ctx, node);
  paintNode(ctx, node, rc);
  ctx.restore();
}

function setShadow(
  ctx: Ctx2D,
  s: { x: number; y: number; blur: number; color: string; opacity: number },
  scale: number,
): void {
  ctx.shadowColor = withAlpha(sanitizeColor(s.color), s.opacity);
  ctx.shadowOffsetX = s.x * scale;
  ctx.shadowOffsetY = s.y * scale;
  ctx.shadowBlur = Math.max(0, s.blur) * scale;
}

/** Boîte englobante (px CSS, repère de la page) d'un nœud tourné, élargie des traits et contours. */
function nodeBounds(node: VisualNode, rc: RC): { x0: number; y0: number; x1: number; y1: number } {
  let h = node.h;
  if (node.type === "text") h = Math.max(h, textLayoutOf(rc, node).contentHeight);
  const pad =
    (hasStroke(node) ? (node as { stroke: Stroke }).stroke.width : 0) +
    (node.effects?.outline?.width ?? 0) * 2 +
    (node.type === "text" ? (node.style.stroke?.width ?? 0) * 2 + 2 : 0) +
    2;
  const cx = node.x + node.w / 2;
  const cy = node.y + node.h / 2;
  const a = (node.rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const hw = node.w / 2 + pad;
  const top = -node.h / 2 - pad;
  const bottom = -node.h / 2 + h + pad;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [px, py] of [
    [-hw, top],
    [hw, top],
    [hw, bottom],
    [-hw, bottom],
  ] as const) {
    xs.push(cx + px * cos - py * sin);
    ys.push(cy + px * sin + py * cos);
  }
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/**
 * Dessine le nœud dans un calque rogné à sa boîte englobante, puis le composite avec opacité, fusion,
 * flou et ombre portée. Retourne false si les calques sont indisponibles (l'appelant dessine alors en direct).
 */
function drawLayered(
  ctx: Ctx2D,
  node: VisualNode,
  rc: RC,
  fx: {
    blur: number;
    shadow: { x: number; y: number; blur: number; color: string; opacity: number } | undefined;
    op: GlobalCompositeOperation;
  },
): boolean {
  if (!rc.createCanvas) return false;
  const s = rc.scale;
  const b = nodeBounds(node, rc);
  const margin = Math.ceil(fx.blur * 3 * s) + 2;
  const lx = Math.max(0, Math.floor((b.x0 + rc.ox) * s) - margin);
  const ly = Math.max(0, Math.floor((b.y0 + rc.oy) * s) - margin);
  const rx = Math.min(rc.cw, Math.ceil((b.x1 + rc.ox) * s) + margin);
  const ry = Math.min(rc.ch, Math.ceil((b.y1 + rc.oy) * s) + margin);
  if (rx <= lx || ry <= ly) return true; // entièrement hors page : rien à dessiner
  const layer = rc.createCanvas(rx - lx, ry - ly);
  const lctx = layer.getContext("2d");
  if (!lctx) return false;
  lctx.save();
  lctx.setTransform(s, 0, 0, s, rc.ox * s - lx, rc.oy * s - ly);
  applyNodeTransform(lctx, node);
  paintNode(lctx, node, rc);
  lctx.restore();

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = node.opacity;
  ctx.globalCompositeOperation = fx.op;
  if (fx.blur > 0 && "filter" in ctx) ctx.filter = `blur(${fx.blur * s}px)`;
  if (fx.shadow) setShadow(ctx, fx.shadow, s);
  ctx.drawImage(layer as unknown as CanvasImageSource, lx, ly);
  ctx.restore();
  return true;
}

// --- Chemins -------------------------------------------------------------------------------------

function roundRectPath(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  if (r <= 0) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Trace la géométrie sur le contexte. Retourne un Path2D pour les chemins SVG (à passer à fill/stroke/clip), sinon undefined ; null si Path2D manque. */
function tracePath(ctx: Ctx2D, g: Geometry): Path2D | undefined | null {
  ctx.beginPath();
  switch (g.kind) {
    case "rect":
      roundRectPath(ctx, g.x, g.y, g.w, g.h, g.r);
      return undefined;
    case "ellipse":
      ctx.ellipse(g.cx, g.cy, Math.max(0.01, g.rx), Math.max(0.01, g.ry), 0, 0, Math.PI * 2);
      return undefined;
    case "poly":
      g.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      return undefined;
    case "line":
      ctx.moveTo(g.x1, g.y1);
      ctx.lineTo(g.x2, g.y2);
      return undefined;
    case "path":
      return typeof Path2D === "undefined" ? null : new Path2D(g.d);
  }
}

function fillGeom(ctx: Ctx2D, g: Geometry, rc: RC): void {
  const p = tracePath(ctx, g);
  if (p === null) rc.warnings.add("Chemins vectoriels non pris en charge par ce navigateur (Path2D).");
  else if (p) ctx.fill(p);
  else ctx.fill();
}

function strokeGeom(ctx: Ctx2D, g: Geometry, rc: RC): void {
  const p = tracePath(ctx, g);
  if (p === null) rc.warnings.add("Chemins vectoriels non pris en charge par ce navigateur (Path2D).");
  else if (p) ctx.stroke(p);
  else ctx.stroke();
}

function clipGeom(ctx: Ctx2D, g: Geometry, rc: RC): void {
  const p = tracePath(ctx, g);
  if (p === null) rc.warnings.add("Chemins vectoriels non pris en charge par ce navigateur (Path2D).");
  else if (p) ctx.clip(p);
  else ctx.clip();
}

/** Applique un trait au contexte (épaisseur, couleur, pointillés, extrémités). */
function setStroke(ctx: Ctx2D, st: Stroke, widthOverride?: number): void {
  ctx.strokeStyle = sanitizeColor(st.color);
  ctx.lineWidth = widthOverride ?? Math.max(0.01, st.width);
  ctx.lineCap = st.cap === "round" ? "round" : "butt";
  ctx.lineJoin = "round";
  ctx.setLineDash(dashArray(st));
}

/** Remplissage canevas (couleur ou dégradé) ; null pour « aucun ». */
function paintFor(ctx: Ctx2D, fill: Fill, w: number, h: number): string | CanvasGradient | null {
  if (fill.type === "none") return null;
  if (fill.type === "solid") return sanitizeColor(fill.color);
  const stops = gradientStops(fill.stops);
  if (stops.length === 0) return null;
  let g: CanvasGradient;
  if (fill.type === "linear") {
    const p = linearGradientPoints(fill.angle, w, h);
    g = ctx.createLinearGradient(p.x1, p.y1, p.x2, p.y2);
  } else {
    g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, radialGradientRadius(w, h));
  }
  for (const s of stops) g.addColorStop(s.offset, s.color);
  return g;
}

// --- Peinture par type ---------------------------------------------------------------------------

function paintNode(ctx: Ctx2D, node: VisualNode, rc: RC): void {
  if (node.type === "group") return;
  if (node.mask) clipGeom(ctx, maskGeometry(node.mask, node.w, node.h), rc);
  switch (node.type) {
    case "rect":
    case "ellipse":
    case "path":
      paintShape(ctx, node, rc);
      break;
    case "text":
      paintText(ctx, node, rc);
      break;
    case "image":
      outlineBox(ctx, node, rc);
      paintImage(ctx, node, rc);
      break;
    case "table":
      outlineBox(ctx, node, rc);
      paintTable(ctx, node, rc);
      break;
    case "chart":
      outlineBox(ctx, node, rc);
      paintChart(ctx, node, rc);
      break;
  }
}

/** Contour extérieur d'un nœud non vectoriel : trait autour de la silhouette de sa boîte, sous le contenu. */
function outlineBox(ctx: Ctx2D, node: VisualNode, rc: RC): void {
  const o = node.effects?.outline;
  if (!o || !(o.width > 0)) return;
  ctx.save();
  ctx.strokeStyle = sanitizeColor(o.color);
  ctx.lineWidth = o.width * 2;
  ctx.lineJoin = "round";
  strokeGeom(ctx, maskGeometry(node.mask, node.w, node.h), rc);
  ctx.restore();
}

function paintShape(ctx: Ctx2D, node: VisualNode & { type: "rect" | "ellipse" | "path" }, rc: RC): void {
  const g = geometryOf(node);
  if (!g) {
    rc.warnings.add(`Forme « ${node.name} » ignorée : chemin vectoriel invalide.`);
    return;
  }
  const st = node.stroke && node.stroke.width > 0 ? node.stroke : undefined;
  const o = node.effects?.outline;
  if (o && o.width > 0) {
    ctx.save();
    setStroke(
      ctx,
      { color: o.color, width: (st?.width ?? 0) + o.width * 2, cap: st?.cap },
      (st?.width ?? 0) + o.width * 2,
    );
    strokeGeom(ctx, g, rc);
    ctx.restore();
  }
  if (g.kind !== "line") {
    const paint = paintFor(ctx, node.fill, node.w, node.h);
    if (paint) {
      ctx.fillStyle = paint;
      fillGeom(ctx, g, rc);
    }
  }
  if (!st) return;
  ctx.save();
  setStroke(ctx, st);
  if (g.kind === "line") {
    const l = lineWithArrows(g, st);
    strokeGeom(ctx, { kind: "line", x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2 }, rc);
    ctx.setLineDash([]);
    ctx.fillStyle = sanitizeColor(st.color);
    for (const head of l.heads) {
      ctx.beginPath();
      if (head.kind === "dot") ctx.arc(head.cx, head.cy, head.r, 0, Math.PI * 2);
      else head.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.fill();
    }
  } else strokeGeom(ctx, g, rc);
  ctx.restore();
}

/** Dessine un morceau de texte, en gérant l'espacement des lettres même sans `ctx.letterSpacing`. */
function fillOrStrokeRun(ctx: Ctx2D, run: PlacedRun, mode: "fill" | "stroke"): void {
  const native = "letterSpacing" in (ctx as object);
  if (native) (ctx as unknown as { letterSpacing: string }).letterSpacing = `${run.letterSpacing}px`;
  if (!run.letterSpacing || native) {
    if (mode === "fill") ctx.fillText(run.text, run.x, run.y);
    else ctx.strokeText(run.text, run.x, run.y);
  } else {
    // Repli : caractère par caractère avec avance manuelle.
    let x = run.x;
    for (const ch of run.text) {
      if (mode === "fill") ctx.fillText(ch, x, run.y);
      else ctx.strokeText(ch, x, run.y);
      x += ctx.measureText(ch).width + run.letterSpacing;
    }
  }
}

/** Dessine une mise en page de texte : contour (optionnel), remplissage, soulignement, barré. */
function drawLayout(
  ctx: Ctx2D,
  layout: TextLayout,
  opts: {
    stroke?: { width: number; color: string };
    shadow?: { x: number; y: number; blur: number; color: string; opacity: number };
    scale: number;
    color?: string;
  },
): void {
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.lineJoin = "round";
  const pass = (mode: "fill" | "stroke", withShadow: boolean) => {
    ctx.save();
    if (withShadow && opts.shadow) setShadow(ctx, opts.shadow, opts.scale);
    if (mode === "stroke" && opts.stroke) {
      ctx.strokeStyle = sanitizeColor(opts.stroke.color);
      ctx.lineWidth = opts.stroke.width * 2;
    }
    for (const line of layout.lines) {
      for (const run of line.runs) {
        if (!run.text) continue;
        ctx.font = run.font;
        if (mode === "fill") {
          ctx.fillStyle = sanitizeColor(opts.color ?? run.color);
          fillOrStrokeRun(ctx, run, "fill");
          const th = Math.max(1, run.fontSize / 16);
          if (run.underline) ctx.fillRect(run.x, run.y + run.fontSize * 0.12, run.width, th);
          if (run.strike) ctx.fillRect(run.x, run.y - run.fontSize * 0.3, run.width, th);
        } else fillOrStrokeRun(ctx, run, "stroke");
      }
    }
    ctx.restore();
  };
  if (opts.stroke && opts.stroke.width > 0) {
    pass("stroke", true);
    pass("fill", false);
  } else pass("fill", true);
}

function paintText(ctx: Ctx2D, node: TextNode, rc: RC): void {
  if (node.fill) {
    const paint = paintFor(ctx, node.fill, node.w, node.h);
    if (paint) {
      ctx.fillStyle = paint;
      ctx.fillRect(0, 0, node.w, node.h);
    }
  }
  const layout = textLayoutOf(rc, node);
  const o = node.effects?.outline;
  // Le contour extérieur d'un texte suit les lettres ; il s'ajoute au contour propre du style.
  const stroke =
    node.style.stroke && node.style.stroke.width > 0
      ? node.style.stroke
      : o && o.width > 0
        ? { width: o.width, color: o.color }
        : undefined;
  drawLayout(ctx, layout, {
    ...(stroke ? { stroke } : {}),
    ...(node.style.shadow ? { shadow: node.style.shadow } : {}),
    scale: rc.scale,
  });
}

function imageSize(img: ImageSource): { w: number; h: number } {
  const a = img as {
    naturalWidth?: number;
    naturalHeight?: number;
    displayWidth?: number;
    displayHeight?: number;
    width: number;
    height: number;
  };
  return { w: a.naturalWidth || a.displayWidth || a.width, h: a.naturalHeight || a.displayHeight || a.height };
}

function paintImage(ctx: Ctx2D, node: VisualNode & { type: "image" }, rc: RC): void {
  if (!node.assetId) return; // emplacement d'image vide : jamais dessiné à l'export
  const img = rc.images.get(node.assetId);
  if (!img) {
    rc.warnings.add(`Image « ${node.name} » introuvable : ignorée.`);
    return;
  }
  const { w: sw, h: sh } = imageSize(img);
  if (!(sw > 0) || !(sh > 0)) return;
  const p = imagePlacement(sw, sh, node.crop, node.fit, node.w, node.h);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, node.w, node.h);
  ctx.clip();
  ctx.drawImage(img, p.sx, p.sy, p.sw, p.sh, p.dx, p.dy, p.dw, p.dh);
  ctx.restore();
}

function paintTable(ctx: Ctx2D, node: TableNode, rc: RC): void {
  for (const cell of tableCells(node)) {
    if (cell.bg) {
      ctx.fillStyle = cell.bg;
      ctx.fillRect(cell.x, cell.y, cell.w, cell.h);
    }
    ctx.save();
    ctx.strokeStyle = TABLE_BORDER;
    ctx.lineWidth = cell.borderWidth;
    ctx.strokeRect(cell.x + 0.5, cell.y + 0.5, Math.max(0, cell.w - 1), Math.max(0, cell.h - 1));
    ctx.restore();
    if (!cell.text) continue;
    const layout = layoutTableCell(cell, node, rc.measure);
    ctx.save();
    ctx.beginPath();
    ctx.rect(cell.x, cell.y, cell.w, cell.h);
    ctx.clip();
    ctx.translate(cell.x + CELL_PAD_X, cell.y + CELL_PAD_Y);
    drawLayout(ctx, layout, { scale: rc.scale });
    ctx.restore();
  }
}

function paintChart(ctx: Ctx2D, node: ChartNode, rc: RC): void {
  const d = chartDrawing(node);
  if (!d) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, node.w, node.h);
  ctx.clip();
  ctx.scale(d.k, d.k);
  for (const p of d.prims) drawChartPrim(ctx, p, rc);
  ctx.restore();
}

function drawChartPrim(ctx: Ctx2D, p: Prim, rc: RC): void {
  switch (p.k) {
    case "rect":
      ctx.fillStyle = sanitizeColor(p.fill);
      if (p.rx) {
        ctx.beginPath();
        roundRectPath(ctx, p.x, p.y, p.w, p.h, Math.min(p.rx, p.w / 2, p.h / 2));
        ctx.fill();
      } else ctx.fillRect(p.x, p.y, p.w, p.h);
      break;
    case "line": {
      const st = chartLineStyle(p);
      ctx.save();
      ctx.strokeStyle = st.stroke;
      ctx.lineWidth = st.width;
      ctx.setLineDash(p.dash ? [5, 3] : []);
      ctx.beginPath();
      ctx.moveTo(p.x1, p.y1);
      ctx.lineTo(p.x2, p.y2);
      ctx.stroke();
      ctx.restore();
      break;
    }
    case "poly":
      ctx.save();
      ctx.strokeStyle = sanitizeColor(p.stroke);
      ctx.lineWidth = p.w;
      ctx.lineJoin = "round";
      ctx.setLineDash(p.dash ? [5, 3] : []);
      ctx.beginPath();
      p.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
      ctx.restore();
      break;
    case "path": {
      if (typeof Path2D === "undefined") {
        rc.warnings.add("Chemins vectoriels non pris en charge par ce navigateur (Path2D).");
        break;
      }
      ctx.save();
      ctx.globalAlpha = ctx.globalAlpha * (p.opacity ?? 1);
      ctx.fillStyle = sanitizeColor(p.fill);
      ctx.fill(new Path2D(p.d));
      ctx.restore();
      break;
    }
    case "circle":
      ctx.fillStyle = sanitizeColor(p.fill);
      ctx.beginPath();
      ctx.arc(p.cx, p.cy, p.r, 0, Math.PI * 2);
      ctx.fill();
      break;
    case "text": {
      const st = CHART_TEXT[p.cls];
      ctx.save();
      ctx.font = `${st.weight} ${st.size}px ${FALLBACK_FAMILY}`;
      ctx.fillStyle = st.color;
      ctx.textBaseline = "alphabetic";
      ctx.textAlign = p.anchor === "middle" ? "center" : p.anchor === "end" ? "right" : "left";
      if (p.rotate) {
        ctx.translate(p.x, p.y);
        ctx.rotate((p.rotate * Math.PI) / 180);
        ctx.fillText(p.text, 0, 0);
      } else ctx.fillText(p.text, p.x, p.y);
      ctx.restore();
      break;
    }
  }
}
