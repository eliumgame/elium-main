/**
 * Retouche documentaire : redressement d'un scan, noir et blanc, nettoyage (fond, taches), correction de perspective et
 * caviardage irréversible.
 *
 * Choix documentés :
 *  - Redressement : « Détecter l'angle » (`estimateSkewAngle` sur le composite réduit à 800 px) remplit le champ avec la
 *    rotation À APPLIQUER (l'opposé de l'inclinaison détectée) ; « Redresser » appelle `straighten` (tous les calques).
 *  - Noir et blanc / nettoyage : `runPixelOp` (worker, annulable) sur le calque actif, UNE entrée d'historique,
 *    limité à la sélection s'il y en a une.
 *  - Perspective : le quadrilatère est exprimé en coordonnées du document ; pour garder les calques alignés, la MÊME
 *    correction est appliquée à tous les calques raster et masques, et le document prend la taille de sortie
 *    (`session.transformAll`, une seule entrée annulable). `straighten` et `perspectiveWarp` ne sont pas dans le registre
 *    du worker : ils s'exécutent sur le fil principal (la fenêtre de progression est affichée avant).
 *  - Caviardage : `redact()` remplace les pixels par du noir opaque sur tous les calques, purge l'historique, puis on
 *    enregistre tout de suite (`persistNow`). Jamais un simple calque noir.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useI18n } from "../../../i18n";
import type { Pixmap, Rect } from "../engine/pixmap";
import { estimateSkewAngle, otsuThreshold, perspectiveWarp, type Quad } from "../filters/document";
import { intersectRect, TileGrid } from "../model/tiles";
import { selectionBounds } from "../model/selection";
import { straighten } from "../tools/geometry";
import { redact } from "../tools/redact";
import { useRasterHost, useSessionVersion } from "./host";
import { SliderField, applyOpToLayer, reduceToPixmap } from "./AdjustPanel";
import "./raster-adjust.css";

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const roundTo = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const frame = () => new Promise<void>((r) => setTimeout(r, 30));

function drawPixmap(canvas: HTMLCanvasElement | null, p: Pixmap | null): void {
  if (!canvas || typeof ImageData === "undefined") return;
  canvas.width = p?.width ?? 1;
  canvas.height = p?.height ?? 1;
  if (!p) return;
  canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(p.data), p.width, p.height), 0, 0);
}

const defaultQuad = (W: number, H: number): Quad => [
  [Math.round(W * 0.08), Math.round(H * 0.08)],
  [Math.round(W * 0.92), Math.round(H * 0.08)],
  [Math.round(W * 0.92), Math.round(H * 0.92)],
  [Math.round(W * 0.08), Math.round(H * 0.92)],
];

/** Taille de sortie d'une correction de perspective : moyenne des côtés opposés. */
function outputSize(q: Quad): { w: number; h: number } {
  const d = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return {
    w: Math.max(1, Math.round((d(q[0], q[1]) + d(q[3], q[2])) / 2)),
    h: Math.max(1, Math.round((d(q[0], q[3]) + d(q[1], q[2])) / 2)),
  };
}

const THUMB = 240;
const CORNER_KEYS = [
  "raster.adjust.corner_tl",
  "raster.adjust.corner_tr",
  "raster.adjust.corner_br",
  "raster.adjust.corner_bl",
] as const;

