/**
 * Export Retouche : PNG, JPEG, WebP, TIFF ou PDF. Qualité, largeur de sortie (proportions conservées, taille et poids
 * estimés, plafond vérifié avant d'allouer), résolution, transparence ou fond, zone (document, sélection, calque actif)
 * et métadonnées : par défaut TOUT est retiré, et ce qui l'est est listé en clair. Tout se fait localement.
 */
import { useMemo, useState } from "react";
import { useI18n } from "../../../i18n";
import {
  DEFAULT_EXPORT,
  EXPORT_EXT,
  EXPORT_MIME,
  exportRaster,
  type ExportArea,
  type ExportFormat,
  type ExportResult,
} from "../io/export";
import { describeMetadata, type MetadataSummary } from "../io/metadata";
import { RasterLimitError, assertRasterSize, megapixelsOf } from "../model/doc";
import { selectionBounds } from "../model/selection";
import { useRasterHost } from "./host";
import { useModal } from "./NewRetouchDialog";
import "./raster-io.css";

const FORMATS: { id: ExportFormat; label: string }[] = [
  { id: "png", label: "PNG" },
  { id: "jpeg", label: "JPEG" },
  { id: "webp", label: "WebP" },
  { id: "tiff", label: "TIFF" },
  { id: "pdf", label: "PDF" },
];
const MB = 1024 * 1024;

/** Nom de fichier sûr : lettres, chiffres, tirets. */
const slug = (s: string) =>
  s
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "image";

/** Poids de sortie approximatif (octets) : sert uniquement à prévenir l'utilisateur. */
export function estimateExportBytes(
  format: ExportFormat,
  w: number,
  h: number,
  quality: number,
  transparent: boolean,
): number {
  const px = w * h;
  const q = Math.min(1, Math.max(0.01, quality));
  const jpeg = px * (0.05 + 0.35 * q * q);
  switch (format) {
    case "jpeg":
      return jpeg;
    case "webp":
      return jpeg * 0.7;
    case "pdf":
      return px * (0.05 + 0.35 * 0.85 * 0.85) + 2048;
    case "tiff":
      return px * 4;
    case "png":
      return px * (transparent ? 2.4 : 1.8);
  }
}

