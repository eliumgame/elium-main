/**
 * Images du visuel (assets dédupliqués par hash), import, insertion, logos et couleurs de la marque.
 * Les images ne sont chargées que lorsque la vignette est visible (chargement paresseux).
 */
import { Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { AssetUrlFn } from "../design/NodeView";
import type { AssetRef } from "../model/assets";
import type { VisualDoc } from "../model/doc";

function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} Ko`;
  return `${(n / 1048576).toFixed(1)} Mio`;
}

function AssetThumb({ asset, assetUrl }: { asset: AssetRef; assetUrl: AssetUrlFn }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string>();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return setVisible(true);
    const io = new IntersectionObserver(
      (es) => es.some((e) => e.isIntersecting) && (setVisible(true), io.disconnect()),
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    assetUrl(asset.id, asset.mime).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [visible, asset.id, asset.mime, assetUrl]);
  return (
    <span ref={ref} className="vs-asset__img">
      {url && <img src={url} alt="" draggable={false} />}
    </span>
  );
}

export default function AssetsPanel({
  doc,
  assetUrl,
  onImport,
  onInsert,
  onToggleLogo,
  brandColors,
  onAddColor,
  onRemoveColor,
  onApplyColor,
}: {
  doc: VisualDoc;
  assetUrl: AssetUrlFn;
  onImport: () => void;
  onInsert: (asset: AssetRef) => void;
  onToggleLogo: (id: string) => void;
  brandColors: string[];
  onAddColor: (c: string) => void;
  onRemoveColor: (c: string) => void;
  onApplyColor: (c: string) => void;
}) {
  const { t } = useI18n();
  const total = doc.assets.reduce((s, a) => s + a.size, 0);
  const logos = new Set(doc.brand?.logos ?? []);
  const [color, setColor] = useState("#2563eb");
  return (
    <div className="vs-assets">
      <button type="button" className="eb eb--sm eb--primary" onClick={onImport}>
        <Plus size={14} /> {t("visual.assets.import")}
      </button>
      {doc.assets.length === 0 ? (
        <p className="vs-hint">{t("visual.assets.empty")}</p>
      ) : (
        <>
          <p className="vs-hint">{t("visual.assets.usage", { count: doc.assets.length, size: formatBytes(total) })}</p>
          <ul className="vs-asset-grid">
            {doc.assets.map((a) => (
              <li key={a.id} className="vs-asset">
                <button
                  type="button"
                  className="vs-asset__btn"
                  onClick={() => onInsert(a)}
                  aria-label={t("visual.assets.use", { name: a.name })}
                  title={a.name}
                >
                  <AssetThumb asset={a} assetUrl={assetUrl} />
                  <span className="vs-asset__name">{a.name}</span>
                </button>
                <button
                  type="button"
                  className={`vs-chip vs-asset__logo${logos.has(a.id) ? " is-on" : ""}`}
                  aria-pressed={logos.has(a.id)}
                  onClick={() => onToggleLogo(a.id)}
                >
                  {t("visual.assets.add_logo")}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <h3 className="vs-h3">{t("visual.brand.colors")}</h3>
      <div className="vs-brand">
        {brandColors.map((c) => (
          <span key={c} className="vs-brand__c">
            <button
              type="button"
              className="vs-swatch vs-swatch--lg"
              style={{ background: c }}
              aria-label={t("visual.brand.apply_color", { color: c })}
              title={c}
              onClick={() => onApplyColor(c)}
            />
            <button
              type="button"
              className="vs-brand__x"
              aria-label={t("visual.brand.remove_color", { color: c })}
              onClick={() => onRemoveColor(c)}
            >
              <X size={10} />
            </button>
          </span>
        ))}
      </div>
      <div className="vs-inline">
        <input
          type="color"
          aria-label={t("visual.brand.add_color")}
          value={color}
          onChange={(e) => setColor(e.target.value)}
        />
        <button type="button" className="eb eb--sm eb--outline" onClick={() => onAddColor(color)}>
          {t("visual.brand.add_color")}
        </button>
      </div>
    </div>
  );
}
