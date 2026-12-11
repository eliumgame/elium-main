/**
 * Nouveau visuel : formats prédéfinis (A4, A3, A5, carré 1080, story, LinkedIn, badge, carte de visite) ou taille
 * personnalisée en px ou mm, fond, fonds perdus et résolution. Produit des options pour `createVisualDoc`.
 */
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { NewDocOptions } from "../model/doc";
import { ARTBOARD_PRESETS, ARTBOARD_LIMITS, presetById, type Unit } from "../model/units";

export default function NewVisualDialog({
  onCreate,
  onCancel,
}: {
  onCreate: (o: NewDocOptions) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [presetId, setPresetId] = useState("a4-landscape");
  const [w, setW] = useState(1080);
  const [h, setH] = useState(1080);
  const [unit, setUnit] = useState<Unit>("px");
  const [dpi, setDpi] = useState(300);
  const [bleed, setBleed] = useState(0);
  const [bg, setBg] = useState("#ffffff");
  const ref = useRef<HTMLDivElement>(null);
  const custom = presetId === "custom";
  const preset = presetById(presetId);
  useEffect(() => ref.current?.querySelector<HTMLElement>("select")?.focus(), []);
  useEffect(() => {
    if (preset) {
      setDpi(preset.dpi);
      setBleed(preset.bleed ?? 0);
    }
  }, [preset]);

  const submit = () =>
    onCreate(
      custom
        ? { width: w, height: h, unit, dpi, bleed: bleed || undefined, background: bg }
        : { presetId, dpi, bleed: bleed || undefined, background: bg },
    );

  return (
    <div className="vs-modal-back" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        ref={ref}
        className="vs-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("visual.new.title")}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") submit();
        }}
      >
        <h2>{t("visual.new.title")}</h2>
        <div className="vs-form">
          <label>
            {t("visual.new.preset")}
            <select value={presetId} onChange={(e) => setPresetId(e.target.value)}>
              {ARTBOARD_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {t(`visual.preset.${p.id.replace(/-/g, "_")}` as never)} — {p.width} × {p.height} {p.unit}
                </option>
              ))}
              <option value="custom">{t("visual.new.custom")}</option>
            </select>
          </label>
          {custom && (
            <div className="vs-grid3">
              <label>
                {t("visual.new.width")}
                <input
                  type="number"
                  min={ARTBOARD_LIMITS[unit].min}
                  max={ARTBOARD_LIMITS[unit].max}
                  value={w}
                  onChange={(e) => setW(Number(e.target.value))}
                />
              </label>
              <label>
                {t("visual.new.height")}
                <input
                  type="number"
                  min={ARTBOARD_LIMITS[unit].min}
                  max={ARTBOARD_LIMITS[unit].max}
                  value={h}
                  onChange={(e) => setH(Number(e.target.value))}
                />
              </label>
              <label>
                {t("visual.new.unit")}
                <select value={unit} onChange={(e) => setUnit(e.target.value as Unit)}>
                  <option value="px">px</option>
                  <option value="mm">mm</option>
                </select>
              </label>
            </div>
          )}
          <div className="vs-grid3">
            <label>
              {t("visual.new.dpi")}
              <select value={dpi} onChange={(e) => setDpi(Number(e.target.value))}>
                {[72, 96, 150, 300, 600].map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("visual.new.bleed")} ({custom ? unit : (preset?.unit ?? "px")})
              <input
                type="number"
                min={0}
                max={50}
                step={0.5}
                value={bleed}
                onChange={(e) => setBleed(Number(e.target.value))}
              />
            </label>
            <label>
              {t("visual.new.background")}
              <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
            </label>
          </div>
        </div>
        <div className="vs-modal__foot">
          <button type="button" className="eb eb--sm eb--ghost" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="eb eb--sm eb--primary" onClick={submit}>
            {t("visual.new.create")}
          </button>
        </div>
      </div>
    </div>
  );
}
