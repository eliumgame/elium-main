/**
 * Elium Studio — sérialisation d'une page en SVG fidèle.
 *
 * `pageToSvg` produit une chaîne SVG autonome : un `<g transform>` par nœud, de vrais éléments SVG
 * pour les formes, les images embarquées en data URL, le texte en `<text>/<tspan>` (lignes issues de
 * text-layout), des dégradés et des filtres pour les effets. Tout texte ou identifiant venant du
 * document est échappé (XML) ; les couleurs et familles de polices sont assainies ; les identifiants
 * de dégradés/filtres/découpes sont générés (jamais issus des données).
 *
 * Les fonctions de géométrie viennent de render-canvas.ts : canevas et SVG partagent les mêmes calculs.
 */
import type { VisualDoc } from "../model/doc";
import type { ChartNode, Fill, ImageNode, Shadow, Stroke, TableNode, TextNode, VisualNode } from "../model/nodes";
import catalog from "../../ui/font-catalog.json";
import {
  layoutText,
  defaultMeasure,
  primaryFamily,
  sanitizeColor,
  FALLBACK_FAMILY,
  type MeasureFn,
  type PlacedRun,
  type TextLayout,
} from "./text-layout";
import {
  CELL_PAD_X,
  CELL_PAD_Y,
  CHART_TEXT,
  TABLE_BORDER,
  chartDrawing,
  chartLineStyle,
  geometryOf,
  gradientStops,
  imagePlacement,
  layoutTableCell,
  linearGradientPoints,
  lineWithArrows,
  maskGeometry,
  pageRenderGeometry,
  parseColor,
  radialGradientRadius,
  dashArray,
  tableCells,
  transformPathData,
  type Geometry,
} from "./render-canvas";

export interface SvgOptions {
  /** Inclure les fonds perdus (la zone du SVG s'agrandit de `bleed` de chaque côté). */
  withBleed?: boolean;
  /** Pas de rectangle de fond. */
  transparent?: boolean;
  /** Surcharge la couleur de fond. */
  background?: string;
  /** Octets d'un asset (synchrone : l'appelant les a préchargés). */
  getAssetBytes?: (hash: string) => Uint8Array | undefined;
  /** Mesure du texte pour la coupe des lignes. */
  measure?: MeasureFn;
}

export interface SvgResult {
  svg: string;
  warnings: string[];
}

// --- Échappement et nombres ----------------------------------------------------------------------

/** Échappe pour un contenu ou une valeur d'attribut XML ; supprime les caractères interdits en XML 1.0. */
export function xmlEscape(s: string): string {
  return String(s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const n = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : "0");

const CATALOG_FONTS = new Set((catalog as { name: string }[]).map((f) => f.name.toLowerCase()));
const GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "emoji",
  "math",
]);

