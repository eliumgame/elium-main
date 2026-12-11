/**
 * Taille de l'image (rééchantillonnage de tous les calques) et taille du canevas (ancrage 3×3), en un seul pas
 * d'historique chacune, plus le petit menu « Transformer » (rotations, miroirs, redressement).
 */
import { useEffect, useRef, useState } from "react";
import { useI18n, type MessageKey } from "../../../i18n";
import { RASTER_LIMITS, RasterLimitError, assertRasterSize, estimateDocBytes, megapixelsOf } from "../model/doc";
import { flip, resizeCanvas, resizeImage, rotate180, rotate90, straighten } from "../tools/geometry";
import { useRasterHost } from "./host";
import { useModal } from "./NewRetouchDialog";
import "./raster-io.css";

const ANCHORS: { id: string; x: number; y: number; label: MessageKey; glyph: string }[] = [
  { id: "tl", x: 0, y: 0, label: "raster.io.size.anchor_tl", glyph: "↖" },
  { id: "tc", x: 0.5, y: 0, label: "raster.io.size.anchor_tc", glyph: "↑" },
  { id: "tr", x: 1, y: 0, label: "raster.io.size.anchor_tr", glyph: "↗" },
  { id: "ml", x: 0, y: 0.5, label: "raster.io.size.anchor_ml", glyph: "←" },
  { id: "mc", x: 0.5, y: 0.5, label: "raster.io.size.anchor_mc", glyph: "•" },
  { id: "mr", x: 1, y: 0.5, label: "raster.io.size.anchor_mr", glyph: "→" },
  { id: "bl", x: 0, y: 1, label: "raster.io.size.anchor_bl", glyph: "↙" },
  { id: "bc", x: 0.5, y: 1, label: "raster.io.size.anchor_bc", glyph: "↓" },
  { id: "br", x: 1, y: 1, label: "raster.io.size.anchor_br", glyph: "↘" },
];

const MB = 1024 * 1024;

