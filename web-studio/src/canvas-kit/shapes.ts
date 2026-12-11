/**
 * canvas-kit — description neutre des 13 formes (viewBox 0…100, sans React).
 * Présentations et Studio la rendent chacun à leur manière ; la géométrie reste unique.
 */

export type ShapeKind =
  | "rect"
  | "roundRect"
  | "ellipse"
  | "triangle"
  | "line"
  | "arrow"
  | "diamond"
  | "star"
  | "pentagon"
  | "hexagon"
  | "chevron"
  | "cloud"
  | "heart";

export const SHAPE_KINDS: ShapeKind[] = [
  "rect",
  "roundRect",
  "ellipse",
  "triangle",
  "line",
  "arrow",
  "diamond",
  "star",
  "pentagon",
  "hexagon",
  "chevron",
  "cloud",
  "heart",
];

/** Polygone (points SVG) des formes anguleuses, null pour les autres. */
export function shapePoints(kind: ShapeKind): string | null {
  switch (kind) {
    case "triangle":
      return "50,2 98,98 2,98";
    case "diamond":
      return "50,2 98,50 50,98 2,50";
    case "pentagon":
      return "50,2 98,38 79,98 21,98 2,38";
    case "hexagon":
      return "25,4 75,4 98,50 75,96 25,96 2,50";
    case "chevron":
      return "2,2 60,2 98,50 60,98 2,98 40,50";
    case "star":
      return "50,2 61,38 98,38 68,60 79,96 50,74 21,96 32,60 2,38 39,38";
    default:
      return null;
  }
}

export const HEART_PATH = "M50,88 C10,58 4,30 26,20 C38,14 48,22 50,32 C52,22 62,14 74,20 C96,30 90,58 50,88 Z";
export const CLOUD_PATH = "M28,78 C10,78 8,58 22,54 C20,38 44,32 50,44 C56,30 84,34 80,54 C96,56 94,78 76,78 Z";

export type ShapePrimitive =
  | { tag: "line"; x1: number; y1: number; x2: number; y2: number }
  | { tag: "ellipse"; cx: number; cy: number; rx: number; ry: number }
  | { tag: "rect"; x: number; y: number; width: number; height: number; rx: number }
  | { tag: "polygon"; points: string }
  | { tag: "path"; d: string };

/** Primitive SVG à tracer pour une forme (rayon d'arrondi en % de la boîte, 0…50). */
export function shapePrimitive(kind: ShapeKind, radius = 12): ShapePrimitive {
  if (kind === "line" || kind === "arrow") return { tag: "line", x1: 2, y1: 50, x2: 98, y2: 50 };
  if (kind === "ellipse") return { tag: "ellipse", cx: 50, cy: 50, rx: 48, ry: 48 };
  if (kind === "rect" || kind === "roundRect") {
    const r = kind === "roundRect" ? Math.max(0, Math.min(50, radius)) : 0;
    return { tag: "rect", x: 1, y: 1, width: 98, height: 98, rx: r };
  }
  if (kind === "heart") return { tag: "path", d: HEART_PATH };
  if (kind === "cloud") return { tag: "path", d: CLOUD_PATH };
  const pts = shapePoints(kind);
  if (pts) return { tag: "polygon", points: pts };
  return { tag: "rect", x: 1, y: 1, width: 98, height: 98, rx: 0 };
}

/** Une forme est-elle un simple trait (pas de remplissage) ? */
export const isLineShape = (kind: ShapeKind) => kind === "line" || kind === "arrow";
