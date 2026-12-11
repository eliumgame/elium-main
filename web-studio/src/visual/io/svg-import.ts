/**
 * Elium Studio — import SVG : assainissement strict (`sanitizeSvg`) et conversion des formes simples
 * en nœuds éditables du modèle (`svgToNodes`). Tout est local : aucune ressource externe n'est jamais
 * chargée (les `href` externes, `<use>` externes, `@import` et `url(http…)` sont supprimés).
 */
import DOMPurify from "dompurify";
import type { DOMPurify as DOMPurifyInstance } from "dompurify";
import { DEFAULT_FONT, newEllipse, newRect, newShape, newText, solid } from "../model/doc";
import type { EllipseNode, Fill, PathNode, RectNode, Stroke, TextNode, VisualNode } from "../model/nodes";

export const SVG_MAX_BYTES = 5 * 1024 * 1024;
/** Au-delà, un tracé est conservé tel quel (sans être retraité segment par segment). */
export const SVG_MAX_PATH_SEGMENTS = 5000;
/** Limite de sécurité du nombre de nœuds produits par un seul SVG. */
const MAX_NODES = 5000;
/** Limite du champ `d` conservée par la validation du document. */
const MAX_D_LENGTH = 200_000;

export class SvgImportError extends Error {}

// --- Assainissement ------------------------------------------------------------------------------

const FORBIDDEN_TAGS = [
  "script",
  "foreignObject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "animate",
  "animateMotion",
  "animateTransform",
  "set",
  "handler",
  "listener",
];

/** Valeur CSS (attribut `style`, présentation, contenu de `<style>`) sans ressource externe ni code actif. */
function cssIsSafe(css: string): boolean {
  if (/\\/.test(css)) return false; // échappements CSS : contournements classiques de filtres
  if (/@import/i.test(css)) return false;
  if (/expression\s*\(|javascript:|vbscript:|-moz-binding|behaviou?r\s*:/i.test(css)) return false;
  const total = (css.match(/url\s*\(/gi) ?? []).length;
  if (!total) return true;
  const re = /url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi;
  let ok = 0;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    const target = m[2]!.trim();
    if (target.startsWith("#") || /^data:image\/(png|jpe?g|webp|gif|avif);base64,/i.test(target)) ok++;
    else return false;
  }
  return ok === total;
}

function hrefIsSafe(tag: string, value: string): boolean {
  const v = value.trim();
  if (v.startsWith("#")) return true;
  if (
    (tag === "image" || tag === "feimage") &&
    /^data:image\/(png|jpe?g|webp|gif|avif);base64,[a-z0-9+/=\s]*$/i.test(v)
  )
    return true;
  return false;
}

let purifier: DOMPurifyInstance | null = null;

/** Instance DOMPurify dédiée (ses crochets ne touchent pas l'instance partagée du texte riche). */
function getPurifier(): DOMPurifyInstance {
  if (purifier) return purifier;
  if (typeof window === "undefined") throw new SvgImportError("L'import SVG nécessite un navigateur.");
  const p = DOMPurify(window);
  p.addHook("uponSanitizeAttribute", (node, data) => {
    const name = data.attrName.toLowerCase();
    const value = data.attrValue;
    const tag = node.nodeName.toLowerCase();
    if (name === "href" || name === "xlink:href") {
      if (!hrefIsSafe(tag, value)) data.keepAttr = false;
      return;
    }
    if (name === "xml:base" || name === "src") {
      data.keepAttr = false;
      return;
    }
    if (!cssIsSafe(value)) data.keepAttr = false;
  });
  purifier = p;
  return p;
}

function replaceCdata(node: Node, doc: Document): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 4) node.replaceChild(doc.createTextNode(child.nodeValue ?? ""), child);
    else replaceCdata(child, doc);
  }
}

/**
 * SVG assaini : sans script, `foreignObject`, gestionnaires `on*`, liens externes, `<use>` externes,
 * `<image>` non `data:`, `<style>` avec `@import`/`url(http…)`, ni entités XML (DOCTYPE retiré).
 * Lève `SvgImportError` (français) si le SVG est invalide ou dépasse 5 Mo.
 */
export function sanitizeSvg(text: string): string {
  if (typeof text !== "string" || !text.trim()) throw new SvgImportError("Fichier SVG vide.");
  if (new TextEncoder().encode(text).length > SVG_MAX_BYTES)
    throw new SvgImportError("Ce fichier SVG dépasse 5 Mo : il est trop lourd pour être importé.");
  let src = text.replace(/^﻿/, "");
  // Entités XML (internes ou externes) : le DOCTYPE est supprimé ; toute déclaration restante est refusée.
  src = src.replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\]\s*)?>/gi, "");
  if (/<!ENTITY/i.test(src))
    throw new SvgImportError("Ce SVG déclare des entités XML, non prises en charge pour des raisons de sécurité.");

  let xml: Document;
  try {
    xml = new DOMParser().parseFromString(src, "image/svg+xml");
  } catch {
    throw new SvgImportError("SVG invalide : le fichier n'est pas un document XML correct.");
  }
  const root = xml.documentElement;
  if (!root || xml.getElementsByTagName("parsererror").length > 0 || root.localName !== "svg")
    throw new SvgImportError("SVG invalide : le fichier n'est pas un document SVG correct.");
  replaceCdata(root, xml);

  const p = getPurifier();
  if (!p.isSupported) throw new SvgImportError("Ce navigateur ne permet pas d'assainir un SVG.");
  const body = p.sanitize(root as Node, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["use"],
    FORBID_TAGS: FORBIDDEN_TAGS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM: true,
  }) as unknown as HTMLElement;
  const svg = body.firstElementChild;
  if (!svg || svg.nodeName.toLowerCase() !== "svg")
    throw new SvgImportError("SVG invalide : aucun contenu exploitable après assainissement.");

  // Feuilles de style : on retire celles qui chargent des ressources ou contiennent du code.
  for (const s of Array.from(svg.getElementsByTagName("style"))) if (!cssIsSafe(s.textContent ?? "")) s.remove();
  // Références vidées de leur lien : inutiles, on les retire.
  for (const el of Array.from(svg.querySelectorAll("use, image, feImage")))
    if (!el.hasAttribute("href") && !el.hasAttribute("xlink:href")) el.remove();

  const out = new XMLSerializer().serializeToString(svg);
  if (!/^<svg[\s>]/i.test(out)) throw new SvgImportError("SVG invalide après assainissement.");
  return out;
}

