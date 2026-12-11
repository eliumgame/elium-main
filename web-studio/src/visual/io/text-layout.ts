/**
 * Elium Studio — mise en page du texte riche (PURE : aucune dépendance à un canevas réel).
 *
 * Le texte d'un nœud est du HTML riche assaini (voir canvas-kit/sanitize.ts). Ce module :
 *  1. le découpe en paragraphes / « spans » stylés (`parseRichText`, via DOMParser) ;
 *  2. le coupe en lignes selon une largeur, avec une fonction de mesure INJECTABLE
 *     (`measure(text, font) => largeur en px`) — en production `measureText` d'un canevas 2d,
 *     dans les tests une fonction factice déterministe ;
 *  3. positionne chaque morceau de ligne (`PlacedRun`) : alignement, justification, interligne,
 *     espacement des lettres, alignement vertical, puces et numérotation.
 *
 * Les coordonnées de sortie sont dans le repère de la boîte du texte (origine = coin haut-gauche),
 * en px CSS. `y` est la LIGNE DE BASE (textBaseline = "alphabetic").
 */
import type { TextBoxStyle } from "../model/nodes";

// --- Utilitaires de sûreté partagés avec le rendu canevas et SVG ---------------------------------

/**
 * Couleur CSS « sûre » : hexadécimal, rgb()/hsl(), mot-clé simple. Tout le reste (url(), guillemets,
 * var()…) est refusé — la donnée vient d'un fichier non fiable et finit dans un SVG ou un canevas.
 */
export function sanitizeColor(c: unknown, fallback = "#000000"): string {
  if (typeof c !== "string") return fallback;
  const v = c.trim();
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return v;
  if (/^(?:rgb|hsl)a?\([\d\s.,%/\-deg]{1,80}\)$/i.test(v)) return v;
  if (/^[a-z]{3,20}$/i.test(v)) return v;
  return fallback;
}

export const FALLBACK_FAMILY = "Inter, system-ui, sans-serif";