export default function DocumentTools({ onClose }: { onClose: () => void }) {
  const { t, tn } = useI18n();
  const host = useRasterHost();
  const { session } = host;
  useSessionVersion(session, ["selection", "structure"]);
  const W = session.doc.width;
  const H = session.doc.height;

  // (a) Redressement
  const [angle, setAngle] = useState(0);
  const [whiteCorners, setWhiteCorners] = useState(true);
  // (b) Noir et blanc
  const [level, setLevel] = useState(128);
  const [auto, setAuto] = useState(true);
  // (c) Nettoyage
  const [bgRadius, setBgRadius] = useState(25);
  const [bgStrength, setBgStrength] = useState(80);
  const [maxArea, setMaxArea] = useState(6);
  // (d) Perspective
  const [quad, setQuad] = useState<Quad>(() => defaultQuad(W, H));
  const [thumb, setThumb] = useState<Pixmap | null>(null);
  const [quadError, setQuadError] = useState(false);
  // (e) Caviardage
  const [zone, setZone] = useState<"selection" | "rect">("selection");
  const [rect, setRect] = useState<Rect>({
    x: 0,
    y: 0,
    w: Math.max(1, Math.round(W / 4)),
    h: Math.max(1, Math.round(H / 8)),
  });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const svgRef = useRef<SVGSVGElement>(null);
  const thumbCv = useRef<HTMLCanvasElement>(null);
  const warpCv = useRef<HTMLCanvasElement>(null);
  const dragIdx = useRef<number | null>(null);
  const quadRef = useRef(quad);
  quadRef.current = quad;

  const active = session.active;
  const selBounds = session.selection ? selectionBounds(session.selection) : null;
  const rectArea = useMemo(
    () => intersectRect({ x: rect.x, y: rect.y, w: rect.w, h: rect.h }, { x: 0, y: 0, w: W, h: H }),
    [rect, W, H],
  );
  const canRedact = confirm && !busy && (zone === "selection" ? !!selBounds : !!rectArea);

  /** Opération longue : la fenêtre de progression s'affiche avant le calcul (potentiellement bloquant). */
  const run = async (label: string, fn: () => void) => {
    setBusy(true);
    try {
      await host.runJob(label, async () => {
        await frame();
        fn();
      });
    } finally {
      setBusy(false);
    }
  };

  const onPixelOp = async (op: string, params: Record<string, unknown>, label: string) => {
    setBusy(true);
    try {
      if (await applyOpToLayer(host, t, session.active.id, op, params, label))
        host.notify(t("raster.adjust.done", { label }));
    } finally {
      setBusy(false);
    }
  };

  // (a)
  const detect = async () => {
    setBusy(true);
    try {
      const found = await host.runJob(t("raster.adjust.detect"), async (job) => {
        const small = await reduceToPixmap((r) => session.compose(r), W, H, 800, job.signal);
        return estimateSkewAngle(small, { progress: job.progress, signal: job.signal });
      });
      if (found === undefined) return;
      const fix = roundTo(-found, 1) || 0;
      setAngle(fix);
      host.notify(fix === 0 ? t("raster.adjust.skew_none") : t("raster.adjust.skew_found", { angle: fix }));
    } finally {
      setBusy(false);
    }
  };
  const doStraighten = () => {
    if (!angle) return host.notify(t("raster.adjust.skew_none"));
    const label = t("raster.adjust.straighten");
    void run(label, () => straighten(session, angle, whiteCorners ? [255, 255, 255, 255] : [0, 0, 0, 0])).then(() =>
      host.notify(t("raster.adjust.done", { label })),
    );
  };

  // (b)
  const detectLevel = async () => {
    setBusy(true);
    try {
      const l = session.active;
      const lv = await host.runJob(t("raster.adjust.otsu"), async (job) => {
        const g = session.gridOf(l.id);
        const small = await reduceToPixmap((r) => g.readRect(r), g.width, g.height, 800, job.signal);
        return otsuThreshold(small);
      });
      if (lv === undefined) return;
      setLevel(lv);
      setAuto(true);
    } finally {
      setBusy(false);
    }
  };

  // (d) miniature du document (composite réduit)
  useEffect(() => {
    const ctrl = { aborted: false };
    setQuad(defaultQuad(W, H));
    void reduceToPixmap((r) => session.compose(r), W, H, THUMB, ctrl)
      .then((p) => !ctrl.aborted && setThumb(p))
      .catch(() => undefined);
    return () => {
      ctrl.aborted = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [W, H]);
  useEffect(() => drawPixmap(thumbCv.current, thumb), [thumb]);

  // Aperçu du rectangle redressé (sur la miniature : petit, donc sans risque pour le fil principal).
  useEffect(() => {
    if (!thumb) return;
    const timer = setTimeout(() => {
      const sx = thumb.width / W;
      const sy = thumb.height / H;
      const o = outputSize(quad);
      const k = Math.min(1, THUMB / Math.max(o.w * sx, o.h * sy));
      try {
        const out = perspectiveWarp(thumb, {
          quad: quad.map((p) => [p[0] * sx, p[1] * sy]) as Quad,
          outWidth: Math.max(1, Math.round(o.w * sx * k)),
          outHeight: Math.max(1, Math.round(o.h * sy * k)),
        });
        drawPixmap(warpCv.current, out);
        setQuadError(false);
      } catch {
        drawPixmap(warpCv.current, null);
        setQuadError(true);
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [quad, thumb, W, H]);

  const moveCorner = (i: number, x: number, y: number) => {
    const next = quadRef.current.map((p) => [p[0], p[1]]) as Quad;
    next[i] = [clamp(Math.round(x), 0, W), clamp(Math.round(y), 0, H)];
    quadRef.current = next;
    setQuad(next);
  };
  const docPoint = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = svgRef.current!.getBoundingClientRect();
    return [((e.clientX - r.left) / (r.width || W)) * W, ((e.clientY - r.top) / (r.height || H)) * H];
  };
  const cornerKey = (i: number) => (e: ReactKeyboardEvent) => {
    const base = Math.max(1, Math.round(W / (thumb?.width ?? THUMB)));
    const step = base * (e.shiftKey ? 10 : 1);
    const d: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const m = d[e.key];
    if (!m) return;
    e.preventDefault();
    const p = quadRef.current[i]!;
    moveCorner(i, p[0] + m[0], p[1] + m[1]);
  };
  const applyPerspective = () => {
    const q = quadRef.current;
    const o = outputSize(q);
    const label = t("raster.adjust.perspective_apply");
    void run(label, () => {
      session.transformAll(label, o.w, o.h, (g) =>
        TileGrid.fromPixmap(perspectiveWarp(g.toPixmap(), { quad: q, outWidth: o.w, outHeight: o.h }), g.fill),
      );
    }).then(() => {
      setQuad(defaultQuad(session.doc.width, session.doc.height));
      host.notify(t("raster.adjust.done", { label }));
    });
  };

  // (e)
  const doRedact = async () => {
    if (!canRedact) return;
    setBusy(true);
    try {
      const res = redact(session, zone === "rect" ? { x: rect.x, y: rect.y, w: rect.w, h: rect.h } : undefined, true);
      await host.persistNow();
      setConfirm(false);
      host.notify(
        res.area
          ? tn("raster.adjust.redact_done", res.layers, { ocr: res.ocrCleared ? t("raster.adjust.redact_ocr") : "" })
          : t("raster.adjust.redact_empty"),
      );
    } finally {
      setBusy(false);
    }
  };

  const o = outputSize(quad);
  const scale = (thumb?.width ?? THUMB) / W;
  const setRectField = (k: keyof Rect) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const n = Math.round(Number(e.target.value));
    if (Number.isFinite(n)) setRect((r) => ({ ...r, [k]: k === "w" || k === "h" ? Math.max(1, n) : Math.max(0, n) }));
  };

  return (
    <section
      className="ra-panel ra-doc"
      aria-label={t("raster.adjust.doc_title")}
      onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}
    >
      <header className="ra-doc__head">
        <h2 className="ra-title">{t("raster.adjust.doc_title")}</h2>
        <button type="button" className="eb eb--sm eb--ghost" onClick={onClose}>
          {t("common.close")}
        </button>
      </header>

      <details className="ra-sec" open>
        <summary>{t("raster.adjust.sec_straighten")}</summary>
        <p className="ra-hint">{t("raster.adjust.straighten_hint")}</p>
        <div className="ra-row">
          <button type="button" className="eb eb--sm eb--outline" disabled={busy} onClick={() => void detect()}>
            {t("raster.adjust.detect")}
          </button>
        </div>
        <SliderField
          label={t("raster.adjust.angle_label")}
          value={angle}
          min={-45}
          max={45}
          step={0.1}
          digits={1}
          unit="°"
          disabled={busy}
          onLive={setAngle}
          onEnd={() => undefined}
        />
        <label className="ra-check">
          <input type="checkbox" checked={whiteCorners} onChange={(e) => setWhiteCorners(e.target.checked)} />
          {t("raster.adjust.white_corners")}
        </label>
        <div className="ra-row">
          <button type="button" className="eb eb--sm eb--primary" disabled={busy} onClick={doStraighten}>
            {t("raster.adjust.straighten")}
          </button>
        </div>
      </details>

      <details className="ra-sec" open>
        <summary>{t("raster.adjust.sec_bw")}</summary>
        <SliderField
          label={t("raster.adjust.p_level")}
          value={level}
          min={0}
          max={255}
          digits={0}
          disabled={busy}
          onLive={(v) => (setLevel(v), setAuto(false))}
          onEnd={() => undefined}
        />
        <p className="ra-hint">{auto ? t("raster.adjust.bw_auto") : t("raster.adjust.bw_manual")}</p>
        <div className="ra-row">
          <button type="button" className="eb eb--sm eb--outline" disabled={busy} onClick={() => void detectLevel()}>
            {t("raster.adjust.otsu")}
          </button>
          <button
            type="button"
            className="eb eb--sm eb--primary"
            disabled={busy}
            onClick={() => void onPixelOp("binarize", auto ? {} : { level }, t("raster.adjust.bw_apply"))}
          >
            {t("raster.adjust.bw_apply")}
          </button>
        </div>
      </details>

      <details className="ra-sec">
        <summary>{t("raster.adjust.sec_clean")}</summary>
        <SliderField
          label={t("raster.adjust.bg_radius")}
          value={bgRadius}
          min={3}
          max={200}
          digits={0}
          unit=" px"
          disabled={busy}
          onLive={setBgRadius}
          onEnd={() => undefined}
        />
        <SliderField
          label={t("raster.adjust.bg_strength")}
          value={bgStrength}
          min={0}
          max={100}
          digits={0}
          unit=" %"
          disabled={busy}
          onLive={setBgStrength}
          onEnd={() => undefined}
        />
        <div className="ra-row">
          <button
            type="button"
            className="eb eb--sm eb--primary"
            disabled={busy}
            onClick={() =>
              void onPixelOp("cleanBackground", { radius: bgRadius, strength: bgStrength }, t("raster.adjust.bg_apply"))
            }
          >
            {t("raster.adjust.bg_apply")}
          </button>
        </div>
        <SliderField
          label={t("raster.adjust.speck_area")}
          value={maxArea}
          min={1}
          max={200}
          digits={0}
          unit=" px"
          disabled={busy}
          onLive={setMaxArea}
          onEnd={() => undefined}
        />
        <div className="ra-row">
          <button
            type="button"
            className="eb eb--sm eb--primary"
            disabled={busy}
            onClick={() => void onPixelOp("despeckle", { maxArea }, t("raster.adjust.speck_apply"))}
          >
            {t("raster.adjust.speck_apply")}
          </button>
        </div>
        {active.kind !== "raster" && <p className="ra-hint">{t("raster.adjust.filter_needs_raster")}</p>}
      </details>

      <details className="ra-sec">
        <summary>{t("raster.adjust.sec_perspective")}</summary>
        <p className="ra-hint">{t("raster.adjust.perspective_hint")}</p>
        <div className="ra-thumb" style={{ width: Math.round(W * scale) || THUMB, maxWidth: "100%" }}>
          <canvas ref={thumbCv} className="ra-thumb__cv" aria-hidden="true" />
          <svg
            ref={svgRef}
            className="ra-thumb__svg"
            viewBox={`0 0 ${W} ${H}`}
            role="group"
            aria-label={t("raster.adjust.perspective_area")}
            onPointerMove={(e) => {
              if (dragIdx.current === null) return;
              const [x, y] = docPoint(e);
              moveCorner(dragIdx.current, x, y);
            }}
            onPointerUp={() => (dragIdx.current = null)}
            onPointerCancel={() => (dragIdx.current = null)}
          >
            <polygon
              className="ra-thumb__quad"
              points={quad.map((p) => p.join(",")).join(" ")}
              vectorEffect="non-scaling-stroke"
            />
            {quad.map((p, i) => (
              <g
                key={i}
                className="ra-thumb__pt"
                role="slider"
                tabIndex={0}
                aria-label={t(CORNER_KEYS[i]!)}
                aria-valuemin={0}
                aria-valuemax={W}
                aria-valuenow={p[0]}
                aria-valuetext={t("raster.adjust.corner_value", { x: p[0], y: p[1] })}
                transform={`translate(${p[0]} ${p[1]})`}
                onPointerDown={(e) => {
                  e.preventDefault();
                  dragIdx.current = i;
                  svgRef.current?.setPointerCapture?.(e.pointerId);
                  (e.currentTarget as unknown as HTMLElement).focus?.();
                }}
                onKeyDown={cornerKey(i)}
              >
                <circle r={Math.max(10, 12 / scale / 2)} fill="transparent" />
                <circle r={Math.max(5, 6 / scale)} className="ra-thumb__dot" />
              </g>
            ))}
          </svg>
        </div>
        <div className="ra-preview">
          <figure>
            <canvas ref={warpCv} className="ra-preview__cv" aria-hidden="true" />
            <figcaption>
              {quadError
                ? t("raster.adjust.perspective_invalid")
                : t("raster.adjust.perspective_result", { w: o.w, h: o.h })}
            </figcaption>
          </figure>
        </div>
        <div className="ra-row">
          <button
            type="button"
            className="eb eb--sm eb--outline"
            disabled={busy}
            onClick={() => setQuad(defaultQuad(W, H))}
          >
            {t("common.reset")}
          </button>
          <button
            type="button"
            className="eb eb--sm eb--primary"
            disabled={busy || quadError}
            onClick={applyPerspective}
          >
            {t("raster.adjust.perspective_apply")}
          </button>
        </div>
      </details>

      <details className="ra-sec ra-sec--danger" open>
        <summary>{t("raster.adjust.sec_redact")}</summary>
        <p className="ra-warn" role="note">
          {t("raster.adjust.redact_warning")}
        </p>
        <fieldset className="ra-fieldset">
          <legend>{t("raster.adjust.redact_zone")}</legend>
          <label className="ra-check">
            <input type="radio" name="ra-zone" checked={zone === "selection"} onChange={() => setZone("selection")} />
            {selBounds
              ? t("raster.adjust.redact_selection", { w: selBounds.w, h: selBounds.h })
              : t("raster.adjust.redact_selection_none")}
          </label>
          <label className="ra-check">
            <input type="radio" name="ra-zone" checked={zone === "rect"} onChange={() => setZone("rect")} />
            {t("raster.adjust.redact_rect")}
          </label>
          {zone === "rect" && (
            <div className="ra-rect">
              {(["x", "y", "w", "h"] as const).map((k) => (
                <label key={k}>
                  {t(`raster.adjust.rect_${k}` as const)}
                  <input
                    type="number"
                    min={k === "w" || k === "h" ? 1 : 0}
                    value={rect[k]}
                    onChange={setRectField(k)}
                  />
                </label>
              ))}
            </div>
          )}
        </fieldset>
        <label className="ra-check">
          <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
          {t("raster.adjust.redact_confirm")}
        </label>
        <div className="ra-row">
          <button type="button" className="eb eb--sm ra-danger" disabled={!canRedact} onClick={() => void doRedact()}>
            {t("raster.adjust.redact_do")}
          </button>
        </div>
      </details>
    </section>
  );
}