/** La famille est-elle fournie par l'application (catalogue local) ou générique ? */
export function isKnownFont(family: string): boolean {
  const f = family.toLowerCase();
  return !f || GENERIC_FAMILIES.has(f) || CATALOG_FONTS.has(f);
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// --- Contexte de sérialisation -------------------------------------------------------------------

interface SC {
  defs: string[];
  warnings: Set<string>;
  fonts: Set<string>;
  seq: number;
  measure: MeasureFn;
  doc: VisualDoc;
  getAssetBytes?: (hash: string) => Uint8Array | undefined;
  view: { x: number; y: number; w: number; h: number };
}

const uid = (c: SC, prefix: string) => `elium-${prefix}${++c.seq}`;

/** Couleur SVG 1.1 (rgb + opacité séparée) : les outils anciens ignorent rgba() et #rrggbbaa. */
function paint(color: string): { value: string; opacity?: number } {
  const safe = sanitizeColor(color);
  const p = parseColor(safe);
  if (!p) return { value: safe };
  const value = `rgb(${Math.round(p.r)},${Math.round(p.g)},${Math.round(p.b)})`;
  return p.a < 1 ? { value, opacity: Math.round(p.a * 1000) / 1000 } : { value };
}

/** Attribut de remplissage ou de trait pour une couleur (`fill="…" fill-opacity="…"`). */
function colorAttr(name: "fill" | "stroke", color: string): string {
  const p = paint(color);
  return `${name}="${xmlEscape(p.value)}"${p.opacity !== undefined ? ` ${name}-opacity="${p.opacity}"` : ""}`;
}

/** Attribut `fill` pour un Fill (définit un dégradé dans <defs> si besoin). */
function fillAttr(c: SC, fill: Fill, w: number, h: number): string {
  if (fill.type === "none") return `fill="none"`;
  if (fill.type === "solid") return colorAttr("fill", fill.color);
  const stops = gradientStops(fill.stops);
  if (!stops.length) return `fill="none"`;
  const id = uid(c, "g");
  const stopsXml = stops
    .map((s) => {
      const p = paint(s.color);
      return `<stop offset="${n(s.offset)}" stop-color="${xmlEscape(p.value)}"${p.opacity !== undefined ? ` stop-opacity="${p.opacity}"` : ""}/>`;
    })
    .join("");
  if (fill.type === "linear") {
    const g = linearGradientPoints(fill.angle, w, h);
    c.defs.push(
      `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${n(g.x1)}" y1="${n(g.y1)}" x2="${n(g.x2)}" y2="${n(g.y2)}">${stopsXml}</linearGradient>`,
    );
  } else {
    c.defs.push(
      `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${n(w / 2)}" cy="${n(h / 2)}" r="${n(radialGradientRadius(w, h))}">${stopsXml}</radialGradient>`,
    );
  }
  return `fill="url(#${id})"`;
}

function strokeAttrs(st: Stroke, width = st.width): string {
  const dash = dashArray(st);
  return [
    colorAttr("stroke", st.color),
    `stroke-width="${n(Math.max(0.01, width))}"`,
    `stroke-linecap="${st.cap === "round" ? "round" : "butt"}"`,
    `stroke-linejoin="round"`,
    dash.length ? `stroke-dasharray="${dash.map(n).join(" ")}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

// --- Géométrie -----------------------------------------------------------------------------------

function geomSvg(g: Geometry, attrs: string): string {
  switch (g.kind) {
    case "rect":
      return `<rect x="${n(g.x)}" y="${n(g.y)}" width="${n(g.w)}" height="${n(g.h)}"${g.r > 0 ? ` rx="${n(g.r)}" ry="${n(g.r)}"` : ""} ${attrs}/>`;
    case "ellipse":
      return `<ellipse cx="${n(g.cx)}" cy="${n(g.cy)}" rx="${n(g.rx)}" ry="${n(g.ry)}" ${attrs}/>`;
    case "poly":
      return `<polygon points="${g.pts.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" ${attrs}/>`;
    case "line":
      return `<line x1="${n(g.x1)}" y1="${n(g.y1)}" x2="${n(g.x2)}" y2="${n(g.y2)}" ${attrs}/>`;
    case "path":
      return `<path d="${xmlEscape(g.d)}" ${attrs}/>`;
  }
}

/** Matrice du nœud : centre, rotation, miroirs (sauf texte), retour au coin haut-gauche. */
function nodeTransform(node: VisualNode): string {
  const flip = node.type !== "text" && (node.flipX || node.flipY);
  if (!node.rotation && !flip) return `translate(${n(node.x)} ${n(node.y)})`;
  const parts = [`translate(${n(node.x + node.w / 2)} ${n(node.y + node.h / 2)})`];
  if (node.rotation) parts.push(`rotate(${n(node.rotation)})`);
  if (flip) parts.push(`scale(${node.flipX ? -1 : 1} ${node.flipY ? -1 : 1})`);
  parts.push(`translate(${n(-node.w / 2)} ${n(-node.h / 2)})`);
  return parts.join(" ");
}

function clipPathFor(c: SC, g: Geometry): string {
  const id = uid(c, "c");
  c.defs.push(`<clipPath id="${id}">${geomSvg(g, "")}</clipPath>`);
  return id;
}

// --- Filtres (ombre portée, flou) ----------------------------------------------------------------

/** Filtre « flou puis ombre » en primitives SVG 1.1 (pas de feDropShadow : mal pris en charge hors navigateurs). */
function filterXml(
  c: SC,
  blur: number,
  shadow: Shadow | undefined,
  region: { x: number; y: number; w: number; h: number },
): string {
  const id = uid(c, "f");
  const parts: string[] = [];
  let base = "SourceGraphic";
  if (blur > 0) {
    parts.push(`<feGaussianBlur in="SourceGraphic" stdDeviation="${n(blur)}" result="bl"/>`);
    base = "bl";
  }
  if (shadow) {
    const p = paint(shadow.color);
    const opacity = Math.min(1, Math.max(0, shadow.opacity)) * (p.opacity ?? 1);
    parts.push(
      `<feGaussianBlur in="${base}" stdDeviation="${n(Math.max(0, shadow.blur) / 2)}" result="sb"/>`,
      `<feOffset in="sb" dx="${n(shadow.x)}" dy="${n(shadow.y)}" result="so"/>`,
      `<feFlood flood-color="${xmlEscape(p.value)}" flood-opacity="${n(opacity)}" result="sf"/>`,
      `<feComposite in="sf" in2="so" operator="in" result="ss"/>`,
      `<feMerge><feMergeNode in="ss"/><feMergeNode in="${base}"/></feMerge>`,
    );
  }
  const pad = Math.ceil(blur * 3 + (shadow ? Math.abs(shadow.x) + Math.abs(shadow.y) + shadow.blur * 2 : 0)) + 4;
  c.defs.push(
    `<filter id="${id}" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB" x="${n(region.x - pad)}" y="${n(region.y - pad)}" width="${n(region.w + pad * 2)}" height="${n(region.h + pad * 2)}">${parts.join("")}</filter>`,
  );
  return id;
}

// --- Texte ---------------------------------------------------------------------------------------

const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;

function tspan(c: SC, r: PlacedRun): string {
  c.fonts.add(primaryFamily(r.fontFamily));
  const deco = [r.underline ? "underline" : "", r.strike ? "line-through" : ""].filter(Boolean).join(" ");
  const attrs = [
    `x="${n(r.x)}"`,
    `y="${n(r.y)}"`,
    `font-family="${xmlEscape(r.fontFamily)}"`,
    `font-size="${n(r.fontSize)}"`,
    `font-weight="${r.bold ? 700 : 400}"`,
    r.italic ? `font-style="italic"` : "",
    colorAttr("fill", r.color),
    r.letterSpacing ? `letter-spacing="${n(r.letterSpacing)}"` : "",
    deco ? `text-decoration="${deco}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const t = `<tspan ${attrs}>${xmlEscape(r.text)}</tspan>`;
  return r.link && SAFE_LINK.test(r.link) ? `<a xlink:href="${xmlEscape(r.link)}">${t}</a>` : t;
}

function layoutSvg(c: SC, layout: TextLayout, stroke?: { width: number; color: string }): string {
  const strokeXml =
    stroke && stroke.width > 0
      ? ` ${colorAttr("stroke", stroke.color)} stroke-width="${n(stroke.width * 2)}" stroke-linejoin="round" paint-order="stroke"`
      : "";
  const out: string[] = [];
  for (const line of layout.lines) {
    const runs = line.runs.filter((r) => r.text);
    if (runs.length) out.push(`<text xml:space="preserve"${strokeXml}>${runs.map((r) => tspan(c, r)).join("")}</text>`);
  }
  return out.join("");
}

function textBody(c: SC, node: TextNode): string {
  const parts: string[] = [];
  if (node.fill && node.fill.type !== "none")
    parts.push(
      `<rect x="0" y="0" width="${n(node.w)}" height="${n(node.h)}" ${fillAttr(c, node.fill, node.w, node.h)}/>`,
    );
  const layout = layoutText(node.html, node.style, { w: node.w, h: node.h }, c.measure);
  const o = node.effects?.outline;
  const stroke =
    node.style.stroke && node.style.stroke.width > 0
      ? node.style.stroke
      : o && o.width > 0
        ? { width: o.width, color: o.color }
        : undefined;
  let text = layoutSvg(c, layout, stroke);
  const sh = node.style.shadow;
  if (sh && text) {
    const f = filterXml(c, 0, sh, { x: 0, y: 0, w: node.w, h: Math.max(node.h, layout.contentHeight) });
    text = `<g filter="url(#${f})">${text}</g>`;
  }
  parts.push(text);
  return parts.join("");
}

// --- Images, tableaux, graphiques ----------------------------------------------------------------

function imageBody(c: SC, node: ImageNode): string {
  if (!node.assetId) return ""; // emplacement vide : jamais exporté
  const ref = c.doc.assets.find((a) => a.id === node.assetId);
  const bytes = c.getAssetBytes?.(node.assetId);
  if (!ref || !bytes) {
    c.warnings.add(`Image « ${node.name} » introuvable : ignorée.`);
    return "";
  }
  const mime = /^image\/[a-z0-9.+-]{1,40}$/i.test(ref.mime) ? ref.mime.toLowerCase() : "image/png";
  const p = imagePlacement(ref.width, ref.height, node.crop, node.fit, node.w, node.h);
  // Image entière placée de façon à ce que la zone source (sx…) tombe sur la zone destination (dx…).
  const kx = p.dw / p.sw;
  const ky = p.dh / p.sh;
  const clip = node.mask
    ? maskGeometry(node.mask, node.w, node.h)
    : node.fit === "contain" && !node.crop
      ? null
      : maskGeometry(undefined, node.w, node.h);
  const clipAttr = clip ? ` clip-path="url(#${clipPathFor(c, clip)})"` : "";
  const data = `data:${mime};base64,${bytesToBase64(bytes)}`;
  return `<image x="${n(p.dx - p.sx * kx)}" y="${n(p.dy - p.sy * ky)}" width="${n(ref.width * kx)}" height="${n(ref.height * ky)}" preserveAspectRatio="none" xlink:href="${data}"${clipAttr}/>`;
}

function tableBody(c: SC, node: TableNode): string {
  const out: string[] = [];
  for (const cell of tableCells(node)) {
    if (cell.bg)
      out.push(
        `<rect x="${n(cell.x)}" y="${n(cell.y)}" width="${n(cell.w)}" height="${n(cell.h)}" ${colorAttr("fill", cell.bg)}/>`,
      );
    out.push(
      `<rect x="${n(cell.x + 0.5)}" y="${n(cell.y + 0.5)}" width="${n(Math.max(0, cell.w - 1))}" height="${n(Math.max(0, cell.h - 1))}" fill="none" ${colorAttr("stroke", TABLE_BORDER)} stroke-width="${n(cell.borderWidth)}"/>`,
    );
    if (!cell.text) continue;
    const layout = layoutTableCell(cell, node, c.measure);
    const text = layoutSvg(c, layout);
    if (!text) continue;
    const clip = layout.overflow
      ? ` clip-path="url(#${clipPathFor(c, { kind: "rect", x: 0, y: 0, w: Math.max(1, cell.w - CELL_PAD_X * 2), h: Math.max(1, cell.h - CELL_PAD_Y * 2), r: 0 })})"`
      : "";
    out.push(`<g transform="translate(${n(cell.x + CELL_PAD_X)} ${n(cell.y + CELL_PAD_Y)})"${clip}>${text}</g>`);
  }
  return out.join("");
}

function chartBody(c: SC, node: ChartNode): string {
  const d = chartDrawing(node);
  if (!d) return "";
  c.fonts.add(primaryFamily(FALLBACK_FAMILY));
  const out: string[] = [];
  for (const p of d.prims) {
    switch (p.k) {
      case "rect":
        out.push(
          `<rect x="${n(p.x)}" y="${n(p.y)}" width="${n(p.w)}" height="${n(p.h)}"${p.rx ? ` rx="${n(p.rx)}"` : ""} ${colorAttr("fill", p.fill)}/>`,
        );
        break;
      case "line": {
        const st = chartLineStyle(p);
        out.push(
          `<line x1="${n(p.x1)}" y1="${n(p.y1)}" x2="${n(p.x2)}" y2="${n(p.y2)}" ${colorAttr("stroke", st.stroke)} stroke-width="${n(st.width)}"${p.dash ? ` stroke-dasharray="5 3"` : ""}/>`,
        );
        break;
      }
      case "poly":
        out.push(
          `<polyline fill="none" points="${p.pts.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" ${colorAttr("stroke", p.stroke)} stroke-width="${n(p.w)}" stroke-linejoin="round"${p.dash ? ` stroke-dasharray="5 3"` : ""}/>`,
        );
        break;
      case "path": {
        const dd = transformPathData(p.d, 1, 1);
        if (dd)
          out.push(
            `<path d="${xmlEscape(dd)}" ${colorAttr("fill", p.fill)}${p.opacity !== undefined ? ` opacity="${n(p.opacity)}"` : ""}/>`,
          );
        break;
      }
      case "circle":
        out.push(`<circle cx="${n(p.cx)}" cy="${n(p.cy)}" r="${n(p.r)}" ${colorAttr("fill", p.fill)}/>`);
        break;
      case "text": {
        const st = CHART_TEXT[p.cls];
        out.push(
          `<text x="${n(p.x)}" y="${n(p.y)}" text-anchor="${p.anchor}" font-family="${xmlEscape(FALLBACK_FAMILY)}" font-size="${st.size}" font-weight="${st.weight}" ${colorAttr("fill", st.color)}${p.rotate ? ` transform="rotate(${n(p.rotate)} ${n(p.x)} ${n(p.y)})"` : ""}>${xmlEscape(p.text)}</text>`,
        );
        break;
      }
    }
  }
  return `<g transform="scale(${n(d.k)})">${out.join("")}</g>`;
}

function shapeBody(c: SC, node: VisualNode & { type: "rect" | "ellipse" | "path" }): string {
  const g = geometryOf(node);
  if (!g) {
    c.warnings.add(`Forme « ${node.name} » ignorée : chemin vectoriel invalide.`);
    return "";
  }
  const st = node.stroke && node.stroke.width > 0 ? node.stroke : undefined;
  const out: string[] = [];
  const o = node.effects?.outline;
  if (o && o.width > 0) {
    out.push(
      geomSvg(g, `fill="none" ${strokeAttrs({ color: o.color, width: (st?.width ?? 0) + o.width * 2, cap: st?.cap })}`),
    );
  }
  if (g.kind === "line") {
    if (!st) return out.join("");
    const l = lineWithArrows(g, st);
    out.push(geomSvg({ kind: "line", x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2 }, `fill="none" ${strokeAttrs(st)}`));
    for (const head of l.heads) {
      if (head.kind === "dot")
        out.push(`<circle cx="${n(head.cx)}" cy="${n(head.cy)}" r="${n(head.r)}" ${colorAttr("fill", st.color)}/>`);
      else
        out.push(
          `<polygon points="${head.pts.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" ${colorAttr("fill", st.color)}/>`,
        );
    }
    return out.join("");
  }
  out.push(geomSvg(g, `${fillAttr(c, node.fill, node.w, node.h)}${st ? ` ${strokeAttrs(st)}` : ""}`));
  return out.join("");
}

// --- Nœud ----------------------------------------------------------------------------------------

function nodeSvg(c: SC, node: VisualNode): string {
  if (!node.visible || node.type === "group" || !(node.w > 0) || !(node.h > 0)) return "";
  let body: string;
  switch (node.type) {
    case "rect":
    case "ellipse":
    case "path":
      body = shapeBody(c, node);
      break;
    case "text":
      body = textBody(c, node);
      break;
    case "image":
      body = imageBody(c, node);
      break;
    case "table":
      body = tableBody(c, node);
      break;
    case "chart":
      body = chartBody(c, node);
      break;
  }
  // Contour extérieur des nœuds non vectoriels : trait autour de la silhouette, sous le contenu.
  const o = node.effects?.outline;
  if (o && o.width > 0 && (node.type === "image" || node.type === "table" || node.type === "chart")) {
    body =
      geomSvg(
        maskGeometry(node.mask, node.w, node.h),
        `fill="none" ${colorAttr("stroke", o.color)} stroke-width="${n(o.width * 2)}" stroke-linejoin="round"`,
      ) + body;
  }
  if (!body) return "";
  // Masque sur un nœud autre qu'image (les images portent déjà leur découpe).
  const maskAttr =
    node.mask && node.type !== "image"
      ? ` clip-path="url(#${clipPathFor(c, maskGeometry(node.mask, node.w, node.h))})"`
      : "";
  const blend = node.blendMode !== "normal" ? ` style="mix-blend-mode:${node.blendMode}"` : "";
  if (blend)
    c.warnings.add(
      `Le mode de fusion « ${node.blendMode} » de « ${node.name} » est exprimé en CSS (mix-blend-mode) : certains logiciels de dessin l'ignorent.`,
    );
  const opacity = node.opacity < 1 ? ` opacity="${n(Math.max(0, node.opacity))}"` : "";
  const label = ` data-name="${xmlEscape(node.name)}"`;
  const a11y =
    node.type === "image"
      ? node.decorative
        ? ` aria-hidden="true"`
        : node.alt
          ? ` role="img" aria-label="${xmlEscape(node.alt)}"`
          : ""
      : "";
  const fx = node.effects;
  const blur = fx?.blur && fx.blur > 0 ? fx.blur : 0;
  const inner = `<g transform="${nodeTransform(node)}"${maskAttr}>${body}</g>`;
  if (blur > 0 || fx?.shadow) {
    // Le filtre enveloppe la matrice du nœud : l'ombre garde un décalage fixe à l'écran, comme sur le canevas.
    const f = filterXml(c, blur, fx?.shadow, c.view);
    return `<g${label}${a11y} filter="url(#${f})"${opacity}${blend}>${inner}</g>`;
  }
  return `<g${label}${a11y}${opacity}${blend} transform="${nodeTransform(node)}"${maskAttr}>${body}</g>`;
}

// --- Page ----------------------------------------------------------------------------------------

/** Sérialise la page `pageIndex` en SVG. Les avertissements (français) listent les dégradations. */
export function pageToSvg(doc: VisualDoc, pageIndex: number, opts: SvgOptions = {}): SvgResult {
  const page = doc.pages[pageIndex];
  if (!page) throw new RangeError(`La page ${pageIndex + 1} n'existe pas dans ce visuel.`);
  const geo = pageRenderGeometry(doc, !!opts.withBleed);
  const c: SC = {
    defs: [],
    warnings: new Set(),
    fonts: new Set(),
    seq: 0,
    measure: opts.measure ?? defaultMeasure,
    doc,
    ...(opts.getAssetBytes ? { getAssetBytes: opts.getAssetBytes } : {}),
    view: { x: -geo.bleed, y: -geo.bleed, w: geo.w, h: geo.h },
  };
  const body = page.layers.map((node) => nodeSvg(c, node)).join("");

  for (const f of c.fonts) {
    if (!isKnownFont(f))
      c.warnings.add(
        `La police « ${f} » n'est pas fournie par l'application : elle n'est pas embarquée dans le SVG, le rendu dépendra des polices installées sur l'ordinateur qui l'ouvrira.`,
      );
  }

  const { artboard } = doc;
  const b = opts.withBleed ? (artboard.bleed ?? 0) : 0;
  const sizeAttr =
    artboard.unit === "mm"
      ? `width="${n(artboard.width + 2 * b)}mm" height="${n(artboard.height + 2 * b)}mm"`
      : `width="${n(artboard.width + 2 * b)}" height="${n(artboard.height + 2 * b)}"`;
  const bg = opts.transparent
    ? ""
    : `<rect x="${n(c.view.x)}" y="${n(c.view.y)}" width="${n(c.view.w)}" height="${n(c.view.h)}" ${colorAttr("fill", opts.background ?? page.background ?? artboard.background)}/>`;
  const svg =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${sizeAttr} viewBox="${n(c.view.x)} ${n(c.view.y)} ${n(c.view.w)} ${n(c.view.h)}" role="img" aria-label="${xmlEscape(page.name)}">` +
    `<title>${xmlEscape(page.name)}</title>` +
    (c.defs.length ? `<defs>${c.defs.join("")}</defs>` : "") +
    bg +
    body +
    `</svg>`;
  return { svg, warnings: [...c.warnings] };
}
