/**
 * Elium Studio — document `VisualDoc` : un artboard commun, des pages, des assets référencés.
 * Limite V1 (documentée) : le format d'artboard est COMMUN à toutes les pages du document.
 */
import type { AssetRef } from "./assets";
import type {
  BrandKit,
  ChartNode,
  EllipseNode,
  Fill,
  GroupNode,
  ImageNode,
  NodeBase,
  PathNode,
  RectNode,
  ShapeKind,
  TableNode,
  TextBoxStyle,
  TextNode,
  TextStyle,
  VisualNode,
} from "./nodes";
import { NODE_TYPES, BLEND_MODES } from "./nodes";
import { ARTBOARD_LIMITS, clampArtboardSize, presetById, type Unit } from "./units";
import { sanitizeRichHtml } from "../../canvas-kit/sanitize";

export const VISUAL_DOC_VERSION = 1;
export const NODE_MARKER = "eliumVisual";

export type VisualMode = "design" | "retouch";

export interface Artboard {
  width: number;
  height: number;
  unit: Unit;
  dpi: number;
  background: string;
  /** Fond perdu, dans l'unité de l'artboard. */
  bleed?: number;
}

export interface VisualPage {
  id: string;
  name: string;
  /** Ordre = z-order (le dernier est au premier plan). */
  layers: VisualNode[];
  /** Fond propre à la page (sinon celui de l'artboard). */
  background?: string;
}

export interface VisualDoc {
  version: typeof VISUAL_DOC_VERSION;
  mode: VisualMode;
  artboard: Artboard;
  pages: VisualPage[];
  assets: AssetRef[];
  brand?: BrandKit;
  textStyles?: TextStyle[];
  /** Mode Retouche : document raster (voir visual/raster). Absent en mode design. */
  raster?: unknown;
}

// --- Identifiants --------------------------------------------------------------------------------