// --- Longueurs, couleurs, matrices ---------------------------------------------------------------

const UNIT_PX: Record<string, number> = {
  px: 1,
  pt: 96 / 72,
  pc: 16,
  mm: 96 / 25.4,
  cm: 96 / 2.54,
  in: 96,
  em: 16,
  ex: 8,
  "": 1,
};

/** Longueur SVG en px ; null si absente, invalide ou en pourcentage. */
export function svgLength(v: string | null | undefined): number | null {
  if (v == null) return null;
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(px|pt|pc|mm|cm|in|em|ex)?\s*$/i.exec(v);
  if (!m) return null;
  const n = parseFloat(m[1]!);
  return Number.isFinite(n) ? n * UNIT_PX[(m[2] ?? "").toLowerCase()]! : null;
}

/** Longueur avec pourcentages (de `ref`) ; `d` si absente ou invalide. */
function len(v: string | null | undefined, ref: number, d: number): number {
  if (v == null) return d;
  const t = v.trim();
  if (t.endsWith("%")) {
    const n = parseFloat(t);
    return Number.isFinite(n) ? (n / 100) * ref : d;
  }
  return svgLength(t) ?? d;
}

type Mat = [number, number, number, number, number, number];
const IDENT: Mat = [1, 0, 0, 1, 0, 0];

/** m · n (n s'applique d'abord). */
const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Mat, x: number, y: number): [number, number] => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

/** Matrice d'un attribut `transform` (translate, scale, rotate, matrix, skewX, skewY). */
export function parseTransform(attr: string | null | undefined): Mat {
  let m: Mat = IDENT;
  if (!attr) return m;
  const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  for (let t = re.exec(attr); t; t = re.exec(attr)) {
    const a = t[2]!
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (a.some((v) => !Number.isFinite(v))) continue;
    const name = t[1]!.toLowerCase();
    let n: Mat | null = null;
    if (name === "translate" && a.length >= 1) n = [1, 0, 0, 1, a[0]!, a[1] ?? 0];
    else if (name === "scale" && a.length >= 1) n = [a[0]!, 0, 0, a[1] ?? a[0]!, 0, 0];
    else if (name === "rotate" && a.length >= 1) {
      const r = (a[0]! * Math.PI) / 180;
      const c = Math.cos(r);
      const s = Math.sin(r);
      const cx = a[1] ?? 0;
      const cy = a[2] ?? 0;
      n = [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
    } else if (name === "matrix" && a.length === 6) n = a as Mat;
    else if (name === "skewx" && a.length >= 1) n = [1, 0, Math.tan((a[0]! * Math.PI) / 180), 1, 0, 0];
    else if (name === "skewy" && a.length >= 1) n = [1, Math.tan((a[0]! * Math.PI) / 180), 0, 1, 0, 0];
    if (n) m = mul(m, n);
  }
  return m;
}

interface Decomp {
  sx: number;
  sy: number;
  rotation: number;
  /** Facteur d'échelle moyen (pour les épaisseurs de trait et les tailles de police). */
  k: number;
  skewed: boolean;
}

function decompose(m: Mat): Decomp | null {
  const sx = Math.hypot(m[0], m[1]);
  const det = m[0] * m[3] - m[1] * m[2];
  if (sx < 1e-9 || Math.abs(det) < 1e-12) return null;
  const sy = det / sx;
  const skew = Math.abs(m[0] * m[2] + m[1] * m[3]) / (sx * Math.abs(sy));
  let rot = (Math.atan2(m[1], m[0]) * 180) / Math.PI;
  if (rot < 0) rot += 360;
  if (rot >= 360 - 1e-9) rot = 0;
  return {
    sx,
    sy: Math.abs(sy),
    rotation: Math.round(rot * 1000) / 1000,
    k: Math.sqrt(Math.abs(det)),
    skewed: skew > 1e-3,
  };
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
}

/** Boîte (centre transformé, taille mise à l'échelle, rotation) d'un rectangle local. Pas pour les matrices inclinées. */
function placeBox(m: Mat, d: Decomp, lx: number, ly: number, lw: number, lh: number): Box {
  const [cx, cy] = apply(m, lx + lw / 2, ly + lh / 2);
  const w = lw * d.sx;
  const h = lh * d.sy;
  return { x: cx - w / 2, y: cy - h / 2, w, h, rotation: d.rotation };
}

// --- Couleurs ------------------------------------------------------------------------------------

interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED: Record<string, string> = {
  black: "#000000",
  white: "#ffffff",
  red: "#ff0000",
  green: "#008000",
  lime: "#00ff00",
  blue: "#0000ff",
  yellow: "#ffff00",
  cyan: "#00ffff",
  aqua: "#00ffff",
  magenta: "#ff00ff",
  fuchsia: "#ff00ff",
  gray: "#808080",
  grey: "#808080",
  silver: "#c0c0c0",
  maroon: "#800000",
  olive: "#808000",
  purple: "#800080",
  teal: "#008080",
  navy: "#000080",
  orange: "#ffa500",
  pink: "#ffc0cb",
  brown: "#a52a2a",
  gold: "#ffd700",
  indigo: "#4b0082",
  violet: "#ee82ee",
  transparent: "#00000000",
};

function parseColor(v: string): RGBA | null {
  const t = v.trim().toLowerCase();
  const named = NAMED[t];
  const s = named ?? t;
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1]!;
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  m = /^rgba?\(\s*([^)]*)\)$/.exec(s);
  if (m) {
    const parts = m[1]!.split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const ch = (p: string) => (p.endsWith("%") ? (parseFloat(p) / 100) * 255 : parseFloat(p));
    const [r, g, b] = [ch(parts[0]!), ch(parts[1]!), ch(parts[2]!)];
    const a = parts[3] ? (parts[3].endsWith("%") ? parseFloat(parts[3]) / 100 : parseFloat(parts[3])) : 1;
    if (![r, g, b, a].every(Number.isFinite)) return null;
    const c = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
    return { r: c(r), g: c(g), b: c(b), a: Math.max(0, Math.min(1, a)) };
  }
  return null;
}

