/**
 * Panneau des pages : vignettes (rendu réduit de la scène), ajout, duplication, suppression, réorganisation
 * (glisser-déposer ou Alt+↑/↓), navigation au clavier. Toutes les pages d'un visuel partagent le même format.
 */
import { ArrowDown, ArrowUp, Copy, Plus, Trash2 } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import { NodeView, type AssetUrlFn } from "../design/NodeView";
import { artboardPx } from "../model/units";
import type { VisualDoc, VisualPage } from "../model/doc";
import { IconButton } from "./fields";

const THUMB_W = 132;
const MAX_THUMB_NODES = 120;

export const PageThumb = memo(function PageThumb({
  doc,
  page,
  assetUrl,
  width = THUMB_W,
}: {
  doc: VisualDoc;
  page: VisualPage;
  assetUrl: AssetUrlFn;
  width?: number;
}) {
  const size = artboardPx(doc.artboard);
  const k = width / size.w;
  const assets = useMemo(() => new Map(doc.assets.map((a) => [a.id, a])), [doc.assets]);
  return (
    <div className="vs-thumb" style={{ width, height: size.h * k }} aria-hidden="true">
      <div
        className="vs-thumb__page"
        style={{
          width: size.w,
          height: size.h,
          transform: `scale(${k})`,
          background: page.background ?? doc.artboard.background,
        }}
      >
        {page.layers.slice(0, MAX_THUMB_NODES).map((n) => (
          <NodeView
            key={n.id}
            node={n}
            asset={n.type === "image" ? assets.get(n.assetId) : undefined}
            assetUrl={assetUrl}
          />
        ))}
      </div>
    </div>
  );
});

export default function PagesPanel({
  doc,
  active,
  onActive,
  onAdd,
  onDuplicate,
  onRemove,
  onMove,
  assetUrl,
}: {
  doc: VisualDoc;
  active: number;
  onActive: (i: number) => void;
  onAdd: () => void;
  onDuplicate: (i: number) => void;
  onRemove: (i: number) => void;
  onMove: (from: number, to: number) => void;
  assetUrl: AssetUrlFn;
}) {
  const { t } = useI18n();
  const [drag, setDrag] = useState<number | null>(null);
  const last = doc.pages.length - 1;
  return (
    <div className="vs-pages">
      <div className="vs-tools" role="toolbar" aria-label={t("visual.panel.pages")}>
        <IconButton label={t("visual.pages.add")} onClick={onAdd}>
          <Plus size={15} />
        </IconButton>
        <IconButton label={t("visual.pages.duplicate")} onClick={() => onDuplicate(active)}>
          <Copy size={15} />
        </IconButton>
        <IconButton
          label={t("visual.pages.move_up")}
          disabled={active === 0}
          onClick={() => onMove(active, active - 1)}
        >
          <ArrowUp size={15} />
        </IconButton>
        <IconButton
          label={t("visual.pages.move_down")}
          disabled={active === last}
          onClick={() => onMove(active, active + 1)}
        >
          <ArrowDown size={15} />
        </IconButton>
        <IconButton label={t("visual.pages.delete")} disabled={last === 0} onClick={() => onRemove(active)}>
          <Trash2 size={15} />
        </IconButton>
      </div>
      <ol className="vs-pagelist" aria-label={t("visual.panel.pages")}>
        {doc.pages.map((p, i) => (
          <li key={p.id}>
            <button
              type="button"
              className={`vs-page-btn${i === active ? " is-active" : ""}`}
              aria-current={i === active ? "page" : undefined}
              aria-label={`${t("visual.pages.page_n", { n: i + 1, total: doc.pages.length })} — ${p.name}`}
              draggable
              onDragStart={() => setDrag(i)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (drag !== null && drag !== i) onMove(drag, i);
                setDrag(null);
              }}
              onClick={() => onActive(i)}
              onKeyDown={(e) => {
                if (e.altKey && e.key === "ArrowUp" && i > 0) {
                  e.preventDefault();
                  onMove(i, i - 1);
                } else if (e.altKey && e.key === "ArrowDown" && i < last) {
                  e.preventDefault();
                  onMove(i, i + 1);
                } else if (e.key === "ArrowUp" && i > 0) {
                  e.preventDefault();
                  onActive(i - 1);
                } else if (e.key === "ArrowDown" && i < last) {
                  e.preventDefault();
                  onActive(i + 1);
                }
              }}
            >
              <PageThumb doc={doc} page={p} assetUrl={assetUrl} />
              <span className="vs-page-btn__n">
                {i + 1}. {p.name}
              </span>
            </button>
          </li>
        ))}
      </ol>
      <p className="vs-hint">{t("visual.pages.format_note")}</p>
    </div>
  );
}
