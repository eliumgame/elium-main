/**
 * Rendu d'un nœud du visuel. Chaque nœud est un bloc positionné en absolu (transformations CSS : rotation,
 * retournement) ; le contenu est un <svg> pour les formes et du HTML pour le texte, afin que le texte reste
 * sélectionnable, accessible et imprimable. `memo` : un nœud dont l'objet n'a pas changé n'est jamais re-rendu
 * (les opérations du modèle conservent l'identité des nœuds intacts).
 */
import { memo, useEffect, useState } from "react";
import SheetChart from "../../sheet/SheetChart";
import { chartSeriesOf } from "../../slides/model";
import { sanitizeRichHtml } from "../../canvas-kit/sanitize";
import { useI18n } from "../../i18n";
import type { AssetRef } from "../model/assets";
import type { ImageNode, TableNode, TextNode, VisualNode } from "../model/nodes";
import { ShapeView } from "./ShapeView";

export type AssetUrlFn = (hash: string, mime: string) => Promise<string | undefined>;

// Le HTML du modèle est déjà assaini (validateVisualDoc, éditeur) ; on le repasse au filtre une seule fois par valeur.
const safeCache = new Map<string, string>();
export function safeHtml(html: string): string {
  let s = safeCache.get(html);
  if (s === undefined) {
    s = sanitizeRichHtml(html);
    if (safeCache.size > 2000) safeCache.clear();
    safeCache.set(html, s);
  }
  return s;
}

