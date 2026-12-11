/** Barre d'état : dimensions du document, sélection, position du curseur, mémoire des images, couleur d'arrière-plan. */
import { useI18n } from "../../i18n";
import type { VisualDoc } from "../model/doc";

function size(n: number): string {
  return n < 1048576 ? `${Math.max(0, Math.round(n / 1024))} Ko` : `${(n / 1048576).toFixed(1)} Mio`;
}

export default function VisualStatusBar({
  doc,
  selectionCount,
  cursor,
  zoom,
  nodeCount,
}: {
  doc: VisualDoc;
  selectionCount: number;
  cursor: { x: number; y: number } | null;
  zoom: number;
  nodeCount: number;
}) {
  const { t } = useI18n();
  const a = doc.artboard;
  const bytes = doc.assets.reduce((s, x) => s + x.size, 0);
  return (
    <div className="vs-status" role="status">
      <span>
        {t("visual.status.size", {
          w: Math.round(a.width * 100) / 100,
          h: Math.round(a.height * 100) / 100,
          unit: a.unit,
        })}
      </span>
      <span>{Math.round(zoom * 100)} %</span>
      {selectionCount > 0 && <span>{t("visual.status.selection", { n: selectionCount })}</span>}
      {cursor && <span>{t("visual.status.cursor", { x: cursor.x, y: cursor.y })}</span>}
      <span className="vs-status__grow" />
      {nodeCount > 1500 && <span className="vs-status__warn">{t("visual.limit.objects", { n: nodeCount })}</span>}
      <span>{t("visual.status.memory", { size: size(bytes) })}</span>
      <span className="vs-status__color">
        {t("visual.status.color")} <i style={{ background: a.background }} aria-hidden="true" />{" "}
        {a.background.toUpperCase()}
      </span>
    </div>
  );
}
