/**
 * Dialogue d'export : PNG / JPEG / WebP (échelle 1×–3×, page, fond transparent ou couleur), SVG (avertissement de
 * polices non embarquées) et PDF (pages, 72/150/300 dpi, fonds perdus, repères de coupe). Tout se fait localement.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { downloadBlob } from "../../export/exporters";
import { useI18n } from "../../i18n";
import { makeExportEnv } from "../io/env";
import { exportRaster, exportSvg, planRaster, RASTER_MIME, type RasterFormat } from "../io/export";
import { exportPdf, pdfRasterSize } from "../io/pdf";
import { MAX_EXPORT_MP, MAX_EXPORT_SIDE, megapixels } from "../model/units";
import type { VisualDoc } from "../model/doc";

type Format = RasterFormat | "svg" | "pdf";
const EXT: Record<Format, string> = { png: "png", jpeg: "jpg", webp: "webp", svg: "svg", pdf: "pdf" };
const MIME: Record<Format, string> = { ...RASTER_MIME, svg: "image/svg+xml", pdf: "application/pdf" };

const slug = (s: string) =>
  s
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "visuel";

export default function ExportDialog({
  doc,
  title,
  pageIndex,
  readAsset,
  onClose,
  onNotify,
}: {
  doc: VisualDoc;
  title: string;
  pageIndex: number;
  readAsset: (hash: string) => Promise<Uint8Array | undefined>;
  onClose: () => void;
  onNotify: (message: string) => void;
}) {
  const { t } = useI18n();
  const [format, setFormat] = useState<Format>("png");
  const [scope, setScope] = useState<"current" | "all" | "select">("current");
  const [picked, setPicked] = useState<number[]>([pageIndex]);
  const [scale, setScale] = useState<1 | 2 | 3>(1);
  const [transparent, setTransparent] = useState(false);
  const [bg, setBg] = useState(doc.artboard.background);
  const [quality, setQuality] = useState(0.92);
  const [dpi, setDpi] = useState<72 | 150 | 300>(150);
  const [bleed, setBleed] = useState(false);
  const [marks, setMarks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [warnings, setWarnings] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => root.current?.querySelector<HTMLElement>("select")?.focus(), []);

  const raster = format === "png" || format === "jpeg" || format === "webp";
  const pages =
    scope === "all"
      ? doc.pages.map((_, i) => i)
      : scope === "current"
        ? [pageIndex]
        : picked.slice().sort((a, b) => a - b);
  const hasBleed = (doc.artboard.bleed ?? 0) > 0;

  const size = useMemo(() => {
    if (raster) return planRaster(doc, scale, bleed && hasBleed);
    if (format === "pdf") return pdfRasterSize(doc, dpi, bleed && hasBleed);
    return null;
  }, [doc, raster, format, scale, dpi, bleed, hasBleed]);
  const tooBig = !!size && (Math.max(size.w, size.h) > MAX_EXPORT_SIDE || megapixels(size) > MAX_EXPORT_MP);

  const go = async () => {
    setBusy(true);
    setError(undefined);
    setWarnings([]);
    try {
      const env = makeExportEnv(doc, readAsset);
      const base = slug(title);
      if (format === "pdf") {
        const r = await exportPdf(doc, pages, { dpi, bleed, cropMarks: marks, title }, env);
        downloadBlob(`${base}.pdf`, MIME.pdf, r.bytes);
        setWarnings(r.warnings);
        onNotify(t("visual.export.done", { name: `${base}.pdf` }));
      } else {
        const all: string[] = [];
        for (const i of pages) {
          const name = pages.length > 1 ? `${base}-${i + 1}.${EXT[format]}` : `${base}.${EXT[format]}`;
          if (format === "svg") {
            const r = await exportSvg(doc, i, { withBleed: bleed, transparent, background: bg }, env);
            downloadBlob(name, MIME.svg, new Uint8Array(await r.blob.arrayBuffer()));
            all.push(...r.warnings);
          } else {
            const blob = await exportRaster(
              doc,
              i,
              {
                format,
                scale,
                transparent: format === "jpeg" ? false : transparent,
                background: bg,
                quality,
                withBleed: bleed,
              },
              env,
            );
            downloadBlob(name, MIME[format], new Uint8Array(await blob.arrayBuffer()));
          }
          if (pages.length > 1) await new Promise((r) => setTimeout(r, 150)); // laisse le navigateur enchaîner les téléchargements
        }
        setWarnings([...new Set(all)]);
        onNotify(
          t("visual.export.done", { name: pages.length > 1 ? `${base}-*.${EXT[format]}` : `${base}.${EXT[format]}` }),
        );
      }
      if (!warnings.length) onClose();
    } catch (e) {
      setError(t("visual.export.error", { error: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vs-modal-back" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div
        ref={root}
        className="vs-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("visual.export.title")}
        aria-busy={busy}
        onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}
      >
        <h2>{t("visual.export.title")}</h2>
        <div className="vs-form">
          <label>
            {t("visual.export.format")}
            <select value={format} onChange={(e) => setFormat(e.target.value as Format)}>
              <option value="png">PNG</option>
              <option value="jpeg">JPEG</option>
              <option value="webp">WebP</option>
              <option value="svg">SVG</option>
              <option value="pdf">PDF</option>
            </select>
          </label>
          <label>
            {t("visual.export.page")}
            <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
              <option value="current">{t("visual.export.pages_current")}</option>
              {doc.pages.length > 1 && <option value="all">{t("visual.export.pages_all")}</option>}
              {doc.pages.length > 1 && <option value="select">{t("visual.export.pages_select")}</option>}
            </select>
          </label>
          {scope === "select" && (
            <fieldset className="vs-checks">
              <legend>{t("visual.export.pages_select")}</legend>
              {doc.pages.map((p, i) => (
                <label key={p.id}>
                  <input
                    type="checkbox"
                    checked={picked.includes(i)}
                    onChange={(e) => setPicked((s) => (e.target.checked ? [...s, i] : s.filter((x) => x !== i)))}
                  />{" "}
                  {i + 1}. {p.name}
                </label>
              ))}
            </fieldset>
          )}
          {raster && (
            <label>
              {t("visual.export.scale")}
              <select value={scale} onChange={(e) => setScale(Number(e.target.value) as 1 | 2 | 3)}>
                <option value={1}>1×</option>
                <option value={2}>2×</option>
                <option value={3}>3×</option>
              </select>
            </label>
          )}
          {(format === "png" || format === "webp" || format === "svg") && (
            <label className="vs-check">
              <input type="checkbox" checked={transparent} onChange={(e) => setTransparent(e.target.checked)} />{" "}
              {t("visual.export.transparent")}
            </label>
          )}
          {(format === "jpeg" || ((format === "png" || format === "webp" || format === "svg") && !transparent)) && (
            <label>
              {t("visual.export.background")}
              <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
            </label>
          )}
          {format === "jpeg" && <p className="vs-hint">{t("visual.export.jpeg_no_alpha")}</p>}
          {(format === "jpeg" || format === "webp") && (
            <label>
              {t("visual.export.quality")} ({Math.round(quality * 100)} %)
              <input
                type="range"
                min={0.4}
                max={1}
                step={0.02}
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
              />
            </label>
          )}
          {format === "pdf" && (
            <label>
              {t("visual.export.dpi")}
              <select value={dpi} onChange={(e) => setDpi(Number(e.target.value) as 72 | 150 | 300)}>
                <option value={72}>72 dpi</option>
                <option value={150}>150 dpi</option>
                <option value={300}>300 dpi</option>
              </select>
            </label>
          )}
          {(format === "pdf" || raster || format === "svg") && hasBleed && (
            <label className="vs-check">
              <input type="checkbox" checked={bleed} onChange={(e) => setBleed(e.target.checked)} />{" "}
              {t("visual.export.bleed")}
            </label>
          )}
          {format === "pdf" && hasBleed && (
            <label className="vs-check">
              <input type="checkbox" checked={marks} disabled={!bleed} onChange={(e) => setMarks(e.target.checked)} />{" "}
              {t("visual.export.crop_marks")}
            </label>
          )}
          {size && (
            <p className="vs-hint">{t("visual.export.size", { w: Math.round(size.w), h: Math.round(size.h) })}</p>
          )}
          {format === "pdf" && <p className="vs-hint">{t("visual.export.pdf_raster", { dpi })}</p>}
          {tooBig && (
            <p className="vs-error" role="alert">
              {t("visual.export.size_too_big", { limit: `${MAX_EXPORT_SIDE} px / ${MAX_EXPORT_MP} Mpx` })}
            </p>
          )}
          {error && (
            <p className="vs-error" role="alert">
              {error}
            </p>
          )}
          {warnings.length > 0 && (
            <div className="vs-warn" role="status">
              <strong>{t("visual.export.warnings")}</strong>
              <ul>
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <div className="vs-modal__foot">
          <button type="button" className="eb eb--sm eb--ghost" onClick={onClose} disabled={busy}>
            {t("common.close")}
          </button>
          <button
            type="button"
            className="eb eb--sm eb--primary"
            onClick={() => void go()}
            disabled={busy || tooBig || !pages.length}
          >
            {busy ? t("visual.export.busy") : t("visual.export.go")}
          </button>
        </div>
      </div>
    </div>
  );
}
