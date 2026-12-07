/**
 * Elium Studio — nœuds de la scène. Géométrie en pixels CSS (voir units.ts), rotation en degrés
 * (sens horaire) autour du centre. L'ordre dans `page.layers` est l'ordre d'empilement (z-order).
 */
import type { ChartData, TableData } from "../../slides/model";
import type { ShapeKind } from "../../canvas-kit/shapes";

export type { ShapeKind };

export type BlendMode = "normal" | "multiply" | "screen" | "overlay" | "darken" | "lighten";
export const BLEND_MODES: BlendMode[] = ["normal", "multiply", "screen", "overlay", "darken", "lighten"];

export interface GradientStop {
  /** 0…1 */
  offset: number;
  color: string;
}

export type Fill =
  | { type: "none" }
  | { type: "solid"; color: string }
  | { type: "linear"; angle: number; stops: GradientStop[] }
  | { type: "radial"; stops: GradientStop[] };

export type DashStyle = "solid" | "dashed" | "dotted";
export type ArrowHead = "none" | "arrow" | "dot";

export interface Stroke {
  color: string;
  width: number;
  dash?: DashStyle;
  cap?: "butt" | "round";
  startArrow?: ArrowHead;
  endArrow?: ArrowHead;
}

export interface Shadow {
  x: number;
  y: number;
  blur: number;
  color: string;
  /** 0…1 */
  opacity: number;
}

export interface Effects {
  shadow?: Shadow;
  /** Flou gaussien en px. */
  blur?: number;
  /** Contour extérieur (au-delà du trait de la forme). */
  outline?: { width: number; color: string };
}

/** Masque de recadrage d'un nœud (image surtout). */
export interface NodeMask {
  shape: "rect" | "roundRect" | "ellipse";
  /** Rayon en % de la boîte (roundRect). */
  radius?: number;
}

export interface NodeBase {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  /** 0…1 */
  opacity: number;
  blendMode: BlendMode;
  visible: boolean;
  locked: boolean;
  mask?: NodeMask;
  effects?: Effects;
  /** Identifiant du GroupNode qui contient ce nœud. */
  groupId?: string;
  flipX?: boolean;
  flipY?: boolean;
}

/** Groupe : enregistrement de calque. Ses membres portent `groupId`. Géométrie = boîte englobante des membres. */
export interface GroupNode extends NodeBase {
  type: "group";
  collapsed?: boolean;
}

export interface RectNode extends NodeBase {
  type: "rect";
  fill: Fill;
  stroke?: Stroke;
  /** Rayon d'arrondi en px. */
  radius: number;
}

export interface EllipseNode extends NodeBase {
  type: "ellipse";
  fill: Fill;
  stroke?: Stroke;
}

/** Forme prédéfinie (13 formes de Présentations) ou chemin SVG libre (`d`, dans `viewBox`). */
export interface PathNode extends NodeBase {
  type: "path";
  shape?: ShapeKind;
  d?: string;
  viewBox?: { w: number; h: number };
  fill: Fill;
  stroke?: Stroke;
  /** Arrondi (roundRect) en % de la boîte. */
  radius?: number;
}

export type TextAlign = "left" | "center" | "right" | "justify";
export type TextVAlign = "top" | "middle" | "bottom";

export interface TextBoxStyle {
  fontFamily: string;
  /** px */
  fontSize: number;
  color: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  align: TextAlign;
  valign: TextVAlign;
  /** Multiplicateur (1.2 = 120 %). */
  lineHeight: number;
  /** px */
  letterSpacing: number;
  shadow?: Shadow;
  stroke?: { width: number; color: string };
  /** Style de texte réutilisable appliqué (titre, corps…) — pour rester lié. */
  textStyleId?: string;
}

export interface TextNode extends NodeBase {
  type: "text";
  /** HTML riche assaini (jamais de HTML arbitraire). */
  html: string;
  style: TextBoxStyle;
  /** Fond du bloc de texte. */
  fill?: Fill;
}

export type ImageFit = "cover" | "contain" | "fill";

export interface ImageNode extends NodeBase {
  type: "image";
  /** sha256 de l'asset (jamais de base64 dans le document). */
  assetId: string;
  fit: ImageFit;
  /** Recadrage : zone visible de l'image source, en fractions 0…1. Absent = image entière. */
  crop?: { x: number; y: number; w: number; h: number };
  alt?: string;
  /** Marque l'image comme décorative (pas de texte alternatif requis). */
  decorative?: boolean;
}

export interface TableNode extends NodeBase {
  type: "table";
  table: TableData;
  fontSize: number;
  color: string;
  fontFamily: string;
}

export interface ChartNode extends NodeBase {
  type: "chart";
  chart: ChartData;
}

export type VisualNode = GroupNode | RectNode | EllipseNode | PathNode | TextNode | ImageNode | TableNode | ChartNode;
export type NodeType = VisualNode["type"];

export const NODE_TYPES: NodeType[] = ["group", "rect", "ellipse", "path", "text", "image", "table", "chart"];

export const isShapeNode = (n: VisualNode): n is RectNode | EllipseNode | PathNode =>
  n.type === "rect" || n.type === "ellipse" || n.type === "path";

export interface TextStyle {
  id: string;
  name: string;
  style: TextBoxStyle;
}

export interface BrandKit {
  colors: string[];
  fonts: string[];
  /** Logos : identifiants d'assets. */
  logos: string[];
}