/** `#rrggbb` + opacité → `rgba()`. Les autres notations CSS sont laissées telles quelles. */
export function withAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return color;
  const n = parseInt(m[1]!, 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/** Styles CSS de la boîte d'un nœud (position, rotation, opacité, fusion, effets). */
export function boxStyle(n: VisualNode): React.CSSProperties {
  const transforms: string[] = [];
  if (n.rotation) transforms.push(`rotate(${n.rotation}deg)`);
  if (n.flipX || n.flipY) transforms.push(`scale(${n.flipX ? -1 : 1}, ${n.flipY ? -1 : 1})`);
  const filters: string[] = [];
  const fx = n.effects;
  if (fx?.blur) filters.push(`blur(${fx.blur}px)`);
  if (fx?.shadow) {
    const s = fx.shadow;
    filters.push(`drop-shadow(${s.x}px ${s.y}px ${s.blur}px ${withAlpha(s.color, s.opacity)})`);
  }
  return {
    left: n.x,
    top: n.y,
    width: n.w,
    height: n.h,
    opacity: n.opacity === 1 ? undefined : n.opacity,
    mixBlendMode: n.blendMode === "normal" ? undefined : n.blendMode,
    transform: transforms.length ? transforms.join(" ") : undefined,
    filter: filters.length ? filters.join(" ") : undefined,
    outline: fx?.outline ? `${fx.outline.width}px solid ${fx.outline.color}` : undefined,
    display: n.visible ? undefined : "none",
  };
}

export function textStyle(n: TextNode): React.CSSProperties {
  const s = n.style;
  const deco = [s.underline && "underline", s.strike && "line-through"].filter(Boolean).join(" ");
  return {
    fontFamily: s.fontFamily,
    fontSize: s.fontSize,
    color: s.color,
    fontWeight: s.bold ? 700 : undefined,
    fontStyle: s.italic ? "italic" : undefined,
    textDecoration: deco || undefined,
    textAlign: s.align,
    lineHeight: s.lineHeight,
    letterSpacing: s.letterSpacing || undefined,
    justifyContent: s.valign === "middle" ? "center" : s.valign === "bottom" ? "flex-end" : "flex-start",
    textShadow: s.shadow
      ? `${s.shadow.x}px ${s.shadow.y}px ${s.shadow.blur}px ${withAlpha(s.shadow.color, s.shadow.opacity)}`
      : undefined,
    WebkitTextStroke: s.stroke ? `${s.stroke.width}px ${s.stroke.color}` : undefined,
    background: n.fill?.type === "solid" ? n.fill.color : undefined,
  };
}

function ImageContent({ node, asset, assetUrl }: { node: ImageNode; asset?: AssetRef; assetUrl: AssetUrlFn }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | undefined>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setUrl(undefined);
    setFailed(false);
    if (!node.assetId) return;
    assetUrl(node.assetId, asset?.mime ?? "image/png")
      .then((u) => {
        if (!live) return;
        if (u) setUrl(u);
        else setFailed(true);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [node.assetId, asset?.mime, assetUrl]);

  const radius =
    node.mask?.shape === "ellipse"
      ? "50%"
      : node.mask?.shape === "roundRect"
        ? `${node.mask.radius ?? 12}%`
        : undefined;
  const clip: React.CSSProperties = { borderRadius: radius, overflow: "hidden" };

  if (!node.assetId)
    return (
      <div className="vs-imgph" style={clip}>
        <span>{t("visual.image.drop")}</span>
      </div>
    );
  if (failed)
    return (
      <div className="vs-imgph vs-imgph--missing" style={clip}>
        <span>{t("visual.image.missing")}</span>
      </div>
    );
  const alt = node.decorative ? "" : (node.alt ?? "");
  const crop = node.crop;
  return (
    <div className="vs-img" style={clip}>
      {url &&
        (crop && crop.w > 0 && crop.h > 0 ? (
          <img
            src={url}
            alt={alt}
            draggable={false}
            style={{
              position: "absolute",
              width: `${100 / crop.w}%`,
              height: `${100 / crop.h}%`,
              left: `${(-crop.x / crop.w) * 100}%`,
              top: `${(-crop.y / crop.h) * 100}%`,
              maxWidth: "none",
            }}
          />
        ) : (
          <img src={url} alt={alt} draggable={false} style={{ objectFit: node.fit === "fill" ? "fill" : node.fit }} />
        ))}
    </div>
  );
}

function TableContent({ node }: { node: TableNode }) {
  const tb = node.table;
  const head = tb.headerRow !== false;
  return (
    <table className="vs-table" style={{ fontSize: node.fontSize, color: node.color, fontFamily: node.fontFamily }}>
      <tbody>
        {tb.cells.map((row, r) => (
          <tr key={r} className={head && r === 0 ? "is-head" : r % 2 ? "is-odd" : undefined}>
            {row.map((cell, c) => (
              <td key={c} className={tb.firstCol && c === 0 ? "is-first" : undefined}>
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function NodeViewImpl({
  node,
  asset,
  assetUrl,
  hidden,
}: {
  node: VisualNode;
  asset?: AssetRef;
  assetUrl: AssetUrlFn;
  /** Masqué pendant l'édition en place (l'éditeur de texte prend sa place). */
  hidden?: boolean;
}) {
  if (node.type === "group") return null; // un groupe n'a pas de rendu : ses membres portent `groupId`
  let content: React.ReactNode = null;
  switch (node.type) {
    case "rect":
    case "ellipse":
    case "path":
      content = <ShapeView node={node} />;
      break;
    case "text":
      content = (
        <div className="vs-text" style={textStyle(node)} dangerouslySetInnerHTML={{ __html: safeHtml(node.html) }} />
      );
      break;
    case "image":
      content = <ImageContent node={node} asset={asset} assetUrl={assetUrl} />;
      break;
    case "table":
      content = <TableContent node={node} />;
      break;
    case "chart":
      content = (
        <div className="vs-chart">
          <SheetChart
            type={node.chart.kind}
            labels={node.chart.labels}
            series={node.chart.kind === "pie" ? chartSeriesOf(node.chart).slice(0, 1) : chartSeriesOf(node.chart)}
            opts={node.chart.kind === "bar" && node.chart.stacked ? { grouping: "stacked" } : undefined}
          />
        </div>
      );
      break;
  }
  const style = boxStyle(node);
  if (hidden) style.visibility = "hidden";
  return (
    <div className={`vs-node vs-node--${node.type}`} data-node-id={node.id} style={style}>
      {content}
    </div>
  );
}

export const NodeView = memo(NodeViewImpl);