function cssColor(c: RGBA): string {
  if (c.a >= 0.999) return "#" + [c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, "0")).join("");
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${Math.round(c.a * 1000) / 1000})`;
}

type Paint = { t: "none" } | { t: "color"; c: RGBA } | { t: "raw"; css: string } | { t: "grad"; fill: Fill };

// --- Chemins -------------------------------------------------------------------------------------

type Seg = { c: "M" | "L" | "C" | "Z"; p: number[] };

class PathScanner {
  i = 0;
  constructor(readonly s: string) {}
  skip(): void {
    while (this.i < this.s.length && /[\s,]/.test(this.s[this.i]!)) this.i++;
  }
  done(): boolean {
    this.skip();
    return this.i >= this.s.length;
  }
  peekCmd(): string | null {
    this.skip();
    const ch = this.s[this.i];
    return ch && /[MmLlHhVvCcSsQqTtAaZz]/.test(ch) ? ch : null;
  }
  num(): number {
    this.skip();
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(this.s.slice(this.i, this.i + 40));
    if (!m) throw new Error("nombre attendu");
    this.i += m[0].length;
    return parseFloat(m[0]);
  }
  flag(): number {
    this.skip();
    const ch = this.s[this.i];
    if (ch !== "0" && ch !== "1") throw new Error("drapeau d'arc attendu");
    this.i++;
    return ch === "1" ? 1 : 0;
  }
}

/** Arc elliptique SVG → courbes de Bézier cubiques [c1x, c1y, c2x, c2y, x, y]. */
function arcToCubics(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  phiDeg: number,
  fa: number,
  fs: number,
  x2: number,
  y2: number,
): number[][] {
  if (x1 === x2 && y1 === y2) return [];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]];
  const phi = (phiDeg * Math.PI) / 180;
  const cp = Math.cos(phi);
  const sp = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cp * dx + sp * dy;
  const y1p = -sp * dx + cp * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const coef = (fa === fs ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;
  const cx = cp * cxp - sp * cyp + (x1 + x2) / 2;
  const cy = sp * cxp + cp * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!fs && dth > 0) dth -= 2 * Math.PI;
  else if (fs && dth < 0) dth += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dth) / (Math.PI / 2) - 1e-9));
  const delta = dth / n;
  const t = (4 / 3) * Math.tan(delta / 4);
  const map = (ux: number, uy: number): [number, number] => [
    cx + rx * cp * ux - ry * sp * uy,
    cy + rx * sp * ux + ry * cp * uy,
  ];
  const out: number[][] = [];
  for (let i = 0; i < n; i++) {
    const a = th1 + i * delta;
    const b = a + delta;
    const p1 = map(Math.cos(a) - t * Math.sin(a), Math.sin(a) + t * Math.cos(a));
    const p2 = map(Math.cos(b) + t * Math.sin(b), Math.sin(b) - t * Math.cos(b));
    const p3: [number, number] = i === n - 1 ? [x2, y2] : map(Math.cos(b), Math.sin(b));
    out.push([p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]]);
  }
  return out;
}

/**
 * Données d'un tracé SVG → segments absolus M/L/C/Z (H, V, S, Q, T et arcs convertis).
 * `tooMany` : plus de `cap` commandes (le tracé n'est alors pas retraité). Lève si la syntaxe est invalide.
 */
function parsePathData(d: string, cap: number): { segs: Seg[]; tooMany: boolean } {
  const sc = new PathScanner(d);
  const segs: Seg[] = [];
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lcx = 0; // dernier point de contrôle cubique (S)
  let lcy = 0;
  let lqx = 0; // dernier point de contrôle quadratique (T)
  let lqy = 0;
  let prev = "";
  let count = 0;
  while (!sc.done()) {
    const c = sc.peekCmd();
    if (c) {
      sc.i++;
      cmd = c;
      if (c === "Z" || c === "z") {
        segs.push({ c: "Z", p: [] });
        cx = sx;
        cy = sy;
        prev = "Z";
        if (++count > cap) return { segs: [], tooMany: true };
        continue;
      }
    } else if (!cmd || cmd === "Z" || cmd === "z") throw new Error("commande attendue");
    if (++count > cap) return { segs: [], tooMany: true };
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? cx : 0;
    const oy = rel ? cy : 0;
    switch (cmd.toUpperCase()) {
      case "M": {
        cx = sc.num() + ox;
        cy = sc.num() + oy;
        sx = cx;
        sy = cy;
        segs.push({ c: "M", p: [cx, cy] });
        cmd = rel ? "l" : "L";
        prev = "M";
        break;
      }
      case "L": {
        cx = sc.num() + ox;
        cy = sc.num() + oy;
        segs.push({ c: "L", p: [cx, cy] });
        prev = "L";
        break;
      }
      case "H": {
        cx = sc.num() + ox;
        segs.push({ c: "L", p: [cx, cy] });
        prev = "L";
        break;
      }
      case "V": {
        cy = sc.num() + oy;
        segs.push({ c: "L", p: [cx, cy] });
        prev = "L";
        break;
      }
      case "C": {
        const x1 = sc.num() + ox;
        const y1 = sc.num() + oy;
        const x2 = sc.num() + ox;
        const y2 = sc.num() + oy;
        const x = sc.num() + ox;
        const y = sc.num() + oy;
        segs.push({ c: "C", p: [x1, y1, x2, y2, x, y] });
        lcx = x2;
        lcy = y2;
        cx = x;
        cy = y;
        prev = "C";
        break;
      }
      case "S": {
        const x1 = prev === "C" ? 2 * cx - lcx : cx;
        const y1 = prev === "C" ? 2 * cy - lcy : cy;
        const x2 = sc.num() + ox;
        const y2 = sc.num() + oy;
        const x = sc.num() + ox;
        const y = sc.num() + oy;
        segs.push({ c: "C", p: [x1, y1, x2, y2, x, y] });
        lcx = x2;
        lcy = y2;
        cx = x;
        cy = y;
        prev = "C";
        break;
      }
      case "Q":
      case "T": {
        let qx: number;
        let qy: number;
        if (cmd.toUpperCase() === "Q") {
          qx = sc.num() + ox;
          qy = sc.num() + oy;
        } else {
          qx = prev === "Q" ? 2 * cx - lqx : cx;
          qy = prev === "Q" ? 2 * cy - lqy : cy;
        }
        const x = sc.num() + ox;
        const y = sc.num() + oy;
        segs.push({
          c: "C",
          p: [cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy), x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), x, y],
        });
        lqx = qx;
        lqy = qy;
        cx = x;
        cy = y;
        prev = "Q";
        break;
      }
      case "A": {
        const rx = sc.num();
        const ry = sc.num();
        const rot = sc.num();
        const fa = sc.flag();
        const fs = sc.flag();
        const x = sc.num() + ox;
        const y = sc.num() + oy;
        const cubics = arcToCubics(cx, cy, rx, ry, rot, fa, fs, x, y);
        if (cubics.length === 0) segs.push({ c: "L", p: [x, y] });
        for (const cu of cubics) segs.push({ c: "C", p: cu });
        cx = x;
        cy = y;
        prev = "A";
        break;
      }
    }
  }
  if (segs.length === 0 || segs[0]!.c !== "M") throw new Error("le tracé doit commencer par un déplacement");
  return { segs, tooMany: false };
}

function transformSegs(segs: Seg[], m: Mat): Seg[] {
  return segs.map((s) => {
    const p: number[] = [];
    for (let i = 0; i < s.p.length; i += 2) {
      const [x, y] = apply(m, s.p[i]!, s.p[i + 1]!);
      p.push(x, y);
    }
    return { c: s.c, p };
  });
}

/** Boîte englobante exacte (extrema des cubiques inclus). */
function segsBounds(segs: Seg[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  for (const s of segs) {
    if (s.c === "M" || s.c === "L") {
      cx = s.p[0]!;
      cy = s.p[1]!;
      if (s.c === "M") {
        sx = cx;
        sy = cy;
      }
      add(cx, cy);
    } else if (s.c === "Z") {
      cx = sx;
      cy = sy;
    } else {
      const [x1, y1, x2, y2, x, y] = s.p as [number, number, number, number, number, number];
      add(x, y);
      const axis = (p0: number, p1: number, p2: number, p3: number, at: (v: number) => void) => {
        const a = -p0 + 3 * p1 - 3 * p2 + p3;
        const b = 2 * (p0 - 2 * p1 + p2);
        const c = p1 - p0;
        const ts: number[] = [];
        if (Math.abs(a) < 1e-12) {
          if (Math.abs(b) > 1e-12) ts.push(-c / b);
        } else {
          const disc = b * b - 4 * a * c;
          if (disc >= 0) {
            const r = Math.sqrt(disc);
            ts.push((-b + r) / (2 * a), (-b - r) / (2 * a));
          }
        }
        for (const t of ts) {
          if (t > 0 && t < 1) {
            const u = 1 - t;
            at(u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3);
          }
        }
      };
      axis(cx, x1, x2, x, (v) => add(v, cy));
      axis(cy, y1, y2, y, (v) => add(cx, v));
      cx = x;
      cy = y;
    }
  }
  return { minX, minY, maxX, maxY };
}

const round = (n: number, p = 3): number => {
  const f = 10 ** p;
  const v = Math.round(n * f) / f;
  return Object.is(v, -0) ? 0 : v;
};

function segsToD(segs: Seg[], dx: number, dy: number, precision: number): string {
  const out: string[] = [];
  for (const s of segs) {
    if (s.c === "Z") out.push("Z");
    else {
      const nums: number[] = [];
      for (let i = 0; i < s.p.length; i += 2)
        nums.push(round(s.p[i]! + dx, precision), round(s.p[i + 1]! + dy, precision));
      out.push(s.c + nums.join(" "));
    }
  }
  return out.join(" ");
}

const polySegs = (pts: number[], close: boolean): Seg[] => {
  const segs: Seg[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) segs.push({ c: i === 0 ? "M" : "L", p: [pts[i]!, pts[i + 1]!] });
  if (close && segs.length) segs.push({ c: "Z", p: [] });
  return segs;
};

function ellipseSegs(cx: number, cy: number, rx: number, ry: number): Seg[] {
  const segs: Seg[] = [{ c: "M", p: [cx + rx, cy] }];
  for (const cu of arcToCubics(cx + rx, cy, rx, ry, 0, 0, 1, cx - rx, cy)) segs.push({ c: "C", p: cu });
  for (const cu of arcToCubics(cx - rx, cy, rx, ry, 0, 0, 1, cx + rx, cy)) segs.push({ c: "C", p: cu });
  segs.push({ c: "Z", p: [] });
  return segs;
}

// --- Style (attributs de présentation + <style> simple + attribut style) --------------------------

const INHERITED = [
  "fill",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-linecap",
  "fill-opacity",
  "stroke-opacity",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "visibility",
  "fill-rule",
];
const OWN = ["opacity", "display", "filter", "mask", "clip-path", "stop-color", "stop-opacity"];
const ALL_PROPS = new Set([...INHERITED, ...OWN]);

interface Rule {
  sel: string;
  decl: Record<string, string>;
}

function parseDecls(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of css.split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const k = part.slice(0, i).trim().toLowerCase();
    const v = part
      .slice(i + 1)
      .replace(/!important/i, "")
      .trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function parseSheet(svg: Element): Rule[] {
  const rules: Rule[] = [];
  for (const s of Array.from(svg.getElementsByTagName("style"))) {
    const css = (s.textContent ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    const re = /([^{}]+)\{([^{}]*)\}/g;
    for (let m = re.exec(css); m; m = re.exec(css)) {
      const sels = m[1]!.trim();
      if (sels.startsWith("@")) continue;
      const decl = parseDecls(m[2]!);
      for (const sel of sels.split(",")) rules.push({ sel: sel.trim(), decl });
    }
  }
  return rules;
}

function selMatches(el: Element, sel: string): boolean {
  const m = /^(\*|[a-zA-Z][\w-]*)?((?:[.#][\w-]+)*)$/.exec(sel);
  if (!m || (!m[1] && !m[2])) return false;
  if (m[1] && m[1] !== "*" && m[1].toLowerCase() !== el.localName.toLowerCase()) return false;
  const classes = (el.getAttribute("class") ?? "").split(/\s+/);
  for (const part of m[2] ? (m[2].match(/[.#][\w-]+/g) ?? []) : []) {
    if (part[0] === "." ? !classes.includes(part.slice(1)) : el.getAttribute("id") !== part.slice(1)) return false;
  }
  return true;
}

// --- Conversion ----------------------------------------------------------------------------------

const SKIP_TAGS = new Set([
  "defs",
  "symbol",
  "clippath",
  "mask",
  "filter",
  "lineargradient",
  "radialgradient",
  "pattern",
  "marker",
  "metadata",
  "title",
  "desc",
  "style",
  "script",
  "namedview",
  "stop",
]);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

interface Ctx {
  m: Mat;
  inh: Record<string, string>;
  opacity: number;
  depth: number;
}

export interface SvgConversion {
  nodes: VisualNode[];
  warnings: string[];
}

/**
 * Convertit un SVG en nœuds éditables placés dans `target` (le viewBox est ajusté dans la cible en
 * conservant les proportions, centré). Les groupes sont aplatis (transformations intégrées à la géométrie).
 * Lève `SvgImportError` si le SVG est invalide ou dépasse 5 Mo.
 */
export function svgToNodes(svg: string, target: { x: number; y: number; w: number; h: number }): SvgConversion {
  if (!(target.w > 0) || !(target.h > 0)) throw new SvgImportError("La zone d'insertion du SVG est vide.");
  const clean = sanitizeSvg(svg);
  const doc = new DOMParser().parseFromString(clean, "image/svg+xml");
  const root = doc.documentElement;

  const warnings = new Set<string>();
  const warn = (s: string) => warnings.add(s);
  const nodes: VisualNode[] = [];

  const ids = new Map<string, Element>();
  for (const el of Array.from(root.querySelectorAll("[id]"))) {
    const id = el.getAttribute("id");
    if (id && !ids.has(id)) ids.set(id, el);
  }
  const sheet = parseSheet(root);

  // Repère du SVG : viewBox, ou width/height, ajusté dans la cible.
  let minX = 0;
  let minY = 0;
  let vw = 0;
  let vh = 0;
  const vb = (root.getAttribute("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0)
    [minX, minY, vw, vh] = vb as [number, number, number, number];
  else {
    vw = svgLength(root.getAttribute("width")) ?? 0;
    vh = svgLength(root.getAttribute("height")) ?? 0;
    if (!(vw > 0) || !(vh > 0)) {
      vw = 100;
      vh = 100;
      warn("Dimensions du SVG non précisées : 100 × 100 supposé.");
    }
  }
  const none = /^\s*none/i.test(root.getAttribute("preserveAspectRatio") ?? "");
  const sxBase = none ? target.w / vw : Math.min(target.w / vw, target.h / vh);
  const syBase = none ? target.h / vh : sxBase;
  const base: Mat = [
    sxBase,
    0,
    0,
    syBase,
    target.x + (target.w - vw * sxBase) / 2 - minX * sxBase,
    target.y + (target.h - vh * syBase) / 2 - minY * syBase,
  ];

  const declared = (el: Element): Record<string, string> => {
    const d: Record<string, string> = {};
    for (const a of Array.from(el.attributes))
      if (ALL_PROPS.has(a.name.toLowerCase())) d[a.name.toLowerCase()] = a.value.trim();
    for (const r of sheet)
      if (selMatches(el, r.sel)) for (const [k, v] of Object.entries(r.decl)) if (ALL_PROPS.has(k)) d[k] = v;
    const st = el.getAttribute("style");
    if (st) for (const [k, v] of Object.entries(parseDecls(st))) if (ALL_PROPS.has(k)) d[k] = v;
    return d;
  };

  // --- Dégradés ---
  const gradientStops = (el: Element, depth = 0): { offset: number; color: string }[] => {
    const own = Array.from(el.children).filter((c) => c.localName === "stop");
    if (own.length === 0) {
      const href = el.getAttribute("href") ?? el.getAttribute("xlink:href");
      const ref = href?.startsWith("#") ? ids.get(href.slice(1)) : undefined;
      return ref && depth < 5 ? gradientStops(ref, depth + 1) : [];
    }
    const stops: { offset: number; color: string }[] = [];
    let last = 0;
    for (const s of own) {
      const d = declared(s);
      const raw = (s.getAttribute("offset") ?? "0").trim();
      let off = raw.endsWith("%") ? parseFloat(raw) / 100 : parseFloat(raw);
      if (!Number.isFinite(off)) off = 0;
      off = Math.max(last, Math.min(1, Math.max(0, off)));
      last = off;
      const c = parseColor(d["stop-color"] ?? "#000000") ?? { r: 0, g: 0, b: 0, a: 1 };
      const so = parseFloat(d["stop-opacity"] ?? "1");
      stops.push({ offset: off, color: cssColor({ ...c, a: c.a * (Number.isFinite(so) ? so : 1) }) });
    }
    return stops;
  };

  const gradientFill = (el: Element): Fill | null => {
    const stops = gradientStops(el);
    if (stops.length === 0) return null;
    if (stops.length === 1) return solid(stops[0]!.color);
    if (el.getAttribute("gradientTransform")) warn("La transformation d'un dégradé est ignorée (dégradé approximé).");
    if (el.localName === "radialGradient") return { type: "radial", stops };
    const g = (n: string, d: number) => {
      const v = (el.getAttribute(n) ?? "").trim();
      if (!v) return d;
      const f = v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v);
      return Number.isFinite(f) ? f : d;
    };
    const dx = g("x2", 1) - g("x1", 0);
    const dy = g("y2", 0) - g("y1", 0);
    let angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    if (angle < 0) angle += 360;
    return { type: "linear", angle: Math.round(angle * 100) / 100, stops };
  };

  const paintOf = (value: string | undefined, role: "fill" | "stroke", inh: Record<string, string>): Paint => {
    const v = (value ?? (role === "fill" ? "#000000" : "none")).trim();
    if (!v || /^none$/i.test(v) || /^transparent$/i.test(v)) return { t: "none" };
    if (/^currentcolor$/i.test(v)) return paintOf(inh.color ?? "#000000", role, inh);
    const url = /^url\(\s*['"]?#([^)'"]+)['"]?\s*\)\s*(.*)$/i.exec(v);
    if (url) {
      const el = ids.get(url[1]!);
      if (el && /gradient$/i.test(el.localName)) {
        const f = gradientFill(el);
        if (f) {
          if (role === "stroke") {
            warn("Un contour en dégradé est remplacé par la première couleur du dégradé.");
            const first = f.type === "solid" ? f.color : f.type === "none" ? "#000000" : f.stops[0]!.color;
            return { t: "raw", css: first };
          }
          return { t: "grad", fill: f };
        }
      } else warn("Un motif de remplissage (pattern) n'est pas converti : remplissage supprimé.");
      return url[2] ? paintOf(url[2], role, inh) : { t: "none" };
    }
    const c = parseColor(v);
    if (c) return { t: "color", c };
    if (/^(hsla?\(|[a-z]+$)/i.test(v)) return { t: "raw", css: v };
    warn(`Couleur « ${v.slice(0, 30)} » non reconnue : noir utilisé.`);
    return { t: "color", c: { r: 0, g: 0, b: 0, a: 1 } };
  };

  /** Fill du modèle + facteur d'opacité à reporter sur le nœud quand l'alpha ne peut pas se porter par la couleur. */
  const toFill = (p: Paint, alpha: number): { fill: Fill; fold: number } => {
    if (p.t === "none") return { fill: { type: "none" }, fold: 1 };
    if (p.t === "color") return { fill: solid(cssColor({ ...p.c, a: p.c.a * alpha })), fold: 1 };
    if (p.t === "raw") return { fill: solid(p.css), fold: alpha };
    return { fill: p.fill, fold: alpha };
  };

  const styleOf = (inh: Record<string, string>, k: number, forceNoFill = false) => {
    const fillP = forceNoFill ? ({ t: "none" } as Paint) : paintOf(inh.fill, "fill", inh);
    const fa = parseFloat(inh["fill-opacity"] ?? "1");
    const { fill, fold: f1 } = toFill(fillP, Number.isFinite(fa) ? Math.max(0, Math.min(1, fa)) : 1);
    if (inh["fill-rule"] === "evenodd")
      warn("La règle de remplissage « evenodd » n'est pas prise en charge (nonzero utilisé).");
    let stroke: Stroke | undefined;
    let f2 = 1;
    const strokeP = paintOf(inh.stroke, "stroke", inh);
    const sw = len(inh["stroke-width"], vw, 1) * k;
    if (strokeP.t !== "none" && sw > 0) {
      const sa = parseFloat(inh["stroke-opacity"] ?? "1");
      const r = toFill(strokeP, Number.isFinite(sa) ? Math.max(0, Math.min(1, sa)) : 1);
      f2 = r.fold;
      stroke = { color: r.fill.type === "solid" ? r.fill.color : "#000000", width: round(sw) };
      if (/round/i.test(inh["stroke-linecap"] ?? "")) stroke.cap = "round";
      const dash = (inh["stroke-dasharray"] ?? "")
        .split(/[\s,]+/)
        .map(parseFloat)
        .filter((n) => Number.isFinite(n));
      if (dash.length && dash.some((n) => n > 0)) stroke.dash = dash[0]! <= sw * 1.5 ? "dotted" : "dashed";
    }
    return { fill, stroke, fold: f1 * f2 };
  };

  const finish = <T extends VisualNode>(node: T, name: string, el: Element, opacity: number, fold: number): T => {
    const id = el.getAttribute("id");
    node.name = id ? id.slice(0, 60) : name;
    node.opacity = Math.max(0, Math.min(1, round(opacity * fold, 4)));
    return node;
  };

  let visits = 0;
  const pushNode = (n: VisualNode): void => {
    if (nodes.length < MAX_NODES) nodes.push(n);
    else warn(`Le SVG contient plus de ${MAX_NODES} éléments : le surplus est ignoré.`);
  };

  /** Chemin en coordonnées locales → nœud `path` placé selon la matrice. */
  const emitPath = (
    segs: Seg[],
    m: Mat,
    name: string,
    el: Element,
    inh: Record<string, string>,
    opacity: number,
    noFill = false,
  ): void => {
    const dec = decompose(m);
    if (!dec) return;
    const abs = transformSegs(segs, m);
    const b = segsBounds(abs);
    if (![b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite)) return;
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const W = bw < 1e-6 ? 1 : bw;
    const H = bh < 1e-6 ? 1 : bh;
    const ox = bw < 1e-6 ? 0.5 : 0;
    const oy = bh < 1e-6 ? 0.5 : 0;
    const precision = segs.length > 2000 ? 2 : 3;
    const d = segsToD(abs, -b.minX + ox, -b.minY + oy, precision);
    if (d.length > MAX_D_LENGTH) {
      warn("Un tracé trop volumineux a été ignoré.");
      return;
    }
    const st = styleOf(inh, dec.k, noFill);
    if (st.fill.type === "none" && !st.stroke) return;
    const node = newShape("triangle", b.minX - ox, b.minY - oy, W, H) as PathNode;
    delete node.shape;
    node.d = d;
    node.viewBox = { w: round(W), h: round(H) };
    node.fill = st.fill;
    if (st.stroke) node.stroke = st.stroke;
    else delete node.stroke;
    pushNode(finish(node, name, el, opacity, st.fold));
  };

  const walk = (el: Element, ctx: Ctx): void => {
    if (++visits > 50_000 || ctx.depth > 24) return;
    const tag = el.localName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    const own = declared(el);
    if ((own.display ?? "").toLowerCase() === "none") return;
    const inh = { ...ctx.inh };
    for (const k of INHERITED) if (own[k] !== undefined) inh[k] = own[k]!;
    const opacityRaw = parseFloat(own.opacity ?? "1");
    const opacity = ctx.opacity * (Number.isFinite(opacityRaw) ? Math.max(0, Math.min(1, opacityRaw)) : 1);
    const m = mul(ctx.m, parseTransform(el.getAttribute("transform")));
    for (const p of ["filter", "mask", "clip-path"] as const) {
      const v = own[p];
      if (v && !/^none$/i.test(v))
        warn(
          `Un effet « ${p === "filter" ? "filtre" : p === "mask" ? "masque" : "détourage"} » n'est pas converti : il est ignoré.`,
        );
    }
    const child: Ctx = { m, inh, opacity, depth: ctx.depth + 1 };
    const hidden = /^(hidden|collapse)$/i.test(inh.visibility ?? "");
    const num = (n: string, d = 0) => len(el.getAttribute(n), vw, d);

    switch (tag) {
      case "svg":
      case "g":
      case "a":
      case "switch": {
        let cm = m;
        if (tag === "svg") cm = mul(m, [1, 0, 0, 1, num("x"), num("y")]);
        for (const c of Array.from(el.children)) walk(c, { ...child, m: cm });
        return;
      }
      case "use": {
        const href = el.getAttribute("href") ?? el.getAttribute("xlink:href") ?? "";
        const ref = href.startsWith("#") ? ids.get(href.slice(1)) : undefined;
        if (!ref || ref === el || ref.contains(el)) return;
        const um = mul(m, [1, 0, 0, 1, num("x"), num("y")]);
        if (ref.localName === "symbol") for (const c of Array.from(ref.children)) walk(c, { ...child, m: um });
        else walk(ref, { ...child, m: um });
        return;
      }
      case "rect": {
        if (hidden) return;
        const x = num("x");
        const y = num("y");
        const w = num("width");
        const h = num("height");
        if (!(w > 0) || !(h > 0)) return;
        const dec = decompose(m);
        if (!dec) return;
        if (dec.skewed)
          return emitPath(polySegs([x, y, x + w, y, x + w, y + h, x, y + h], true), m, "Rectangle", el, inh, opacity);
        const rxA = el.getAttribute("rx");
        const ryA = el.getAttribute("ry");
        const r = Math.max(0, Math.min(len(rxA ?? ryA, vw, 0), w / 2, h / 2));
        const box = placeBox(m, dec, x, y, w, h);
        const st = styleOf(inh, dec.k);
        if (st.fill.type === "none" && !st.stroke) return;
        const n: RectNode = newRect(round(box.x), round(box.y), round(box.w), round(box.h));
        n.fill = st.fill;
        if (st.stroke) n.stroke = st.stroke;
        n.radius = round(r * dec.k);
        n.rotation = box.rotation;
        return pushNode(finish(n, "Rectangle", el, opacity, st.fold));
      }
      case "circle":
      case "ellipse": {
        if (hidden) return;
        const cx = num("cx");
        const cy = num("cy");
        const rx = tag === "circle" ? num("r") : num("rx");
        const ry = tag === "circle" ? rx : num("ry");
        if (!(rx > 0) || !(ry > 0)) return;
        const dec = decompose(m);
        if (!dec) return;
        if (dec.skewed) return emitPath(ellipseSegs(cx, cy, rx, ry), m, "Ellipse", el, inh, opacity);
        const box = placeBox(m, dec, cx - rx, cy - ry, 2 * rx, 2 * ry);
        const st = styleOf(inh, dec.k);
        if (st.fill.type === "none" && !st.stroke) return;
        const n: EllipseNode = newEllipse(round(box.x), round(box.y), round(box.w), round(box.h));
        n.fill = st.fill;
        if (st.stroke) n.stroke = st.stroke;
        n.rotation = box.rotation;
        return pushNode(finish(n, tag === "circle" ? "Cercle" : "Ellipse", el, opacity, st.fold));
      }
      case "line": {
        if (hidden) return;
        return emitPath(
          polySegs([num("x1"), num("y1"), num("x2"), num("y2")], false),
          m,
          "Ligne",
          el,
          inh,
          opacity,
          true,
        );
      }
      case "polyline":
      case "polygon": {
        if (hidden) return;
        const pts = (el.getAttribute("points") ?? "")
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        if (pts.length < 4 || pts.some((n) => !Number.isFinite(n))) return;
        return emitPath(
          polySegs(pts, tag === "polygon"),
          m,
          tag === "polygon" ? "Polygone" : "Polyligne",
          el,
          inh,
          opacity,
        );
      }
      case "path": {
        if (hidden) return;
        const d = el.getAttribute("d") ?? "";
        if (!d.trim()) return;
        let parsed: { segs: Seg[]; tooMany: boolean };
        try {
          parsed = parsePathData(d, SVG_MAX_PATH_SEGMENTS);
        } catch {
          warn("Un tracé au format invalide a été ignoré.");
          return;
        }
        if (!parsed.tooMany) return emitPath(parsed.segs, m, "Tracé", el, inh, opacity);
        // Tracé complexe : conservé tel quel, dans la boîte du repère du SVG.
        if (d.length > MAX_D_LENGTH) {
          warn("Un tracé trop volumineux a été ignoré.");
          return;
        }
        const dec = decompose(m);
        if (!dec) return;
        const box = placeBox(m, dec, 0, 0, vw, vh);
        const st = styleOf(inh, dec.k);
        const n = newShape("triangle", round(box.x), round(box.y), round(box.w), round(box.h)) as PathNode;
        delete n.shape;
        n.d = d;
        n.viewBox = { w: vw, h: vh };
        n.fill = st.fill;
        if (st.stroke) n.stroke = st.stroke;
        else delete n.stroke;
        n.rotation = box.rotation;
        warn(`Tracé complexe (plus de ${SVG_MAX_PATH_SEGMENTS} segments) conservé tel quel.`);
        return pushNode(finish(n, "Tracé complexe", el, opacity, st.fold));
      }
      case "text": {
        if (hidden) return;
        return emitText(el, m, inh, opacity);
      }
      case "image":
        warn("Une image intégrée au SVG n'est pas convertie : elle est ignorée.");
        return;
      default:
        return;
    }
  };

  const emitText = (el: Element, m: Mat, inh: Record<string, string>, opacity: number): void => {
    const lines: string[] = [];
    let cur = "";
    const flush = () => {
      const t = cur.replace(/\s+/g, " ").trim();
      if (t) lines.push(t);
      cur = "";
    };
    const visit = (n: Node): void => {
      for (const c of Array.from(n.childNodes)) {
        if (c.nodeType === 3) cur += c.nodeValue ?? "";
        else if (c.nodeType === 1) {
          const ce = c as Element;
          if (ce.localName === "tspan" || ce.localName === "textPath") {
            if (ce.hasAttribute("y") || ce.hasAttribute("dy")) flush();
            visit(ce);
          }
        }
      }
    };
    visit(el);
    flush();
    if (lines.length === 0) return;
    const dec = decompose(m);
    if (!dec) return;
    if (dec.skewed) warn("L'inclinaison d'un texte est ignorée.");
    const first = (n: string) => parseFloat((el.getAttribute(n) ?? "").trim().split(/[\s,]+/)[0] ?? "");
    const x = Number.isFinite(first("x")) ? first("x") : 0;
    const y = Number.isFinite(first("y")) ? first("y") : 0;
    const fs0 = Math.max(1, len(inh["font-size"], vw, 16));
    const chars = Math.max(...lines.map((l) => l.length), 1);
    const lw = Math.max(fs0, chars * fs0 * 0.6);
    const lh = lines.length * fs0 * 1.25;
    const anchor = (inh["text-anchor"] ?? "start").toLowerCase();
    const lx = anchor === "middle" ? x - lw / 2 : anchor === "end" ? x - lw : x;
    const ly = y - fs0 * 0.93;
    const box = placeBox(m, dec, lx, ly, lw, lh);
    const fillP = paintOf(inh.fill, "fill", inh);
    const fa = parseFloat(inh["fill-opacity"] ?? "1");
    const { fill, fold } = toFill(fillP, Number.isFinite(fa) ? Math.max(0, Math.min(1, fa)) : 1);
    if (fill.type === "none") return;
    const color = fill.type === "solid" ? fill.color : fill.stops[0]!.color;
    const weight = (inh["font-weight"] ?? "").toLowerCase();
    const family = (inh["font-family"] ?? "").trim();
    const node: TextNode = newText(
      round(box.x),
      round(box.y),
      round(box.w),
      round(box.h),
      lines.map((l) => `<p>${esc(l)}</p>`).join(""),
      {
        fontFamily: family ? `${family}, ${DEFAULT_FONT}` : DEFAULT_FONT,
        fontSize: round(fs0 * dec.k, 2),
        color,
        align: anchor === "middle" ? "center" : anchor === "end" ? "right" : "left",
        valign: "top",
        lineHeight: 1.25,
        ...(weight === "bold" || weight === "bolder" || parseInt(weight, 10) >= 600 ? { bold: true } : {}),
        ...(/italic|oblique/i.test(inh["font-style"] ?? "") ? { italic: true } : {}),
      },
    );
    node.rotation = box.rotation;
    pushNode(finish(node, "Texte", el, opacity, fold));
  };

  walk(root, { m: base, inh: {}, opacity: 1, depth: 0 });
  return { nodes, warnings: [...warnings] };
}
