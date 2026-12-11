/**
 * Dialogue de filtre Retouche (flous, netteté, bruit, pixelisation, vignettage).
 *
 *  - Aperçu avant/après (≤ 400 × 300 px) calculé hors du fil principal sur un recadrage du calque actif centré sur la
 *    zone visible (1:1, donc fidèle pour le flou et la netteté) ; le vignettage, qui dépend des proportions de
 *    l'image, est prévisualisé sur le calque ENTIER réduit. Débounce 200 ms, résultats obsolètes ignorés.
 *  - « Appliquer » exécute le filtre sur le calque actif entier (worker, progression, annulable) et écrit le résultat en
 *    UNE entrée d'historique ; avec une sélection, seul l'intérieur de la sélection est modifié.
 *  - « Annuler » (ou Échap) : rien n'est appliqué.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n, type MessageKey } from "../../../i18n";
import { JobAborted, type Pixmap } from "../engine/pixmap";
import { runPixelOp } from "../engine/workerClient";
import { useRasterHost } from "./host";
import { SliderField, applyOpToLayer, reduceToPixmap, useModalFocus } from "./AdjustPanel";
import "./raster-adjust.css";

export type FilterId =
  "gaussianBlur" | "directionalBlur" | "sharpen" | "unsharpMask" | "noise" | "denoise" | "pixelate" | "vignette";

interface FParam {
  key: string;
  label: MessageKey;
  min: number;
  max: number;
  step: number;
  digits: number;
  def: number;
  unit?: string;
}

interface FSpec {
  title: MessageKey;
  op: FilterId;
  params: FParam[];
  /** Prévisualise le calque entier réduit (filtre dépendant des proportions de l'image). */
  fit?: boolean;
}

const FILTERS: Record<FilterId, FSpec> = {
  gaussianBlur: {
    title: "raster.adjust.filter.gaussian_blur",
    op: "gaussianBlur",
    params: [
      { key: "radius", label: "raster.adjust.p_radius", min: 0.1, max: 100, step: 0.1, digits: 1, def: 3, unit: " px" },
    ],
  },
  directionalBlur: {
    title: "raster.adjust.filter.directional_blur",
    op: "directionalBlur",
    params: [
      { key: "angle", label: "raster.adjust.p_angle", min: -180, max: 180, step: 1, digits: 0, def: 0, unit: "°" },
      {
        key: "distance",
        label: "raster.adjust.p_distance",
        min: 1,
        max: 200,
        step: 1,
        digits: 0,
        def: 20,
        unit: " px",
      },
    ],
  },
  sharpen: {
    title: "raster.adjust.filter.sharpen",
    op: "sharpen",
    params: [
      { key: "amount", label: "raster.adjust.p_amount", min: 0, max: 300, step: 1, digits: 0, def: 100, unit: " %" },
    ],
  },
  unsharpMask: {
    title: "raster.adjust.filter.unsharp_mask",
    op: "unsharpMask",
    params: [
      { key: "amount", label: "raster.adjust.p_amount", min: 1, max: 500, step: 1, digits: 0, def: 100, unit: " %" },
      {
        key: "radius",
        label: "raster.adjust.p_radius",
        min: 0.1,
        max: 50,
        step: 0.1,
        digits: 1,
        def: 1.5,
        unit: " px",
      },
      { key: "threshold", label: "raster.adjust.p_threshold", min: 0, max: 255, step: 1, digits: 0, def: 0 },
    ],
  },
  noise: {
    title: "raster.adjust.filter.noise",
    op: "noise",
    params: [
      { key: "amount", label: "raster.adjust.p_noise_amount", min: 0, max: 100, step: 1, digits: 0, def: 20 },
      { key: "monochrome", label: "raster.adjust.p_monochrome", min: 0, max: 1, step: 1, digits: 0, def: 0 },
    ],
  },
  denoise: {
    title: "raster.adjust.filter.denoise",
    op: "denoise",
    params: [{ key: "strength", label: "raster.adjust.p_strength", min: 0, max: 100, step: 1, digits: 0, def: 40 }],
  },
  pixelate: {
    title: "raster.adjust.filter.pixelate",
    op: "pixelate",
    params: [{ key: "size", label: "raster.adjust.p_size", min: 2, max: 100, step: 1, digits: 0, def: 8, unit: " px" }],
  },
  vignette: {
    title: "raster.adjust.filter.vignette",
    op: "vignette",
    fit: true,
    params: [
      { key: "amount", label: "raster.adjust.p_vig_amount", min: -100, max: 100, step: 1, digits: 0, def: -50 },
      { key: "size", label: "raster.adjust.p_vig_size", min: 0, max: 100, step: 1, digits: 0, def: 60 },
      { key: "feather", label: "raster.adjust.p_feather", min: 0, max: 100, step: 1, digits: 0, def: 50 },
    ],
  },
};