function saveBytes(name: string, mime: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function RasterExportDialog({
  title,
  sourceMeta,
  exif,
  onClose,
}: {
  title: string;
  sourceMeta?: MetadataSummary;
  exif?: Uint8Array;
  onClose: () => void;
}) {
  const { t, fmt } = useI18n();
  const host = useRasterHost();
  const { session } = host;

  const initialDpi = session.doc.dpi;
  const [format, setFormat] = useState<ExportFormat>("png");
  const [quality, setQuality] = useState(Math.round(DEFAULT_EXPORT.quality * 100));
  const [area, setArea] = useState<ExportArea>("document");
  const [widthOverride, setWidthOverride] = useState<number | null>(null);
  const [dpiChoice, setDpiChoice] = useState<string>(
    [72, 150, 300].includes(initialDpi) ? String(initialDpi) : "custom",
  );
  const [customDpi, setCustomDpi] = useState(initialDpi);
  const [transparent, setTransparent] = useState(true);
  const [background, setBackground] = useState("#ffffff");
  const [strip, setStrip] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<{ name: string; r: ExportResult }>();
  const { ref, onKeyDown } = useModal(onClose, busy);

  // Zone source (calculée une fois par zone : la mesure de la sélection parcourt tout le masque).
  const activeLayer = session.layer(session.doc.activeLayerId);
  const layerOk = !!activeLayer && activeLayer.kind === "raster";
  const selBounds = useMemo(
    () => (session.selection ? selectionBounds(session.selection) : null),
    [session, session.selection],
  );
  const hasSelection = !!selBounds;
  const source =
    area === "selection" && selBounds
      ? { w: selBounds.w, h: selBounds.h }
      : { w: session.doc.width, h: session.doc.height };

  const outW = widthOverride ?? source.w;
  let sizeError: string | undefined;
  let outH = source.h;
  if (!Number.isFinite(outW) || outW < 1) sizeError = t("raster.io.export.size_invalid");
  else {
    outH = Math.max(1, Math.round((source.h * outW) / source.w));
    try {
      assertRasterSize(Math.round(outW), outH);
    } catch (e) {
      sizeError = e instanceof Error ? e.message : String(e);
    }
  }
  const finalW = Math.max(1, Math.round(outW));

  const opaqueOnly = format === "jpeg" || format === "pdf";
  const effectiveTransparent = !opaqueOnly && transparent;
  const dpi = dpiChoice === "custom" ? customDpi : Number(dpiChoice);
  const dpiOk = Number.isFinite(dpi) && dpi >= 1 && dpi <= 2400;

  const meta = sourceMeta ? describeMetadata(sourceMeta) : [];
  const canKeep = format === "jpeg" && !!exif && meta.length > 0;
  const effectiveStrip = canKeep ? strip : true;
  const weight = !sizeError ? estimateExportBytes(format, finalW, outH, quality / 100, effectiveTransparent) : 0;

  const go = async () => {
    if (sizeError || !dpiOk) return;
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    const opts = {
      format,
      quality: quality / 100,
      width: finalW === source.w ? undefined : finalW,
      dpi: Math.round(dpi),
      transparent: effectiveTransparent,
      background,
      area,
      ...(area === "layer" ? { layerId: session.doc.activeLayerId } : {}),
      stripMetadata: effectiveStrip,
      ...(sourceMeta ? { sourceMeta } : {}),
      ...(exif ? { exif } : {}),
      title,
    };
    const base = slug(title);
    const res = await host.runJob(t("raster.io.export.job"), async (job) => {
      job.progress(0.05);
      try {
        const r = await exportRaster(session, opts);
        job.progress(1);
        return job.signal.aborted ? undefined : r;
      } catch (e) {
        setError(
          e instanceof RasterLimitError
            ? e.message
            : t("raster.io.export.error", { error: e instanceof Error ? e.message : String(e) }),
        );
        return undefined;
      }
    });
    setBusy(false);
    if (!res) return;
    const name = `${base}.${EXPORT_EXT[format]}`;
    try {
      saveBytes(name, EXPORT_MIME[format], res.bytes);
    } catch (e) {
      setError(t("raster.io.export.error", { error: e instanceof Error ? e.message : String(e) }));
      return;
    }
    setResult({ name, r: res });
    host.notify(t("raster.io.export.done", { name, w: res.width, h: res.height, size: fmt.bytes(res.bytes.length) }));
  };

  const titleId = "ri-export-title";
  return (
    <div className="ri-back" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div
        ref={ref}
        className="ri-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId}>{t("raster.io.export.title")}</h2>
        <div className="ri-form">
          <label>
            {t("raster.io.export.format")}
            <select value={format} onChange={(e) => setFormat(e.target.value as ExportFormat)} data-autofocus>
              {FORMATS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>

          {(format === "jpeg" || format === "webp") && (
            <label>
              {t("raster.io.export.quality", { q: quality })}
              <input
                type="range"
                min={1}
                max={100}
                step={1}
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
              />
            </label>
          )}

          <label>
            {t("raster.io.export.area")}
            <select
              value={area}
              onChange={(e) => {
                setArea(e.target.value as ExportArea);
                setWidthOverride(null);
              }}
            >
              <option value="document">{t("raster.io.export.area_document")}</option>
              <option value="selection" disabled={!hasSelection}>
                {hasSelection ? t("raster.io.export.area_selection") : t("raster.io.export.area_selection_none")}
              </option>
              <option value="layer" disabled={!layerOk}>
                {layerOk
                  ? t("raster.io.export.area_layer", { name: activeLayer!.name })
                  : t("raster.io.export.area_layer_none")}
              </option>
            </select>
          </label>

          <label>
            {t("raster.io.export.width")}
            <input
              type="number"
              min={1}
              value={outW}
              aria-invalid={!!sizeError}
              aria-describedby="ri-export-size"
              onChange={(e) => setWidthOverride(e.target.value === "" ? 0 : Number(e.target.value))}
            />
          </label>
          <p className="ri-hint">{t("raster.io.export.width_hint")}</p>
          {!sizeError && (
            <p className="ri-info" id="ri-export-size">
              {t("raster.io.export.size", {
                w: finalW,
                h: outH,
                mpx: fmt.number(megapixelsOf(finalW, outH), { maximumFractionDigits: 1 }),
              })}
              {" · "}
              {t("raster.io.export.weight", {
                mb: fmt.number(Math.max(0.1, weight / MB), { maximumFractionDigits: 1 }),
              })}
            </p>
          )}
          {sizeError && (
            <p className="ri-error" id="ri-export-size" role="alert">
              {sizeError}
            </p>
          )}

          <div className="ri-grid2">
            <label>
              {t("raster.io.export.dpi")}
              <select value={dpiChoice} onChange={(e) => setDpiChoice(e.target.value)}>
                <option value="72">{t("raster.io.export.dpi_option", { dpi: 72 })}</option>
                <option value="150">{t("raster.io.export.dpi_option", { dpi: 150 })}</option>
                <option value="300">{t("raster.io.export.dpi_option", { dpi: 300 })}</option>
                <option value="custom">{t("raster.io.export.dpi_custom")}</option>
              </select>
            </label>
            {dpiChoice === "custom" && (
              <label>
                {t("raster.io.export.dpi_custom_label")}
                <input
                  type="number"
                  min={1}
                  max={2400}
                  value={customDpi}
                  aria-invalid={!dpiOk}
                  onChange={(e) => setCustomDpi(Number(e.target.value))}
                />
              </label>
            )}
          </div>

          {!opaqueOnly && (
            <label className="ri-check">
              <input type="checkbox" checked={transparent} onChange={(e) => setTransparent(e.target.checked)} />{" "}
              {t("raster.io.export.transparent")}
            </label>
          )}
          {!effectiveTransparent && (
            <label>
              {t("raster.io.export.background")}
              <input type="color" value={background} onChange={(e) => setBackground(e.target.value)} />
            </label>
          )}
          {opaqueOnly && (
            <p className="ri-hint">
              {t("raster.io.export.opaque_note", { format: format === "jpeg" ? "JPEG" : "PDF" })}
            </p>
          )}

          <fieldset>
            <legend>{t("raster.io.export.meta_title")}</legend>
            {meta.length === 0 ? (
              <p className="ri-info">{t("raster.io.export.meta_none")}</p>
            ) : (
              <>
                <label className="ri-check">
                  <input
                    type="checkbox"
                    checked={effectiveStrip}
                    disabled={!canKeep}
                    onChange={(e) => setStrip(e.target.checked)}
                  />{" "}
                  {t("raster.io.export.meta_strip")}
                </label>
                {effectiveStrip && (
                  <>
                    <p className="ri-info">{t("raster.io.export.meta_removed")}</p>
                    <ul>
                      {meta.map((m) => (
                        <li key={m}>{m}</li>
                      ))}
                    </ul>
                  </>
                )}
                {!canKeep && <p className="ri-hint">{t("raster.io.export.meta_always")}</p>}
                {canKeep && !effectiveStrip && (
                  <p className="ri-warn" role="alert">
                    {sourceMeta?.hasGps ? t("raster.io.export.meta_keep_gps") : t("raster.io.export.meta_keep")}
                  </p>
                )}
              </>
            )}
          </fieldset>

          {error && (
            <p className="ri-error" role="alert">
              {error}
            </p>
          )}
          {result && (
            <div className="ri-ok" role="status">
              <p>
                <strong>{t("raster.io.export.result_title")}</strong> —{" "}
                {t("raster.io.export.done", {
                  name: result.name,
                  w: result.r.width,
                  h: result.r.height,
                  size: fmt.bytes(result.r.bytes.length),
                })}
              </p>
              {result.r.removed.length > 0 && (
                <>
                  <p>{t("raster.io.export.result_removed")}</p>
                  <ul>
                    {result.r.removed.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                </>
              )}
              {result.r.kept.length > 0 && (
                <>
                  <p>{t("raster.io.export.result_kept")}</p>
                  <ul>
                    {result.r.kept.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                </>
              )}
              {result.r.removed.length === 0 && result.r.kept.length === 0 && (
                <p>{t("raster.io.export.result_none")}</p>
              )}
            </div>
          )}
        </div>
        <div className="ri-foot">
          <button type="button" className="eb eb--sm eb--ghost" onClick={onClose} disabled={busy}>
            {t("common.close")}
          </button>
          <button
            type="button"
            className="eb eb--sm eb--primary"
            onClick={() => void go()}
            disabled={busy || !!sizeError || !dpiOk}
          >
            {busy ? t("raster.io.export.busy") : t("raster.io.export.go")}
          </button>
        </div>
      </div>
    </div>
  );
}