let counter = 0;
export function newId(prefix = "n"): string {
  const rnd =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}-${rnd}${(counter++ % 36).toString(36)}`;
}

// --- Styles de texte par défaut ------------------------------------------------------------------

export const DEFAULT_FONT = "Inter, system-ui, sans-serif";

export const baseTextStyle = (over: Partial<TextBoxStyle> = {}): TextBoxStyle => ({
  fontFamily: DEFAULT_FONT,
  fontSize: 24,
  color: "#0f172a",
  align: "left",
  valign: "top",
  lineHeight: 1.25,
  letterSpacing: 0,
  ...over,
});

export function defaultTextStyles(): TextStyle[] {
  return [
    { id: "title", name: "Titre", style: baseTextStyle({ fontSize: 64, bold: true, lineHeight: 1.1 }) },
    { id: "subtitle", name: "Sous-titre", style: baseTextStyle({ fontSize: 36, color: "#334155", lineHeight: 1.2 }) },
    { id: "body", name: "Corps", style: baseTextStyle({ fontSize: 22 }) },
    { id: "caption", name: "Légende", style: baseTextStyle({ fontSize: 14, color: "#64748b", italic: true }) },
  ];
}

// --- Fabrique de documents ---------------------------------------------------------------------

export interface NewDocOptions {
  presetId?: string;
  width?: number;
  height?: number;
  unit?: Unit;
  dpi?: number;
  background?: string;
  bleed?: number;
  pages?: number;
}

export function createVisualDoc(opts: NewDocOptions = {}): VisualDoc {
  const preset = presetById(opts.presetId ?? "a4-landscape");
  const unit = opts.unit ?? preset?.unit ?? "px";
  const artboard: Artboard = {
    width: clampArtboardSize(opts.width ?? preset?.width ?? 1080, unit),
    height: clampArtboardSize(opts.height ?? preset?.height ?? 1080, unit),
    unit,
    dpi: Math.min(ARTBOARD_LIMITS.dpi.max, Math.max(ARTBOARD_LIMITS.dpi.min, opts.dpi ?? preset?.dpi ?? 72)),
    background: opts.background ?? "#ffffff",
    ...((opts.bleed ?? preset?.bleed) ? { bleed: opts.bleed ?? preset?.bleed } : {}),
  };
  const n = Math.max(1, Math.min(200, opts.pages ?? 1));
  return {
    version: VISUAL_DOC_VERSION,
    mode: "design",
    artboard,
    pages: Array.from({ length: n }, (_, i) => createPage(`Page ${i + 1}`)),
    assets: [],
    textStyles: defaultTextStyles(),
  };
}

export function createPage(name = "Page"): VisualPage {
  return { id: newId("p"), name, layers: [] };
}

// --- Fabrique de nœuds ---------------------------------------------------------------------------

export const solid = (color: string): Fill => ({ type: "solid", color });

function base(name: string, x: number, y: number, w: number, h: number): NodeBase {
  return {
    id: newId(),
    name,
    x,
    y,
    w,
    h,
    rotation: 0,
    opacity: 1,
    blendMode: "normal",
    visible: true,
    locked: false,
  };
}

export function newRect(x: number, y: number, w: number, h: number, fill = "#bfdbfe"): RectNode {
  return { ...base("Rectangle", x, y, w, h), type: "rect", fill: solid(fill), radius: 0 };
}

export function newEllipse(x: number, y: number, w: number, h: number, fill = "#bfdbfe"): EllipseNode {
  return { ...base("Ellipse", x, y, w, h), type: "ellipse", fill: solid(fill) };
}

const SHAPE_NAMES: Record<ShapeKind, string> = {
  rect: "Rectangle",
  roundRect: "Rectangle arrondi",
  ellipse: "Ellipse",
  triangle: "Triangle",
  line: "Ligne",
  arrow: "Flèche",
  diamond: "Losange",
  star: "Étoile",
  pentagon: "Pentagone",
  hexagon: "Hexagone",
  chevron: "Chevron",
  cloud: "Nuage",
  heart: "Cœur",
};

export function newShape(shape: ShapeKind, x: number, y: number, w: number, h: number): VisualNode {
  if (shape === "rect") return newRect(x, y, w, h);
  if (shape === "ellipse") return newEllipse(x, y, w, h);
  const line = shape === "line" || shape === "arrow";
  const node: PathNode = {
    ...base(SHAPE_NAMES[shape], x, y, w, line ? Math.max(h, 4) : h),
    type: "path",
    shape,
    fill: line ? { type: "none" } : solid("#bfdbfe"),
    stroke: { color: "#2563eb", width: 3, endArrow: shape === "arrow" ? "arrow" : "none", cap: "round" },
    ...(shape === "roundRect" ? { radius: 12 } : {}),
  };
  return node;
}

export function newText(
  x: number,
  y: number,
  w: number,
  h: number,
  html = "<p>Votre texte</p>",
  style?: Partial<TextBoxStyle>,
): TextNode {
  return { ...base("Texte", x, y, w, h), type: "text", html: sanitizeRichHtml(html), style: baseTextStyle(style) };
}

export function newImage(asset: AssetRef, x: number, y: number, w: number, h: number): ImageNode {
  return {
    ...base(asset.name || "Image", x, y, w, h),
    type: "image",
    assetId: asset.id,
    fit: "cover",
    ...(asset.alt ? { alt: asset.alt } : {}),
  };
}

export function newTable(x: number, y: number, rows = 3, cols = 3): TableNode {
  return {
    ...base("Tableau", x, y, cols * 140, rows * 44),
    type: "table",
    table: {
      rows,
      cols,
      cells: Array.from({ length: rows }, () => Array.from({ length: cols }, () => "")),
      style: "banded",
      headerRow: true,
    },
    fontSize: 16,
    color: "#0f172a",
    fontFamily: DEFAULT_FONT,
  };
}

export function newChart(x: number, y: number, kind: "bar" | "line" | "pie" = "bar"): ChartNode {
  return {
    ...base("Graphique", x, y, 420, 280),
    type: "chart",
    chart: { kind, labels: ["A", "B", "C"], values: [4, 7, 3], title: "Graphique" },
  };
}

export function newGroup(members: VisualNode[]): GroupNode {
  const x0 = Math.min(...members.map((m) => m.x));
  const y0 = Math.min(...members.map((m) => m.y));
  const x1 = Math.max(...members.map((m) => m.x + m.w));
  const y1 = Math.max(...members.map((m) => m.y + m.h));
  return { ...base("Groupe", x0, y0, x1 - x0, y1 - y0), type: "group" };
}

// --- Validation / normalisation (donnée non fiable : fichier ouvert, import, restauration) ---------

export class VisualDocError extends Error {}

const num = (v: unknown, d: number, lo = -1e6, hi = 1e6) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
const str = (v: unknown, d: string, max = 2000) => (typeof v === "string" ? v.slice(0, max) : d);
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);

function normalizeFill(raw: unknown, fallback: Fill): Fill {
  const f = raw as Fill | null | undefined;
  if (!f || typeof f !== "object") return fallback;
  if (f.type === "none") return { type: "none" };
  if (f.type === "solid") return { type: "solid", color: str(f.color, "#000000", 64) };
  if ((f.type === "linear" || f.type === "radial") && Array.isArray(f.stops) && f.stops.length >= 2) {
    const stops = f.stops
      .slice(0, 12)
      .map((s) => ({ offset: num(s?.offset, 0, 0, 1), color: str(s?.color, "#000000", 64) }));
    return f.type === "linear"
      ? { type: "linear", angle: num((f as { angle?: number }).angle, 90, -360, 360), stops }
      : { type: "radial", stops };
  }
  return fallback;
}

function normalizeNode(raw: unknown): VisualNode | null {
  const n = raw as Partial<VisualNode> & Record<string, unknown>;
  if (!n || typeof n !== "object" || !NODE_TYPES.includes(n.type as VisualNode["type"])) return null;
  const common: NodeBase = {
    id: str(n.id, newId(), 80) || newId(),
    name: str(n.name, "Calque", 200),
    x: num(n.x, 0),
    y: num(n.y, 0),
    w: Math.max(1, num(n.w, 100, 0, 1e5)),
    h: Math.max(1, num(n.h, 100, 0, 1e5)),
    rotation: num(n.rotation, 0, -360, 360),
    opacity: num(n.opacity, 1, 0, 1),
    blendMode: BLEND_MODES.includes(n.blendMode as never) ? (n.blendMode as NodeBase["blendMode"]) : "normal",
    visible: bool(n.visible, true),
    locked: bool(n.locked, false),
    ...(n.mask && typeof n.mask === "object" ? { mask: n.mask as NodeBase["mask"] } : {}),
    ...(n.effects && typeof n.effects === "object" ? { effects: n.effects as NodeBase["effects"] } : {}),
    ...(typeof n.groupId === "string" ? { groupId: n.groupId } : {}),
    ...(n.flipX ? { flipX: true } : {}),
    ...(n.flipY ? { flipY: true } : {}),
  };
  switch (n.type) {
    case "group":
      return { ...common, type: "group", ...(n.collapsed ? { collapsed: true } : {}) };
    case "rect":
      return {
        ...common,
        type: "rect",
        fill: normalizeFill(n.fill, solid("#bfdbfe")),
        ...(n.stroke ? { stroke: n.stroke as RectNode["stroke"] } : {}),
        radius: num(n.radius, 0, 0, 1e4),
      };
    case "ellipse":
      return {
        ...common,
        type: "ellipse",
        fill: normalizeFill(n.fill, solid("#bfdbfe")),
        ...(n.stroke ? { stroke: n.stroke as EllipseNode["stroke"] } : {}),
      };
    case "path":
      return {
        ...common,
        type: "path",
        ...(n.shape ? { shape: n.shape as ShapeKind } : {}),
        ...(typeof n.d === "string" ? { d: n.d.slice(0, 200_000) } : {}),
        ...(n.viewBox ? { viewBox: n.viewBox as PathNode["viewBox"] } : {}),
        fill: normalizeFill(n.fill, solid("#bfdbfe")),
        ...(n.stroke ? { stroke: n.stroke as PathNode["stroke"] } : {}),
        ...(typeof n.radius === "number" ? { radius: n.radius } : {}),
      };
    case "text": {
      const style = { ...baseTextStyle(), ...((n.style as object) ?? {}) } as TextBoxStyle;
      return {
        ...common,
        type: "text",
        html: sanitizeRichHtml(str(n.html, "", 200_000)),
        style,
        ...(n.fill ? { fill: normalizeFill(n.fill, { type: "none" }) } : {}),
      };
    }
    case "image": {
      const assetId = str(n.assetId, "", 64);
      return {
        ...common,
        type: "image",
        assetId,
        fit: n.fit === "contain" || n.fit === "fill" ? n.fit : "cover",
        ...(n.crop ? { crop: n.crop as ImageNode["crop"] } : {}),
        ...(typeof n.alt === "string" ? { alt: n.alt.slice(0, 500) } : {}),
        ...(n.decorative ? { decorative: true } : {}),
      };
    }
    case "table":
      return {
        ...common,
        type: "table",
        table: n.table as TableNode["table"],
        fontSize: num(n.fontSize, 16, 4, 400),
        color: str(n.color, "#0f172a", 64),
        fontFamily: str(n.fontFamily, DEFAULT_FONT, 200),
      };
    case "chart":
      return { ...common, type: "chart", chart: n.chart as ChartNode["chart"] };
  }
  return null;
}

/** Normalise un document lu depuis une source non fiable. Lève `VisualDocError` si la structure est inexploitable. */
export function validateVisualDoc(raw: unknown): VisualDoc {
  const d = raw as Partial<VisualDoc> | null;
  if (!d || typeof d !== "object") throw new VisualDocError("Visuel illisible : structure inattendue.");
  if (d.version !== VISUAL_DOC_VERSION)
    throw new VisualDocError(
      `Version de visuel non prise en charge : ${String((d as { version?: unknown }).version)}.`,
    );
  const ab = d.artboard as Partial<Artboard> | undefined;
  if (!ab || typeof ab !== "object") throw new VisualDocError("Visuel illisible : artboard manquant.");
  const unit: Unit = ab.unit === "mm" ? "mm" : "px";
  const artboard: Artboard = {
    width: clampArtboardSize(num(ab.width, 1080), unit),
    height: clampArtboardSize(num(ab.height, 1080), unit),
    unit,
    dpi: num(ab.dpi, 72, ARTBOARD_LIMITS.dpi.min, ARTBOARD_LIMITS.dpi.max),
    background: str(ab.background, "#ffffff", 64),
    ...(ab.bleed ? { bleed: num(ab.bleed, 0, 0, 100) } : {}),
  };
  if (!Array.isArray(d.pages) || d.pages.length === 0) throw new VisualDocError("Visuel illisible : aucune page.");
  if (d.pages.length > 500) throw new VisualDocError("Visuel illisible : trop de pages.");
  const seen = new Set<string>();
  const pages: VisualPage[] = d.pages.map((p, i) => {
    const layers: VisualNode[] = [];
    for (const rawNode of Array.isArray(p?.layers) ? p.layers.slice(0, 20_000) : []) {
      const node = normalizeNode(rawNode);
      if (!node) continue;
      while (seen.has(node.id)) node.id = newId();
      seen.add(node.id);
      layers.push(node);
    }
    return {
      id: str(p?.id, newId("p"), 80),
      name: str(p?.name, `Page ${i + 1}`, 200),
      layers,
      ...(typeof p?.background === "string" ? { background: p.background } : {}),
    };
  });
  const assets: AssetRef[] = (Array.isArray(d.assets) ? d.assets : [])
    .filter((a): a is AssetRef => !!a && typeof a.id === "string" && /^[0-9a-f]{64}$/.test(a.id))
    .slice(0, 1000)
    .map((a) => ({
      id: a.id,
      name: str(a.name, "image", 200),
      mime: str(a.mime, "application/octet-stream", 100),
      size: num(a.size, 0, 0, 1e10),
      width: num(a.width, 1, 1, 1e5),
      height: num(a.height, 1, 1, 1e5),
      kind: "image",
      ...(a.alt ? { alt: str(a.alt, "", 500) } : {}),
    }));
  return {
    version: VISUAL_DOC_VERSION,
    mode: d.mode === "retouch" ? "retouch" : "design",
    artboard,
    pages,
    assets,
    ...(d.brand ? { brand: d.brand } : {}),
    textStyles: Array.isArray(d.textStyles) && d.textStyles.length ? d.textStyles : defaultTextStyles(),
    ...(d.raster !== undefined ? { raster: d.raster } : {}),
  };
}

/** Ids d'assets utilisés par les pages (pour le ramasse-miettes des ressources). */
export function usedAssetIds(doc: VisualDoc): Set<string> {
  const ids = new Set<string>();
  for (const p of doc.pages) for (const n of p.layers) if (n.type === "image" && n.assetId) ids.add(n.assetId);
  for (const id of doc.brand?.logos ?? []) ids.add(id);
  // Mode Retouche : pixels des calques et masques (voir raster/model/doc.ts, lecture défensive).
  const layers = (doc.raster as { layers?: Array<{ assetId?: unknown; maskAssetId?: unknown }> } | undefined)?.layers;
  if (Array.isArray(layers))
    for (const l of layers)
      for (const id of [l?.assetId, l?.maskAssetId])
        if (typeof id === "string" && /^[0-9a-f]{64}$/.test(id)) ids.add(id);
  return ids;
}

/** Texte brut de tous les nœuds texte (recherche plein texte). */
export function visualText(doc: VisualDoc, htmlToText: (h: string) => string): string {
  const parts: string[] = [];
  for (const p of doc.pages) {
    parts.push(p.name);
    for (const n of p.layers) {
      if (n.type === "text") parts.push(htmlToText(n.html));
      else if (n.type === "image" && n.alt) parts.push(n.alt);
      else if (n.type === "table") for (const row of n.table.cells) parts.push(row.join(" "));
      else if (n.type === "chart" && n.chart.title) parts.push(n.chart.title);
    }
  }
  // Mode Retouche : texte reconnu par l'OCR, seulement si l'utilisateur l'a lancé.
  const ocr = (doc.raster as { ocr?: { text?: unknown } } | undefined)?.ocr?.text;
  if (typeof ocr === "string" && ocr) parts.push(ocr);
  return parts.filter(Boolean).join("\n");
}