const PREVIEW_W = 400;
const PREVIEW_H = 300;

/** Dessine un Pixmap dans un `<canvas>` (sans effet là où le canvas 2D n'existe pas, ex. tests). */
function drawPixmap(canvas: HTMLCanvasElement | null, p: Pixmap | null): void {
  if (!canvas || typeof ImageData === "undefined") return;
  if (!p) {
    canvas.width = 1;
    canvas.height = 1;
    return;
  }
  canvas.width = p.width;
  canvas.height = p.height;
  const ctx = canvas.getContext("2d");
  ctx?.putImageData(new ImageData(new Uint8ClampedArray(p.data), p.width, p.height), 0, 0);
}

export default function FilterDialog({ filter, onClose }: { filter: FilterId; onClose: () => void }) {
  const { t } = useI18n();
  const host = useRasterHost();
  const { session } = host;
  const spec = FILTERS[filter];
  const ref = useRef<HTMLDivElement>(null);
  const beforeRef = useRef<HTMLCanvasElement>(null);
  const afterRef = useRef<HTMLCanvasElement>(null);
  const srcRef = useRef<Pixmap | null>(null);
  const [params, setParams] = useState<Record<string, number>>(() =>
    Object.fromEntries(spec.params.map((p) => [p.key, p.def])),
  );
  const [previewOn, setPreviewOn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [srcVersion, setSrcVersion] = useState(0);
  const [previewError, setPreviewError] = useState(false);
  const [computing, setComputing] = useState(false);

  const onKeyDown = useModalFocus(ref, () => !busy && onClose(), "select, input");
  const target = session.active;
  const usable = target.kind === "raster";
  const title = t(spec.title);

  const opParams = useMemo(() => ({ ...params, ...(filter === "noise" ? { seed: 1 } : {}) }), [params, filter]);
  const paramsKey = JSON.stringify(opParams);

  // Source de l'aperçu : recadrage 1:1 autour de la zone visible (ou calque entier réduit).
  useEffect(() => {
    srcRef.current = null;
    if (!usable) return;
    const ctrl = { aborted: false };
    const layer = session.active;
    const grid = session.gridOf(layer.id);
    const off = layer.offset ?? { x: 0, y: 0 };
    void (async () => {
      try {
        let src: Pixmap;
        if (spec.fit) {
          const s = Math.min(PREVIEW_W / grid.width, PREVIEW_H / grid.height, 1);
          src = await reduceToPixmap(
            (r) => grid.readRect(r),
            grid.width,
            grid.height,
            Math.max(1, Math.ceil(Math.max(grid.width, grid.height) * s)),
            ctrl,
          );
        } else {
          const w = Math.min(PREVIEW_W, grid.width);
          const h = Math.min(PREVIEW_H, grid.height);
          const v = host.visibleRect();
          const cx = Number.isFinite(v.x + v.w / 2) ? v.x + v.w / 2 - off.x : grid.width / 2;
          const cy = Number.isFinite(v.y + v.h / 2) ? v.y + v.h / 2 - off.y : grid.height / 2;
          const x = Math.max(0, Math.min(grid.width - w, Math.round(cx - w / 2)));
          const y = Math.max(0, Math.min(grid.height - h, Math.round(cy - h / 2)));
          src = grid.readRect({ x, y, w, h });
        }
        if (ctrl.aborted) return;
        srcRef.current = src;
        drawPixmap(beforeRef.current, src);
        setSrcVersion((n) => n + 1);
      } catch {
        /* aperçu indisponible : le filtre reste applicable */
      }
    })();
    return () => {
      ctrl.aborted = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usable, target.id, spec.fit]);

  // Aperçu « après » : débounce 200 ms, un résultat obsolète est ignoré.
  useEffect(() => {
    const src = srcRef.current;
    if (!previewOn || !src) {
      drawPixmap(afterRef.current, null);
      setComputing(false);
      return;
    }
    const sig = { aborted: false };
    setComputing(true);
    const timer = setTimeout(() => {
      runPixelOp(spec.op, src, opParams, { signal: sig })
        .then((out) => {
          if (sig.aborted) return;
          drawPixmap(afterRef.current, out);
          setPreviewError(false);
          setComputing(false);
        })
        .catch((e) => {
          if (sig.aborted || e instanceof JobAborted) return;
          setPreviewError(true);
          setComputing(false);
        });
    }, 200);
    return () => {
      sig.aborted = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramsKey, previewOn, srcVersion]);

  const apply = async () => {
    setBusy(true);
    try {
      const ok = await applyOpToLayer(host, t, session.active.id, spec.op, opParams, `${title}…`);
      if (ok) onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vs-modal-back ra-back" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div
        ref={ref}
        className="vs-modal ra-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={onKeyDown}
      >
        <h2>{title}</h2>
        {!usable && (
          <p className="ra-note" role="status">
            {t("raster.adjust.filter_needs_raster")}
          </p>
        )}
        <div className="ra-preview" aria-label={t("raster.adjust.preview_label")}>
          <figure>
            <canvas ref={beforeRef} className="ra-preview__cv" aria-hidden="true" />
            <figcaption>{t("raster.adjust.before")}</figcaption>
          </figure>
          <figure>
            <canvas
              ref={afterRef}
              className="ra-preview__cv"
              aria-hidden="true"
              style={{ visibility: previewOn ? "visible" : "hidden" }}
            />
            <figcaption>
              {previewOn
                ? computing
                  ? t("raster.adjust.computing")
                  : t("raster.adjust.after")
                : t("raster.adjust.preview_off")}
            </figcaption>
          </figure>
        </div>
        {previewError && (
          <p className="ra-note" role="status">
            {t("raster.adjust.preview_error")}
          </p>
        )}
        <label className="ra-check">
          <input type="checkbox" checked={previewOn} onChange={(e) => setPreviewOn(e.target.checked)} />
          {t("raster.adjust.preview_on")}
        </label>
        <div className="ra-params">
          {spec.params.map((p) =>
            p.key === "monochrome" ? (
              <label key={p.key} className="ra-check">
                <input
                  type="checkbox"
                  checked={params.monochrome! > 0}
                  disabled={busy}
                  onChange={(e) => setParams((s) => ({ ...s, monochrome: e.target.checked ? 1 : 0 }))}
                />
                {t(p.label)}
              </label>
            ) : (
              <SliderField
                key={p.key}
                label={t(p.label)}
                value={params[p.key]!}
                min={p.min}
                max={p.max}
                step={p.step}
                digits={p.digits}
                {...(p.unit ? { unit: p.unit } : {})}
                disabled={busy}
                onLive={(v) => setParams((s) => ({ ...s, [p.key]: v }))}
                onEnd={() => undefined}
              />
            ),
          )}
        </div>
        {session.selection && <p className="ra-hint">{t("raster.adjust.filter_selection_hint")}</p>}
        <div className="vs-modal__foot">
          <button type="button" className="eb eb--sm eb--ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="eb eb--sm eb--primary" disabled={busy} onClick={() => void apply()}>
            {busy ? t("raster.adjust.applying") : t("common.apply")}
          </button>
        </div>
      </div>
    </div>
  );
}