export default function ImageSizeDialog({ mode, onClose }: { mode: "image" | "canvas"; onClose: () => void }) {
  const { t, fmt } = useI18n();
  const host = useRasterHost();
  const { session } = host;
  const { width: W0, height: H0, dpi: DPI0 } = session.doc;
  const [w, setW] = useState(W0);
  const [h, setH] = useState(H0);
  const [lock, setLock] = useState(true);
  const [dpi, setDpi] = useState(DPI0);
  const [anchor, setAnchor] = useState("mc");
  const [failure, setFailure] = useState<string>();
  const { ref, onKeyDown } = useModal(onClose);
  const image = mode === "image";

  const setWidth = (v: number) => {
    setW(v);
    if (image && lock && v >= 1) setH(Math.max(1, Math.round((v * H0) / W0)));
  };
  const setHeight = (v: number) => {
    setH(v);
    if (image && lock && v >= 1) setW(Math.max(1, Math.round((v * W0) / H0)));
  };

  let error: string | undefined;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) error = t("raster.io.size.invalid");
  else {
    try {
      assertRasterSize(w, h);
      if (estimateDocBytes({ ...session.doc, width: w, height: h }) > RASTER_LIMITS.maxDocBytes)
        error = t("raster.io.size.err_memory", { max: Math.round(RASTER_LIMITS.maxDocBytes / MB) });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  const message = failure ?? error;

  const apply = () => {
    if (error) return;
    setFailure(undefined);
    try {
      if (image) {
        if (w === W0 && h === H0) {
          if (dpi === DPI0) {
            host.notify(t("raster.io.size.done_none"));
            onClose();
            return;
          }
          // Changement de résolution seul : un pas d'historique, les pixels ne bougent pas.
          session.transformAll("Résolution", W0, H0, (g) => g, dpi);
        } else resizeImage(session, w, h, dpi !== DPI0 ? dpi : undefined);
        host.notify(t("raster.io.size.done_image", { w, h }));
      } else {
        if (w === W0 && h === H0) {
          host.notify(t("raster.io.size.done_none"));
          onClose();
          return;
        }
        const a = ANCHORS.find((x) => x.id === anchor) ?? ANCHORS[4]!;
        resizeCanvas(session, w, h, { x: a.x, y: a.y });
        host.notify(t("raster.io.size.done_canvas", { w, h }));
      }
      onClose();
    } catch (e) {
      setFailure(
        e instanceof RasterLimitError
          ? e.message
          : t("raster.io.size.error", { error: e instanceof Error ? e.message : String(e) }),
      );
    }
  };

  const titleId = "ri-size-title";
  return (
    <div className="ri-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        className="ri-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(e) => {
          onKeyDown(e);
          if (
            e.key === "Enter" &&
            (e.target as HTMLElement).tagName === "INPUT" &&
            (e.target as HTMLInputElement).type === "number"
          ) {
            e.preventDefault();
            apply();
          }
        }}
      >
        <h2 id={titleId}>{image ? t("raster.io.size.title_image") : t("raster.io.size.title_canvas")}</h2>
        <div className="ri-form">
          <p className="ri-info">{t("raster.io.size.current", { w: W0, h: H0 })}</p>
          <div className="ri-grid2">
            <label>
              {t("raster.io.size.width")}
              <input
                type="number"
                min={1}
                max={RASTER_LIMITS.maxSide}
                value={w}
                aria-invalid={!!message}
                data-autofocus
                onChange={(e) => setWidth(Number(e.target.value))}
              />
            </label>
            <label>
              {t("raster.io.size.height")}
              <input
                type="number"
                min={1}
                max={RASTER_LIMITS.maxSide}
                value={h}
                aria-invalid={!!message}
                onChange={(e) => setHeight(Number(e.target.value))}
              />
            </label>
          </div>
          {image ? (
            <>
              <label className="ri-check">
                <input type="checkbox" checked={lock} onChange={(e) => setLock(e.target.checked)} />{" "}
                {t("raster.io.size.lock")}
              </label>
              <label>
                {t("raster.io.size.dpi")}
                <input
                  type="number"
                  min={1}
                  max={1200}
                  value={dpi}
                  onChange={(e) => setDpi(Math.max(1, Math.round(Number(e.target.value)) || 1))}
                />
              </label>
              <p className="ri-hint">{t("raster.io.size.resample_note")}</p>
            </>
          ) : (
            <fieldset>
              <legend>{t("raster.io.size.anchor")}</legend>
              <div className="ri-anchor" role="radiogroup" aria-label={t("raster.io.size.anchor")}>
                {ANCHORS.map((a) => (
                  <label key={a.id} className="ri-anchor__cell">
                    <input
                      type="radio"
                      className="ri-sr"
                      name="ri-anchor"
                      value={a.id}
                      aria-label={t(a.label)}
                      checked={anchor === a.id}
                      onChange={() => setAnchor(a.id)}
                    />
                    <span aria-hidden="true">{a.glyph}</span>
                  </label>
                ))}
              </div>
              <p className="ri-hint">{t("raster.io.size.canvas_note")}</p>
            </fieldset>
          )}
          {!error && (
            <p className="ri-info">
              {t("raster.io.size.next", { w, h, mpx: fmt.number(megapixelsOf(w, h), { maximumFractionDigits: 1 }) })}
            </p>
          )}
          {message && (
            <p className="ri-error" role="alert">
              {message}
            </p>
          )}
        </div>
        <div className="ri-foot">
          <button type="button" className="eb eb--sm eb--ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="eb eb--sm eb--primary" onClick={apply} disabled={!!error}>
            {t("raster.io.size.apply")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Menu « Transformer » : rotations 90° / 180°, miroirs et redressement d'un angle. Chaque action est un pas d'historique.
 * Se ferme après l'action, avec Échap ou d'un clic à l'extérieur ; le focus retourne au déclencheur.
 */
export function TransformMenu({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const host = useRasterHost();
  const { session } = host;
  const ref = useRef<HTMLDivElement>(null);
  const [angleOpen, setAngleOpen] = useState(false);
  const [angle, setAngle] = useState(0);
  const [white, setWhite] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    const outside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", outside);
    return () => {
      document.removeEventListener("mousedown", outside);
      if (previous && typeof previous.focus === "function") previous.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = (name: string, fn: () => void) => {
    try {
      fn();
      host.notify(t("raster.io.transform.done", { name }));
      onClose();
    } catch (e) {
      setError(
        e instanceof RasterLimitError
          ? e.message
          : t("raster.io.transform.error", { error: e instanceof Error ? e.message : String(e) }),
      );
    }
  };

  const angleOk = Number.isFinite(angle) && angle >= -180 && angle <= 180;
  const doStraighten = () =>
    run(t("raster.io.transform.straighten_apply"), () =>
      straighten(session, angle, white ? [255, 255, 255, 255] : [0, 0, 0, 0]),
    );
  const items: { key: MessageKey; fn: () => void }[] = [
    { key: "raster.io.transform.rot_cw", fn: () => rotate90(session, true) },
    { key: "raster.io.transform.rot_ccw", fn: () => rotate90(session, false) },
    { key: "raster.io.transform.rot_180", fn: () => rotate180(session) },
    { key: "raster.io.transform.flip_h", fn: () => flip(session, "horizontal") },
    { key: "raster.io.transform.flip_v", fn: () => flip(session, "vertical") },
  ];

  return (
    <div
      ref={ref}
      className="ri-menu"
      role="group"
      aria-label={t("raster.io.transform.title")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      {items.map((it) => (
        <button key={it.key} type="button" className="ri-menu__item" onClick={() => run(t(it.key), it.fn)}>
          {t(it.key)}
        </button>
      ))}
      <div className="ri-menu__sep" role="separator" />
      <button type="button" className="ri-menu__item" aria-expanded={angleOpen} onClick={() => setAngleOpen((v) => !v)}>
        {t("raster.io.transform.straighten")}
      </button>
      {angleOpen && (
        <div className="ri-menu__angle">
          <label>
            {t("raster.io.transform.angle")}
            <input
              type="number"
              step={0.1}
              min={-180}
              max={180}
              value={angle}
              aria-invalid={!angleOk}
              autoFocus
              onChange={(e) => setAngle(Number(e.target.value))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && angleOk) {
                  e.preventDefault();
                  doStraighten();
                }
              }}
            />
          </label>
          <label className="ri-menu__check">
            <input type="checkbox" checked={white} onChange={(e) => setWhite(e.target.checked)} />{" "}
            {t("raster.io.transform.fill_white")}
          </label>
          {!angleOk && (
            <p className="ri-error" role="alert">
              {t("raster.io.transform.angle_invalid")}
            </p>
          )}
          <button type="button" className="eb eb--sm eb--primary" disabled={!angleOk} onClick={doStraighten}>
            {t("raster.io.transform.straighten_apply")}
          </button>
        </div>
      )}
      {error && (
        <p className="ri-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