/** Pile de polices sûre (lettres, chiffres, espaces, virgules, apostrophes, tirets). */
export function sanitizeFontFamily(f: unknown, fallback = FALLBACK_FAMILY): string {
  if (typeof f !== "string") return fallback;
  const v = f.replace(/"/g, "'").trim();
  return v && v.length <= 200 && /^[\w\s,'\-.]+$/u.test(v) ? v : fallback;
}

/** Première famille d'une pile CSS, sans guillemets (« 'Open Sans', sans-serif » → « Open Sans »). */
export function primaryFamily(stack: string): string {
  const first = stack.split(",")[0] ?? "";
  return first.replace(/['"]/g, "").trim();
}

// --- Types ---------------------------------------------------------------------------------------

/** Mesure la largeur (px) d'un texte pour une police CSS shorthand (« italic 700 24px Inter »). */
export type MeasureFn = (text: string, font: string) => number;

export interface RunStyle {
  fontFamily: string;
  /** px (avant réduction exposant/indice). */
  fontSize: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: string;
  script?: "sup" | "sub";
  link?: string;
}

/** Morceau de texte stylé. Le texte « \n » représente un saut de ligne forcé (<br>). */
export interface Span {
  text: string;
  style: RunStyle;
}

export interface ListInfo {
  ordered: boolean;
  /** Niveau d'imbrication, à partir de 1. */
  depth: number;
  /** Rang de l'item (1, 2, 3…) — utile à la numérotation. */
  index: number;
}

export interface Paragraph {
  spans: Span[];
  list?: ListInfo;
}

export interface PlacedRun {
  text: string;
  /** Abscisse du début du texte (px, repère de la boîte). */
  x: number;
  /** Ordonnée de la ligne de base (px, repère de la boîte). */
  y: number;
  width: number;
  /** Police CSS shorthand prête pour `ctx.font`. */
  font: string;
  fontFamily: string;
  /** Taille effective (exposant/indice déjà réduits). */
  fontSize: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: string;
  letterSpacing: number;
  link?: string;
  /** Puce ou numéro de liste (pas du texte de l'utilisateur). */
  marker?: boolean;
}

export interface PlacedLine {
  runs: PlacedRun[];
  /** Abscisse du début de la ligne (retrait + alignement). */
  x: number;
  /** Largeur du contenu (sans espaces finaux). */
  width: number;
  top: number;
  height: number;
  baseline: number;
}

export interface TextLayout {
  lines: PlacedLine[];
  /** Hauteur totale des lignes. */
  contentHeight: number;
  /** Le texte dépasse-t-il la hauteur de la boîte ? */
  overflow: boolean;
  /** Décalage vertical appliqué (alignement top/middle/bottom). */
  offsetY: number;
}

export type LayoutStyle = Pick<TextBoxStyle, "align" | "valign" | "lineHeight" | "letterSpacing">;

// --- Police --------------------------------------------------------------------------------------

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Police CSS shorthand pour `ctx.font`. */
export function fontShorthand(s: { fontFamily: string; fontSize: number; bold?: boolean; italic?: boolean }): string {
  return `${s.italic ? "italic " : ""}${s.bold ? 700 : 400} ${round2(s.fontSize)}px ${s.fontFamily}`;
}

export const SCRIPT_SCALE = 0.7;
const effectiveSize = (s: RunStyle) => (s.script ? s.fontSize * SCRIPT_SCALE : s.fontSize);
const runFont = (s: RunStyle) => fontShorthand({ ...s, fontSize: effectiveSize(s) });

/** Style d'exécution de base d'une boîte de texte. */
export function baseRunStyle(
  style: Pick<TextBoxStyle, "fontFamily" | "fontSize" | "color"> & Partial<TextBoxStyle>,
): RunStyle {
  return {
    fontFamily: sanitizeFontFamily(style.fontFamily),
    fontSize: Math.min(2000, Math.max(1, style.fontSize || 16)),
    bold: !!style.bold,
    italic: !!style.italic,
    underline: !!style.underline,
    strike: !!style.strike,
    color: sanitizeColor(style.color),
  };
}

// --- Mesure --------------------------------------------------------------------------------------

type MeasureCtx = Pick<CanvasRenderingContext2D, "font" | "measureText">;
let sharedCtx: MeasureCtx | null | undefined;

function getSharedCtx(): MeasureCtx | null {
  if (sharedCtx !== undefined) return sharedCtx;
  try {
    if (typeof OffscreenCanvas !== "undefined")
      sharedCtx = new OffscreenCanvas(1, 1).getContext("2d") as MeasureCtx | null;
    else if (typeof document !== "undefined") sharedCtx = document.createElement("canvas").getContext("2d");
    else sharedCtx = null;
  } catch {
    sharedCtx = null;
  }
  return sharedCtx ?? null;
}

/** Mesure approximative de repli (aucun canevas disponible) : 0,55 em par caractère. */
export function approxMeasure(text: string, font: string): number {
  const m = /(\d+(?:\.\d+)?)px/.exec(font);
  const size = m ? parseFloat(m[1]!) : 16;
  return [...text].length * size * 0.55;
}

/** Fabrique une fonction de mesure à partir d'un contexte 2d (celui d'un canevas de mesure). */
export function measureWith(ctx: MeasureCtx): MeasureFn {
  return (text, font) => {
    if (ctx.font !== font) ctx.font = font;
    return ctx.measureText(text).width;
  };
}

/** Mesure par défaut : `measureText` d'un canevas 2d partagé, sinon approximation. */
export const defaultMeasure: MeasureFn = (text, font) => {
  const ctx = getSharedCtx();
  return ctx ? measureWith(ctx)(text, font) : approxMeasure(text, font);
};

// --- Analyse du HTML riche -----------------------------------------------------------------------

/** Lit l'attribut `style` en ligne en {propriété → valeur} (propriétés en minuscules). */
export function parseStyleAttr(style: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!style) return out;
  for (const decl of style.split(";")) {
    const i = decl.indexOf(":");
    if (i < 1) continue;
    out[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).trim();
  }
  return out;
}

/** Taille de police CSS (px, pt, em, rem, %) en px, relative à la taille parente. */
export function parseFontSize(v: string, parent: number, root: number): number | undefined {
  const m = /^(\d*\.?\d+)\s*(px|pt|em|rem|%)?$/i.exec(v.trim());
  if (!m) return undefined;
  const n = parseFloat(m[1]!);
  const unit = (m[2] ?? "px").toLowerCase();
  const px =
    unit === "pt"
      ? (n * 4) / 3
      : unit === "em"
        ? n * parent
        : unit === "rem"
          ? n * root
          : unit === "%"
            ? (n / 100) * parent
            : n;
  return px > 0 ? Math.min(2000, Math.max(1, px)) : undefined;
}

/** Applique les déclarations CSS en ligne à un style (retourne un nouveau style). */
function applyInlineStyle(s: RunStyle, decl: Record<string, string>, root: number): RunStyle {
  const out = { ...s };
  if (decl["color"]) out.color = sanitizeColor(decl["color"], s.color);
  if (decl["font-family"]) out.fontFamily = sanitizeFontFamily(decl["font-family"], s.fontFamily);
  if (decl["font-size"]) out.fontSize = parseFontSize(decl["font-size"], s.fontSize, root) ?? s.fontSize;
  const w = decl["font-weight"]?.toLowerCase();
  if (w) out.bold = w === "bold" || w === "bolder" || (/^\d+$/.test(w) && parseInt(w, 10) >= 600);
  const fs = decl["font-style"]?.toLowerCase();
  if (fs) out.italic = fs === "italic" || fs === "oblique";
  const td = (decl["text-decoration"] ?? decl["text-decoration-line"])?.toLowerCase();
  if (td !== undefined) {
    out.underline = td.includes("underline") || (s.underline && !td.includes("none"));
    out.strike = td.includes("line-through") || (s.strike && !td.includes("none"));
  }
  return out;
}

function sameRunStyle(a: RunStyle, b: RunStyle): boolean {
  return (
    a.fontFamily === b.fontFamily &&
    a.fontSize === b.fontSize &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.color === b.color &&
    a.script === b.script &&
    a.link === b.link
  );
}

const BLOCKS = new Set(["p", "div", "li"]);
const LISTS = new Set(["ul", "ol"]);

interface WalkState {
  paras: Paragraph[];
  cur: (Paragraph & { explicit: boolean }) | null;
  lists: { ordered: boolean; count: number }[];
  root: number;
}

function closePara(st: WalkState): void {
  const p = st.cur;
  if (!p) return;
  // Retire l'espace final (le HTML l'ignore en fin de bloc).
  const last = p.spans[p.spans.length - 1];
  if (last && last.text !== "\n") last.text = last.text.replace(/ +$/, "");
  while (p.spans.length && p.spans[p.spans.length - 1]!.text === "") p.spans.pop();
  if (p.explicit || p.spans.length) st.paras.push({ spans: p.spans, ...(p.list ? { list: p.list } : {}) });
  st.cur = null;
}

function openPara(st: WalkState, list?: ListInfo): void {
  st.cur = { spans: [], explicit: true, ...(list ? { list } : {}) };
}

function addText(st: WalkState, text: string, style: RunStyle): void {
  let t = text.replace(/[ \t\r\n\f]+/g, " ");
  if (!st.cur) st.cur = { spans: [], explicit: false };
  const spans = st.cur.spans;
  const prev = spans[spans.length - 1];
  // Pas d'espace en début de bloc ni après un espace / un saut de ligne.
  if (t.startsWith(" ") && (!prev || prev.text.endsWith(" ") || prev.text === "\n")) t = t.slice(1);
  if (!t) return;
  if (prev && prev.text !== "\n" && sameRunStyle(prev.style, style)) prev.text += t;
  else spans.push({ text: t, style });
}

function walk(node: Node, style: RunStyle, st: WalkState): void {
  if (node.nodeType === 3) {
    addText(st, node.textContent ?? "", style);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  let s = applyInlineStyle(style, parseStyleAttr(el.getAttribute("style")), st.root);
  switch (tag) {
    case "b":
    case "strong":
      s = { ...s, bold: true };
      break;
    case "i":
    case "em":
      s = { ...s, italic: true };
      break;
    case "u":
      s = { ...s, underline: true };
      break;
    case "s":
    case "strike":
      s = { ...s, strike: true };
      break;
    case "sub":
      s = { ...s, script: "sub" };
      break;
    case "sup":
      s = { ...s, script: "sup" };
      break;
    case "a": {
      const href = el.getAttribute("href");
      if (href) s = { ...s, link: href.slice(0, 2000) };
      break;
    }
    case "br":
      if (!st.cur) st.cur = { spans: [], explicit: true };
      st.cur.spans.push({ text: "\n", style: s });
      return;
  }
  if (LISTS.has(tag)) {
    // Un <li> sans texte propre qui ne contient qu'une sous-liste ne produit pas d'item vide.
    if (st.cur && st.cur.list && st.cur.spans.length === 0) st.cur = null;
    else closePara(st);
    st.lists.push({ ordered: tag === "ol", count: 0 });
    for (const c of Array.from(el.childNodes)) walk(c, s, st);
    st.lists.pop();
    closePara(st);
    return;
  }
  if (BLOCKS.has(tag)) {
    if (tag === "li") {
      closePara(st);
      const top = st.lists[st.lists.length - 1] ?? { ordered: false, count: 0 };
      top.count += 1;
      openPara(st, { ordered: top.ordered, depth: Math.max(1, st.lists.length), index: top.count });
    } else if (!(st.cur && st.cur.list && st.cur.spans.length === 0)) {
      // (sinon : <li><p>…</p></li> — le paragraphe réutilise l'item de liste déjà ouvert)
      closePara(st);
      openPara(st);
    }
    for (const c of Array.from(el.childNodes)) walk(c, s, st);
    closePara(st);
    return;
  }
  for (const c of Array.from(el.childNodes)) walk(c, s, st);
}

/** Texte brut (cellules de tableau, titres) → paragraphes ; « \n » sépare les paragraphes. */
export function plainParagraphs(text: string, base: RunStyle): Paragraph[] {
  return text.split(/\r?\n/).map((line) => ({ spans: line ? [{ text: line, style: base }] : [] }));
}

/** Découpe un HTML riche assaini en paragraphes stylés. Nécessite `DOMParser` (navigateur, jsdom). */
export function parseRichText(html: string, base: RunStyle): Paragraph[] {
  if (typeof DOMParser === "undefined") return plainParagraphs(html.replace(/<[^>]*>/g, ""), base);
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${html}</body>`, "text/html");
  const st: WalkState = { paras: [], cur: null, lists: [], root: base.fontSize };
  for (const c of Array.from(doc.body.childNodes)) walk(c, base, st);
  closePara(st);
  return st.paras;
}

// --- Mise en lignes ------------------------------------------------------------------------------

interface Token {
  text: string;
  style: RunStyle;
  width: number;
  space: boolean;
}

interface RawLine {
  tokens: Token[];
  /** Fin de paragraphe ou saut forcé : jamais justifiée. */
  hardEnd: boolean;
}

const ascentOf = (size: number) => 0.95 * size;
const contentOf = (size: number) => 1.2 * size;

function measureToken(text: string, style: RunStyle, ls: number, measure: MeasureFn): number {
  return measure(text, runFont(style)) + ls * [...text].length;
}

/** Coupe un mot plus large que la ligne en morceaux qui tiennent (au moins un caractère par morceau). */
function splitLongWord(t: Token, avail: number, ls: number, measure: MeasureFn): Token[] {
  const chars = [...t.text];
  const out: Token[] = [];
  let from = 0;
  while (from < chars.length) {
    let to = from + 1;
    while (to < chars.length && measureToken(chars.slice(from, to + 1).join(""), t.style, ls, measure) <= avail) to++;
    const text = chars.slice(from, to).join("");
    out.push({ text, style: t.style, width: measureToken(text, t.style, ls, measure), space: false });
    from = to;
  }
  return out;
}

function breakLines(spans: Span[], avail: number, ls: number, measure: MeasureFn): RawLine[] {
  const lines: RawLine[] = [];
  let cur: Token[] = [];
  let curW = 0; // largeur incluant les espaces finaux
  const flush = (hardEnd: boolean) => {
    while (cur.length && cur[cur.length - 1]!.space) cur.pop();
    lines.push({ tokens: cur, hardEnd });
    cur = [];
    curW = 0;
  };
  for (const span of spans) {
    if (span.text === "\n") {
      flush(true);
      continue;
    }
    for (const part of span.text.split(/([ \t]+)/)) {
      if (!part) continue;
      const space = /^[ \t]+$/.test(part);
      const tok: Token = { text: part, style: span.style, width: measureToken(part, span.style, ls, measure), space };
      if (space) {
        if (cur.length) {
          cur.push(tok);
          curW += tok.width;
        }
        continue;
      }
      if (cur.length && curW + tok.width > avail + 0.01) flush(false);
      if (tok.width > avail + 0.01) {
        const pieces = splitLongWord(tok, avail, ls, measure);
        pieces.forEach((p, i) => {
          cur.push(p);
          curW += p.width;
          if (i < pieces.length - 1) flush(false);
        });
        continue;
      }
      cur.push(tok);
      curW += tok.width;
    }
  }
  // Un <br> final ne crée pas de ligne vide supplémentaire (comportement du HTML).
  if (cur.length || lines.length === 0) flush(true);
  else lines[lines.length - 1]!.hardEnd = true;
  return lines;
}

const BULLETS = ["•", "◦", "▪"];

/** Texte de la puce ou du numéro d'un item de liste. */
export function markerText(l: ListInfo): string {
  return l.ordered ? `${l.index}.` : (BULLETS[(l.depth - 1) % BULLETS.length] ?? "•");
}

function mkRun(
  t: { text: string; style: RunStyle },
  x: number,
  baseline: number,
  width: number,
  ls: number,
  marker = false,
): PlacedRun {
  const shift =
    t.style.script === "sup" ? -0.35 * t.style.fontSize : t.style.script === "sub" ? 0.15 * t.style.fontSize : 0;
  return {
    text: t.text,
    x,
    y: baseline + shift,
    width,
    font: runFont(t.style),
    fontFamily: t.style.fontFamily,
    fontSize: effectiveSize(t.style),
    bold: t.style.bold,
    italic: t.style.italic,
    underline: t.style.underline,
    strike: t.style.strike,
    color: t.style.color,
    letterSpacing: ls,
    ...(t.style.link ? { link: t.style.link } : {}),
    ...(marker ? { marker: true } : {}),
  };
}

/** Deux runs voisins peuvent-ils être fusionnés en un seul `fillText` ? */
function canMerge(prev: PlacedRun | undefined, next: PlacedRun): prev is PlacedRun {
  return (
    !!prev &&
    !prev.marker &&
    prev.font === next.font &&
    prev.color === next.color &&
    prev.underline === next.underline &&
    prev.strike === next.strike &&
    prev.link === next.link &&
    prev.y === next.y
  );
}

/**
 * Met en page des paragraphes dans une boîte `box` (px). `style` fournit l'alignement, l'interligne
 * (multiplicateur) et l'espacement des lettres (px) ; `base` la taille de repli des lignes vides.
 * Débordement : le texte n'est jamais coupé ; si le contenu dépasse la boîte, `overflow` vaut true
 * et le décalage vertical est ramené à 0 (le texte part du haut et déborde vers le bas).
 */
export function layoutParagraphs(
  paras: Paragraph[],
  base: RunStyle,
  style: LayoutStyle,
  box: { w: number; h: number },
  measure: MeasureFn = defaultMeasure,
): TextLayout {
  const lh = style.lineHeight > 0 ? style.lineHeight : 1.2;
  const ls = Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0;
  const indentUnit = base.fontSize * 1.6;
  const lines: PlacedLine[] = [];
  let y = 0;

  for (const para of paras.length ? paras : [{ spans: [] } as Paragraph]) {
    const textIndent = (para.list ? para.list.depth : 0) * indentUnit;
    const avail = Math.max(1, box.w - textIndent);
    const raw = breakLines(para.spans, avail, ls, measure);
    const first = para.spans[0]?.style ?? base;
    const markerStyle: RunStyle = { ...first, bold: false, underline: false, strike: false, script: undefined };
    raw.forEach((rl, li) => {
      const toks = rl.tokens;
      const maxSize = toks.length ? Math.max(...toks.map((t) => effectiveSize(t.style))) : effectiveSize(first);
      const lineH = maxSize * lh;
      const baseline = y + (lineH - contentOf(maxSize)) / 2 + ascentOf(maxSize);
      const wContent = toks.reduce((w, t) => w + t.width, 0);
      const gaps = toks.filter((t) => t.space).length;
      let startX = textIndent;
      let extraPerGap = 0;
      if (style.align === "center") startX += (avail - wContent) / 2;
      else if (style.align === "right") startX += avail - wContent;
      else if (style.align === "justify" && !rl.hardEnd && gaps > 0 && wContent < avail)
        extraPerGap = (avail - wContent) / gaps;
      const runs: PlacedRun[] = [];
      if (li === 0 && para.list) {
        const mText = markerText(para.list);
        const mw = measureToken(mText, markerStyle, ls, measure);
        const gap = markerStyle.fontSize * 0.35;
        runs.push(
          mkRun({ text: mText, style: markerStyle }, Math.max(0, textIndent - gap - mw), baseline, mw, ls, true),
        );
      }
      let x = startX;
      for (const t of toks) {
        const w = t.width + (t.space ? extraPerGap : 0);
        const run = mkRun(t, x, baseline, w, ls);
        const prev = runs[runs.length - 1];
        if (extraPerGap === 0 && canMerge(prev, run)) {
          prev.text += run.text;
          prev.width += w;
        } else runs.push(run);
        x += w;
      }
      lines.push({ runs, x: startX, width: wContent + extraPerGap * gaps, top: y, height: lineH, baseline });
      y += lineH;
    });
  }

  const overflow = y > box.h + 0.5;
  let offsetY = 0;
  if (!overflow) offsetY = style.valign === "middle" ? (box.h - y) / 2 : style.valign === "bottom" ? box.h - y : 0;
  if (offsetY) {
    for (const l of lines) {
      l.top += offsetY;
      l.baseline += offsetY;
      for (const r of l.runs) r.y += offsetY;
    }
  }
  return { lines, contentHeight: y, overflow, offsetY };
}

/** Met en page le HTML riche d'un nœud texte. */
export function layoutText(
  html: string,
  style: TextBoxStyle,
  box: { w: number; h: number },
  measure: MeasureFn = defaultMeasure,
): TextLayout {
  const base = baseRunStyle(style);
  return layoutParagraphs(parseRichText(html, base), base, style, box, measure);
}

/** Polices (shorthand canevas) distinctes utilisées par un HTML riche — pour les précharger. */
export function collectTextFonts(
  html: string,
  style: TextBoxStyle,
): { font: string; family: string; sample: string }[] {
  const base = baseRunStyle(style);
  const out = new Map<string, { font: string; family: string; sample: string }>();
  const add = (s: RunStyle, text: string) => {
    const font = runFont(s);
    if (!out.has(font)) out.set(font, { font, family: primaryFamily(s.fontFamily), sample: text.slice(0, 40) });
  };
  add(base, "Aa");
  for (const p of parseRichText(html, base)) for (const sp of p.spans) if (sp.text !== "\n") add(sp.style, sp.text);
  return [...out.values()];
}
