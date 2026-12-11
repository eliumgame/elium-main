/** Outils de Retouche, leurs options et leurs raccourcis clavier (partagés par le canevas, la barre d'options et la vue). */
import type { SelectionMode } from "../model/selection";
import type { TextOptions } from "../tools/text";

export type RasterTool =
  | "move"
  | "marquee"
  | "ellipse"
  | "lasso"
  | "polygon"
  | "wand"
  | "crop"
  | "eyedropper"
  | "brush"
  | "eraser"
  | "clone"
  | "heal"
  | "gradient"
  | "bucket"
  | "text"
  | "shape"
  | "hand"
  | "zoom";

export const RASTER_TOOLS: RasterTool[] = [
  "move",
  "marquee",
  "ellipse",
  "lasso",
  "polygon",
  "wand",
  "crop",
  "eyedropper",
  "brush",
  "eraser",
  "clone",
  "heal",
  "gradient",
  "bucket",
  "text",
  "shape",
  "hand",
  "zoom",
];

/** Raccourci principal de chaque outil (une lettre) ; plusieurs outils d'une même touche alternent à chaque appui. */
export const TOOL_KEYS: Record<string, RasterTool[]> = {
  v: ["move"],
  m: ["marquee", "ellipse"],
  l: ["lasso", "polygon"],
  w: ["wand"],
  c: ["crop"],
  i: ["eyedropper"],
  b: ["brush"],
  e: ["eraser"],
  s: ["clone"],
  j: ["heal"],
  g: ["gradient", "bucket"],
  t: ["text"],
  u: ["shape"],
  h: ["hand"],
  z: ["zoom"],
};

export type ShapeToolKind = "rect" | "ellipse" | "line" | "arrow" | "highlight";

export interface ToolOptions {
  brush: { size: number; hardness: number; opacity: number; flow: number; spacing: number };
  /** Mode de combinaison des sélections (les touches Maj / Alt le surchargent). */
  selectionMode: SelectionMode;
  wandTolerance: number;
  wandContiguous: boolean;
  /** Pipette, baguette, pot de peinture, tampon : lire l'image composée plutôt que le calque actif. */
  sampleAll: boolean;
  bucketTolerance: number;
  bucketContiguous: boolean;
  bucketOpacity: number;
  gradientType: "linear" | "radial";
  shape: { kind: ShapeToolKind; stroke: number; fill: boolean; opacity: number };
  text: TextOptions;
  /** Rapport largeur/hauteur imposé au recadrage (0 = libre). */
  cropRatio: number;
}

export const DEFAULT_TOOL_OPTIONS: ToolOptions = {
  brush: { size: 24, hardness: 0.8, opacity: 1, flow: 1, spacing: 0.15 },
  selectionMode: "replace",
  wandTolerance: 32,
  wandContiguous: true,
  sampleAll: false,
  bucketTolerance: 32,
  bucketContiguous: true,
  bucketOpacity: 1,
  gradientType: "linear",
  shape: { kind: "rect", stroke: 4, fill: false, opacity: 1 },
  text: { size: 48, family: "sans-serif", bold: false, italic: false, color: [0, 0, 0], align: "left" },
  cropRatio: 0,
};

/** Outils qui peignent dans les pixels (exigent un calque raster visible et déverrouillé). */
export const PAINT_TOOLS: ReadonlySet<RasterTool> = new Set([
  "brush",
  "eraser",
  "clone",
  "heal",
  "gradient",
  "bucket",
  "text",
  "shape",
]);
