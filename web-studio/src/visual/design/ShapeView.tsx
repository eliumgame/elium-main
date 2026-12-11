/**
 * Formes SVG des nœuds rect / ellipse / path : remplissages (uni, dégradés), contours (épaisseur,
 * pointillés, extrémités de flèche) et formes prédéfinies (viewBox 0…100 pour les 13 formes, viewBox propre
 * pour un chemin libre). Le SVG remplit la boîte du nœud ; seul le rendu change, jamais les coordonnées.
 */
import { memo } from "react";
import { shapePrimitive } from "../../canvas-kit/shapes";
import type { EllipseNode, Fill, PathNode, RectNode, Stroke } from "../model/nodes";

type ShapeNode = RectNode | EllipseNode | PathNode;

/** Valeur `fill` SVG + définition éventuelle du dégradé. */
export function fillPaint(fill: Fill | undefined, id: string): { paint: string; def: React.ReactNode } {
  if (!fill || fill.type === "none") return { paint: "none", def: null };
  if (fill.type === "solid") return { paint: fill.color, def: null };
  const stops = fill.stops.map((s, i) => (
    <stop key={i} offset={`${Math.round(s.offset * 100)}%`} stopColor={s.color} />
  ));
  if (fill.type === "linear") {
    const a = ((fill.angle - 90) * Math.PI) / 180; // 0° = vers le haut, comme en CSS
    const x = Math.cos(a) / 2;
    const y = Math.sin(a) / 2;
    return {
      paint: `url(#${id})`,
      def: (
        <linearGradient id={id} x1={0.5 - x} y1={0.5 - y} x2={0.5 + x} y2={0.5 + y}>
          {stops}
        </linearGradient>
      ),
    };
  }
  return {
    paint: `url(#${id})`,
    def: (
      <radialGradient id={id} cx="50%" cy="50%" r="70%">
        {stops}
      </radialGradient>
    ),
  };
}

export const dashArray = (s: Stroke | undefined): string | undefined =>
  !s
    ? undefined
    : s.dash === "dashed"
      ? `${s.width * 3} ${s.width * 2}`
      : s.dash === "dotted"
        ? `0 ${s.width * 2}`
        : undefined;

function ShapeViewImpl({ node }: { node: ShapeNode }) {
  const gid = `g-${node.id}`;
  const { paint, def } = fillPaint(node.fill, gid);
  const stroke = node.stroke;
  const sw = stroke?.width ?? 0;
  const common = {
    fill: paint,
    stroke: stroke && sw > 0 ? stroke.color : "none",
    strokeWidth: sw,
    strokeDasharray: dashArray(stroke),
    strokeLinecap: stroke?.cap ?? (stroke?.dash === "dotted" ? "round" : "butt"),
    strokeLinejoin: "round" as const,
    vectorEffect: "non-scaling-stroke" as const,
  };
  const hasHead = (k?: string) => !!k && k !== "none";
  const markers = stroke
    ? (["start", "end"] as const).map((pos) => {
        const kind = pos === "start" ? stroke.startArrow : stroke.endArrow;
        if (!hasHead(kind)) return null;
        return (
          <marker
            key={pos}
            id={`${gid}-${pos}`}
            viewBox="0 0 10 10"
            refX={kind === "arrow" ? 8 : 5}
            refY="5"
            markerWidth={Math.max(4, sw * 2.2)}
            markerHeight={Math.max(4, sw * 2.2)}
            markerUnits="userSpaceOnUse"
            orient={pos === "start" ? "auto-start-reverse" : "auto"}
          >
            {kind === "arrow" ? (
              <path d="M0,0 L10,5 L0,10 z" fill={stroke.color} />
            ) : (
              <circle cx="5" cy="5" r="4" fill={stroke.color} />
            )}
          </marker>
        );
      })
    : null;
  const markerRef = (pos: "start" | "end") =>
    hasHead(pos === "start" ? stroke?.startArrow : stroke?.endArrow) ? `url(#${gid}-${pos})` : undefined;

  let body: React.ReactNode;
  let viewBox = "0 0 100 100";
  if (node.type === "ellipse") {
    body = <ellipse cx="50" cy="50" rx="50" ry="50" {...common} />;
  } else if (node.type === "rect") {
    // Arrondi en px de la boîte : exprimé en % pour rester correct quand la boîte est redimensionnée.
    const rx = node.w > 0 ? Math.min(50, (node.radius / node.w) * 100) : 0;
    const ry = node.h > 0 ? Math.min(50, (node.radius / node.h) * 100) : 0;
    body = <rect x="0" y="0" width="100" height="100" rx={rx} ry={ry} {...common} />;
  } else if (node.d && node.viewBox) {
    viewBox = `0 0 ${node.viewBox.w} ${node.viewBox.h}`;
    body = <path d={node.d} {...common} />;
  } else {
    const p = shapePrimitive(node.shape ?? "rect", node.radius ?? 12);
    if (p.tag === "line")
      body = (
        <line
          x1={p.x1}
          y1={p.y1}
          x2={p.x2}
          y2={p.y2}
          {...common}
          fill="none"
          markerStart={markerRef("start")}
          markerEnd={markerRef("end")}
        />
      );
    else if (p.tag === "ellipse") body = <ellipse cx={p.cx} cy={p.cy} rx={p.rx} ry={p.ry} {...common} />;
    else if (p.tag === "rect") body = <rect x={p.x} y={p.y} width={p.width} height={p.height} rx={p.rx} {...common} />;
    else if (p.tag === "polygon") body = <polygon points={p.points} {...common} />;
    else body = <path d={p.d} {...common} />;
  }
  return (
    <svg className="vs-shape" viewBox={viewBox} preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <defs>
        {def}
        {markers}
      </defs>
      {body}
    </svg>
  );
}

export const ShapeView = memo(ShapeViewImpl);
