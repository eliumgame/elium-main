/**
 * Réglages d'image Retouche : panneau d'édition d'un CALQUE DE RÉGLAGE réel (aperçu exact et non destructif sur toute
 * l'image). Ouvrir le panneau sans `layerId` crée un calque de réglage du type choisi ; avec `layerId`, il édite ce calque.
 *
 *  - Gestes continus coalescés : pendant un geste (curseur, poignée, point de courbe) l'aperçu est mis à jour SANS
 *    historique (`silent`) ; au relâchement, le calque est remis à l'état validé puis `session.setAdjustment` écrit
 *    UNE entrée d'historique (« avant » correct).
 *  - « Appliquer aux pixels » cuit le réglage dans le calque raster situé juste en dessous (worker, annulable), supprime
 *    le calque de réglage et regroupe le tout en UNE entrée d'historique.
 *  - « Annuler » défait ce que ce panneau a fait (création et modifications) sans laisser de trace.
 *
 * Ce fichier exporte aussi des outils partagés par FilterDialog et DocumentTools (champ curseur, piège de focus de
 * dialogue, mélange sélection/masque, écriture annulable dans un calque, réduction d'un calque pour les aperçus).
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useI18n, type MessageKey } from "../../../i18n";
import { buildCurveLut } from "../engine/color";
import { JobAborted, createPixmap, type Pixmap, type Rect } from "../engine/pixmap";
import { runPixelOp } from "../engine/workerClient";
import type { RasterSession } from "../engine/session";
import { ADJUSTMENT_TYPES, type AdjustmentParams, type AdjustmentType, type RasterLayer } from "../model/doc";
import { isEmptySelection, selectionAt, type Selection } from "../model/selection";
import { useRasterHost, useSessionVersion, type RasterHost } from "./host";
import "./raster-adjust.css";

type Vals = AdjustmentParams["values"];
type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const roundTo = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const cloneAdj = (a: AdjustmentParams): AdjustmentParams => ({
  type: a.type,
  values: Object.fromEntries(Object.entries(a.values).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v])),
});
const numOf = (v: Vals, key: string, def: number): number =>
  typeof v[key] === "number" && Number.isFinite(v[key]) ? (v[key] as number) : def;
const typeKey = (type: AdjustmentType) => `raster.adjust.type.${type.replace(/-/g, "_")}` as MessageKey;
const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));

// ------------------------------------------------------------------------------------------------------------
// Outils partagés
// ------------------------------------------------------------------------------------------------------------

/** Curseur + champ numérique liés. `onLive` pendant le geste, `onEnd` au relâchement / à la validation du champ. */
export function SliderField({
  label,
  value,
  min,
  max,
  step = 1,
  digits = 0,
  unit,
  onLive,
  onEnd,
  disabled,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  digits?: number;
  unit?: string;
  onLive: (v: number) => void;
  onEnd: () => void;
  disabled?: boolean;
}) {
  const id = useId();
  const fmt = (v: number) => String(roundTo(v, digits));
  const [text, setText] = useState(fmt(value));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(fmt(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, digits]);
  return (
    <div className="ra-slider">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={clamp(value, min, max)}
        disabled={disabled}
        aria-valuetext={`${fmt(value)}${unit ?? ""}`}
        onChange={(e) => onLive(Number(e.target.value))}
        onPointerUp={onEnd}
        onKeyUp={onEnd}
        onBlur={onEnd}
      />
      <input
        className="ra-slider__num"
        type="number"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={text}
        disabled={disabled}
        onFocus={() => (focused.current = true)}
        onChange={(e) => {
          setText(e.target.value);
          const n = parseFloat(e.target.value);
          if (Number.isFinite(n)) onLive(clamp(n, min, max));
        }}
        onBlur={() => {
          focused.current = false;
          const n = parseFloat(text);
          setText(fmt(Number.isFinite(n) ? clamp(n, min, max) : value));
          onEnd();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onEnd();
          }
        }}
      />
      {unit && (
        <span className="ra-slider__unit" aria-hidden="true">
          {unit}
        </span>
      )}
    </div>
  );
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Dialogue modal : focus initial, Tab piégé, Échap ferme, le focus retourne à l'élément qui avait ouvert le dialogue.
 * Renvoie le gestionnaire `onKeyDown` à poser sur la boîte `role="dialog"`.
 */
export function useModalFocus(ref: RefObject<HTMLElement | null>, onClose: () => void, initialSelector?: string) {
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const root = ref.current;
    const first =
      (initialSelector ? root?.querySelector<HTMLElement>(initialSelector) : null) ??
      root?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    return () => {
      if (opener && typeof opener.focus === "function" && document.contains(opener)) opener.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const nodes = Array.from(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(
      (n) => !n.hasAttribute("disabled"),
    );
    if (!nodes.length) return;
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !ref.current?.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };
}

export interface MixOptions {
  /** Part du résultat (0..1). */
  opacity?: number;
  /** Sélection (coordonnées document) : le résultat n'est appliqué que dedans (bord progressif respecté). */
  selection?: Selection;
  /** Masque (valeur dans le canal rouge), mêmes dimensions que `orig`, en coordonnées du calque. */
  mask?: Pixmap;
  /** Décalage du calque dans le document. */
  offset?: { x: number; y: number };
}

/** Mélange pixel à pixel `orig` et `proc` selon opacité × sélection × masque. Sans pondération, renvoie `proc`. */
export function mixPixmaps(orig: Pixmap, proc: Pixmap, o: MixOptions = {}): Pixmap {
  const opacity = clamp(o.opacity ?? 1, 0, 1);
  const sel = o.selection && !isEmptySelection(o.selection) ? o.selection : undefined;
  if (!sel && !o.mask && opacity >= 1) return proc;
  const off = o.offset ?? { x: 0, y: 0 };
  const out = createPixmap(orig.width, orig.height);
  const od = out.data;
  const a = orig.data;
  const b = proc.data;
  for (let y = 0; y < orig.height; y++)
    for (let x = 0; x < orig.width; x++) {
      const k = (y * orig.width + x) * 4;
      let w = opacity;
      if (sel) w *= selectionAt(sel, x + off.x, y + off.y) / 255;
      if (o.mask) w *= o.mask.data[k]! / 255;
      if (w >= 1) {
        od[k] = b[k]!;
        od[k + 1] = b[k + 1]!;
        od[k + 2] = b[k + 2]!;
        od[k + 3] = b[k + 3]!;
      } else if (w <= 0) {
        od[k] = a[k]!;
        od[k + 1] = a[k + 1]!;
        od[k + 2] = a[k + 2]!;
        od[k + 3] = a[k + 3]!;
      } else {
        for (let c = 0; c < 4; c++) od[k + c] = a[k + c]! + (b[k + c]! - a[k + c]!) * w;
      }
    }
  return out;
}

/** Écrit `pixels` dans tout le calque en UNE entrée d'historique (puis rafraîchit l'affichage). */
export function bakeIntoLayer(session: RasterSession, layerId: string, label: string, pixels: Pixmap): void {
  const grid = session.gridOf(layerId);
  const tx = session.history.begin(label);
  tx.touchAll(grid);
  grid.writeRect({ x: 0, y: 0, w: grid.width, h: grid.height }, pixels);
  tx.commit();
  session.pixelsChanged(undefined);
}

/** Options de mélange d'un calque raster : sélection courante et décalage du calque. */
export function mixOptionsFor(session: RasterSession, layer: RasterLayer, extra: Partial<MixOptions> = {}): MixOptions {
  return {
    ...(session.selection ? { selection: session.selection } : {}),
    ...(layer.offset ? { offset: layer.offset } : {}),
    ...extra,
  };
}

/**
 * Exécute une opération du registre sur un calque raster ENTIER (worker, progression, annulable) puis écrit le
 * résultat en UNE entrée d'historique, limité à la sélection s'il y en a une. Renvoie `false` si refusée, annulée ou en erreur.
 */
export async function applyOpToLayer(
  host: RasterHost,
  t: Translate,
  layerId: string,
  op: string,
  params: Record<string, unknown>,
  label: string,
): Promise<boolean> {
  const { session } = host;
  const layer = session.layer(layerId);
  if (!layer || layer.kind !== "raster") {
    host.notify(t("raster.adjust.err_not_raster"));
    return false;
  }
  if (layer.locked) {
    host.notify(t("raster.adjust.err_locked", { name: layer.name }));
    return false;
  }
  const src = session.gridOf(layerId).toPixmap();
  const out = await host.runJob(label, (job) =>
    runPixelOp(op, src, params, { onProgress: job.progress, signal: job.signal }),
  );
  if (!out) return false;
  const now = session.layer(layerId);
  if (!now || now.locked) {
    host.notify(t("raster.adjust.err_missing_layer"));
    return false;
  }
  bakeIntoLayer(session, layerId, label, mixPixmaps(src, out, mixOptionsFor(session, now)));
  return true;
}

/**
 * Réduit une zone `W × H` (lue par bandes via `read`) à au plus `maxSide` px, par moyenne de blocs pondérée par
 * l'alpha. Rend la main entre deux bandes : jamais de gel du fil principal sur un grand document.
 */
export async function reduceToPixmap(
  read: (r: Rect) => Pixmap,
  W: number,
  H: number,
  maxSide: number,
  signal?: { aborted: boolean },
): Promise<Pixmap> {
  const f = Math.max(1, Math.ceil(Math.max(W, H) / maxSide));
  const ow = Math.max(1, Math.ceil(W / f));
  const oh = Math.max(1, Math.ceil(H / f));
  const out = createPixmap(ow, oh);
  const rowsPerStrip = Math.max(1, Math.floor(1_500_000 / (W * f)));
  for (let oy0 = 0; oy0 < oh; oy0 += rowsPerStrip) {
    if (signal?.aborted) throw new JobAborted();
    const oy1 = Math.min(oh, oy0 + rowsPerStrip);
    const y0 = oy0 * f;
    const y1 = Math.min(H, oy1 * f);
    const strip = read({ x: 0, y: y0, w: W, h: y1 - y0 });
    for (let oy = oy0; oy < oy1; oy++)
      for (let ox = 0; ox < ow; ox++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let n = 0;
        for (let yy = oy * f - y0; yy < Math.min((oy + 1) * f, H) - y0; yy++)
          for (let xx = ox * f; xx < Math.min((ox + 1) * f, W); xx++) {
            const i = (yy * W + xx) * 4;
            const al = strip.data[i + 3]!;
            r += strip.data[i]! * al;
            g += strip.data[i + 1]! * al;
            b += strip.data[i + 2]! * al;
            a += al;
            n++;
          }
        const o = (oy * ow + ox) * 4;
        if (a > 0) {
          out.data[o] = r / a;
          out.data[o + 1] = g / a;
          out.data[o + 2] = b / a;
        }
        out.data[o + 3] = n ? a / n : 0;
      }
    await nextTask();
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------
// Réglages : valeurs par défaut et commandes
// ------------------------------------------------------------------------------------------------------------

const DEFAULTS: Record<AdjustmentType, Vals> = {
  brightness: { value: 0 },
  contrast: { value: 0 },
  exposure: { ev: 0 },
  levels: { inBlack: 0, inWhite: 255, gamma: 1, outBlack: 0, outWhite: 255, channel: "rgb" },
  curves: { points: [0, 0, 255, 255], channel: "rgb" },
  hsl: { hue: 0, saturation: 0, lightness: 0 },
  saturation: { value: 0 },
  "white-balance": { temperature: 0, tint: 0 },
  sharpen: { amount: 100 },
  blur: { radius: 3 },
  noise: { amount: 20, monochrome: 0, seed: 1 },
  threshold: { level: 128 },
  posterize: { levels: 4 },
};

interface Ctl {
  key: string;
  label: MessageKey;
  min: number;
  max: number;
  step: number;
  digits: number;
  unit?: string;
}

const CTLS: Partial<Record<AdjustmentType, Ctl[]>> = {
  brightness: [{ key: "value", label: "raster.adjust.p_brightness", min: -100, max: 100, step: 1, digits: 0 }],
  contrast: [{ key: "value", label: "raster.adjust.p_contrast", min: -100, max: 100, step: 1, digits: 0 }],
  exposure: [{ key: "ev", label: "raster.adjust.p_ev", min: -5, max: 5, step: 0.05, digits: 2, unit: " IL" }],
  saturation: [{ key: "value", label: "raster.adjust.p_saturation", min: -100, max: 100, step: 1, digits: 0 }],
  hsl: [
    { key: "hue", label: "raster.adjust.p_hue", min: -180, max: 180, step: 1, digits: 0, unit: "°" },
    { key: "saturation", label: "raster.adjust.p_saturation", min: -100, max: 100, step: 1, digits: 0 },
    { key: "lightness", label: "raster.adjust.p_lightness", min: -100, max: 100, step: 1, digits: 0 },
  ],
  "white-balance": [
    { key: "temperature", label: "raster.adjust.p_temperature", min: -100, max: 100, step: 1, digits: 0 },
    { key: "tint", label: "raster.adjust.p_tint", min: -100, max: 100, step: 1, digits: 0 },
  ],
  threshold: [{ key: "level", label: "raster.adjust.p_level", min: 0, max: 255, step: 1, digits: 0 }],
  posterize: [{ key: "levels", label: "raster.adjust.p_levels_count", min: 2, max: 32, step: 1, digits: 0 }],
  blur: [{ key: "radius", label: "raster.adjust.p_radius", min: 0, max: 100, step: 0.5, digits: 1, unit: " px" }],
  sharpen: [{ key: "amount", label: "raster.adjust.p_amount", min: 0, max: 300, step: 1, digits: 0, unit: " %" }],
  noise: [{ key: "amount", label: "raster.adjust.p_noise_amount", min: 0, max: 100, step: 1, digits: 0 }],
  levels: [
    { key: "inBlack", label: "raster.adjust.p_in_black", min: 0, max: 254, step: 1, digits: 0 },
    { key: "gamma", label: "raster.adjust.p_gamma", min: 0.1, max: 9.99, step: 0.01, digits: 2 },
    { key: "inWhite", label: "raster.adjust.p_in_white", min: 1, max: 255, step: 1, digits: 0 },
    { key: "outBlack", label: "raster.adjust.p_out_black", min: 0, max: 255, step: 1, digits: 0 },
    { key: "outWhite", label: "raster.adjust.p_out_white", min: 0, max: 255, step: 1, digits: 0 },
  ],
};

/** Garde les valeurs cohérentes (niveaux : noir < blanc). */
function constrain(type: AdjustmentType, v: Vals, changed: string[]): Vals {
  if (type !== "levels") return v;
  const out = { ...v };
  const b = numOf(out, "inBlack", 0);
  const w = numOf(out, "inWhite", 255);
  if (b >= w) {
    if (changed.includes("inBlack")) out.inBlack = Math.max(0, w - 1);
    else out.inWhite = Math.min(255, b + 1);
  }
  return out;
}

const CHANNELS = ["rgb", "r", "g", "b"] as const;
const CHANNEL_KEY: Record<string, MessageKey> = {
  rgb: "raster.adjust.channel_rgb",
  r: "raster.adjust.channel_r",
  g: "raster.adjust.channel_g",
  b: "raster.adjust.channel_b",
};
const CHANNEL_COLOR: Record<string, string> = {
  rgb: "var(--el-text)",
  r: "var(--el-danger)",
  g: "var(--el-success)",
  b: "var(--el-primary)",
};

// ------------------------------------------------------------------------------------------------------------
// Histogramme du composite situé sous le calque de réglage (échantillonné ≤ 1 Mpx)
// ------------------------------------------------------------------------------------------------------------

/** 4 histogrammes de 256 cases à la suite : R, V, B, luminance. `null` si annulé. */
async function sampleHistogram(
  session: RasterSession,
  until: number,
  signal: { aborted: boolean },
): Promise<Float64Array | null> {
  const W = session.doc.width;
  const H = session.doc.height;
  const hist = new Float64Array(1024);
  const add = (p: Pixmap) => {
    const d = p.data;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3]! === 0) continue;
      const r = d[i]!;
      const g = d[i + 1]!;
      const b = d[i + 2]!;
      hist[r]!++;
      hist[256 + g]!++;
      hist[512 + b]!++;
      hist[768 + Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)]!++;
    }
  };
  if (until <= 0) return hist;
  if (W * H <= 1_000_000) {
    add(session.compose({ x: 0, y: 0, w: W, h: H }, { until }));
    return hist;
  }
  // Blocs de 16×16 répartis sur le document (≈ 2000 blocs ≈ 0,5 Mpx), traités par tranches.
  const B = 16;
  const target = Math.min(2000, Math.ceil((W * H) / (B * B)));
  const nx = clamp(Math.round(Math.sqrt((target * W) / H)), 1, Math.ceil(W / B));
  const ny = clamp(Math.ceil(target / nx), 1, Math.ceil(H / B));
  let done = 0;
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      if (signal.aborted) return null;
      const bx = clamp(Math.floor(((i + 0.5) * W) / nx - B / 2), 0, Math.max(0, W - B));
      const by = clamp(Math.floor(((j + 0.5) * H) / ny - B / 2), 0, Math.max(0, H - B));
      add(session.compose({ x: bx, y: by, w: Math.min(B, W), h: Math.min(B, H) }, { until }));
      if (++done % 150 === 0) await nextTask();
    }
  return signal.aborted ? null : hist;
}

function histPath(hist: Float64Array | null, channel: string, height: number): string {
  if (!hist) return "";
  const base = channel === "r" ? 0 : channel === "g" ? 256 : channel === "b" ? 512 : 768;
  let max = 0;
  for (let i = 0; i < 256; i++) max = Math.max(max, hist[base + i]!);
  if (max <= 0) return "";
  let d = `M0 ${height}`;
  for (let i = 0; i < 256; i++) d += ` L${i} ${roundTo(height - (hist[base + i]! / max) * height, 1)}`;
  return `${d} L255 ${height} Z`;
}

// ------------------------------------------------------------------------------------------------------------
// Éditeur de niveaux : histogramme + 3 poignées (noir, tons moyens, blanc)
// ------------------------------------------------------------------------------------------------------------

type LevelHandle = "black" | "mid" | "white";

function LevelsEditor({
  values,
  hist,
  onLive,
  onEnd,
  t,
}: {
  values: Vals;
  hist: Float64Array | null;
  onLive: (patch: Vals, changed: string[]) => void;
  onEnd: () => void;
  t: Translate;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const drag = useRef<LevelHandle | null>(null);
  const inB = numOf(values, "inBlack", 0);
  const inW = numOf(values, "inWhite", 255);
  const gamma = numOf(values, "gamma", 1);
  const channel = String(values.channel ?? "rgb");
  const midX = inB + (inW - inB) * Math.pow(0.5, gamma);

  const xOf = (e: { clientX: number }) => {
    const r = ref.current!.getBoundingClientRect();
    return ((e.clientX - r.left) / (r.width || 276)) * 276 - 10;
  };
  const move = (h: LevelHandle, x: number) => {
    if (h === "black") onLive({ inBlack: clamp(Math.round(x), 0, inW - 1) }, ["inBlack"]);
    else if (h === "white") onLive({ inWhite: clamp(Math.round(x), inB + 1, 255) }, ["inWhite"]);
    else {
      const tt = clamp((x - inB) / (inW - inB), 0.01, 0.99);
      onLive({ gamma: roundTo(clamp(Math.log(tt) / Math.log(0.5), 0.1, 9.99), 2) }, ["gamma"]);
    }
  };
  const key = (h: LevelHandle) => (e: ReactKeyboardEvent) => {
    const k = e.key;
    if (k !== "ArrowLeft" && k !== "ArrowRight" && k !== "ArrowUp" && k !== "ArrowDown") return;
    e.preventDefault();
    const dir = k === "ArrowRight" || k === "ArrowUp" ? 1 : -1;
    const n = e.shiftKey ? 10 : 1;
    if (h === "black") onLive({ inBlack: clamp(inB + dir * n, 0, inW - 1) }, ["inBlack"]);
    else if (h === "white") onLive({ inWhite: clamp(inW + dir * n, inB + 1, 255) }, ["inWhite"]);
    else onLive({ gamma: roundTo(clamp(gamma * Math.pow(e.shiftKey ? 1.1 : 1.02, -dir), 0.1, 9.99), 2) }, ["gamma"]);
  };
  const handle = (h: LevelHandle, x: number, label: string, now: number, min: number, max: number, text: string) => (
    <g
      key={h}
      className={`ra-handle ra-handle--${h}`}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={now}
      aria-valuetext={text}
      transform={`translate(${x} 0)`}
      onPointerDown={(e) => {
        e.preventDefault();
        drag.current = h;
        ref.current?.setPointerCapture?.(e.pointerId);
        (e.currentTarget as unknown as HTMLElement).focus?.();
      }}
      onKeyDown={key(h)}
    >
      <polygon points="0,64 -7,78 7,78" />
      <rect x="-10" y="60" width="20" height="24" fill="transparent" />
    </g>
  );
  return (
    <svg
      ref={ref}
      className="ra-levels"
      viewBox="-10 0 276 84"
      role="group"
      aria-label={t("raster.adjust.levels_label")}
      onPointerMove={(e) => drag.current && move(drag.current, xOf(e))}
      onPointerUp={() => {
        if (drag.current) {
          drag.current = null;
          onEnd();
        }
      }}
      onPointerCancel={() => {
        if (drag.current) {
          drag.current = null;
          onEnd();
        }
      }}
      onKeyUp={onEnd}
    >
      <rect className="ra-levels__bg" x="0" y="0" width="256" height="62" />
      <path
        className="ra-levels__hist"
        d={histPath(hist, channel, 60)}
        style={{ fill: CHANNEL_COLOR[channel] ?? CHANNEL_COLOR.rgb }}
      />
      <line className="ra-levels__axis" x1="0" y1="62" x2="256" y2="62" />
      {handle("black", inB, t("raster.adjust.levels_black"), inB, 0, 254, String(inB))}
      {handle("mid", midX, t("raster.adjust.levels_mid"), gamma, 0.1, 9.99, `gamma ${roundTo(gamma, 2)}`)}
      {handle("white", inW, t("raster.adjust.levels_white"), inW, 1, 255, String(inW))}
    </svg>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Éditeur de courbes : clic = ajouter, glisser, Suppr / double-clic = retirer, flèches = déplacer
// ------------------------------------------------------------------------------------------------------------

const MARGIN = 10;

function toPairs(flat: number[]): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i + 1 < flat.length; i += 2)
    pts.push([clamp(Math.round(flat[i]!), 0, 255), clamp(Math.round(flat[i + 1]!), 0, 255)]);
  pts.sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && last[0] === p[0]) last[1] = p[1];
    else out.push([p[0], p[1]]);
  }
  return out.length >= 2
    ? out
    : [
        [0, 0],
        [255, 255],
      ];
}
const flatten = (pts: Array<[number, number]>) => pts.flatMap((p) => p);

function CurvesEditor({
  points,
  channel,
  hist,
  onLive,
  onEnd,
  t,
}: {
  points: number[];
  channel: string;
  hist: Float64Array | null;
  onLive: (pts: number[]) => void;
  onEnd: () => void;
  t: Translate;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const drag = useRef<number | null>(null);
  const focusIdx = useRef<number | null>(null);
  const pts = useMemo(() => toPairs(points), [points]);
  const ptsRef = useRef(pts);
  ptsRef.current = pts;

  useEffect(() => {
    if (focusIdx.current === null) return;
    ref.current?.querySelector<SVGElement>(`[data-idx="${focusIdx.current}"]`)?.focus();
    focusIdx.current = null;
  });

  const local = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = ref.current!.getBoundingClientRect();
    const span = 256 + MARGIN * 2;
    const vx = ((e.clientX - r.left) / (r.width || span)) * span - MARGIN;
    const vy = ((e.clientY - r.top) / (r.height || span)) * span - MARGIN;
    return [clamp(Math.round(vx), 0, 255), clamp(Math.round(255 - vy), 0, 255)];
  };
  const set = (next: Array<[number, number]>) => {
    ptsRef.current = next;
    onLive(flatten(next));
  };
  const moveTo = (idx: number, x: number, y: number) => {
    const cur = ptsRef.current;
    const lo = idx === 0 ? 0 : cur[idx - 1]![0] + 1;
    const hi = idx === cur.length - 1 ? 255 : cur[idx + 1]![0] - 1;
    const next = cur.map((p) => [p[0], p[1]] as [number, number]);
    next[idx] = [clamp(x, lo, Math.max(lo, hi)), clamp(y, 0, 255)];
    set(next);
  };
  const remove = (idx: number) => {
    const cur = ptsRef.current;
    if (cur.length <= 2 || idx === 0 || idx === cur.length - 1) return;
    focusIdx.current = idx - 1;
    set(cur.filter((_, i) => i !== idx));
    onEnd();
  };

  const lut = useMemo(() => buildCurveLut(pts), [pts]);
  let curve = "";
  for (let x = 0; x < 256; x++) curve += `${x ? " L" : "M"}${x} ${255 - lut[x]!}`;
  const color = CHANNEL_COLOR[channel] ?? CHANNEL_COLOR.rgb;
  const span = 256 + MARGIN * 2;

  return (
    <svg
      ref={ref}
      className="ra-curves"
      viewBox={`${-MARGIN} ${-MARGIN} ${span} ${span}`}
      role="group"
      aria-label={t("raster.adjust.curves_label")}
      onPointerMove={(e) => {
        if (drag.current === null) return;
        const [x, y] = local(e);
        moveTo(drag.current, x, y);
      }}
      onPointerUp={() => {
        if (drag.current !== null) {
          drag.current = null;
          onEnd();
        }
      }}
      onPointerCancel={() => {
        if (drag.current !== null) {
          drag.current = null;
          onEnd();
        }
      }}
      onKeyUp={onEnd}
    >
      <rect
        className="ra-curves__bg"
        x="0"
        y="0"
        width="256"
        height="256"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          const [x, y] = local(e);
          const cur = ptsRef.current;
          let idx = cur.findIndex((p) => Math.hypot(p[0] - x, p[1] - y) <= 8);
          if (idx < 0) idx = cur.findIndex((p) => p[0] === x);
          if (idx < 0) {
            const next = [...cur.map((p) => [p[0], p[1]] as [number, number]), [x, y] as [number, number]].sort(
              (a, b) => a[0] - b[0],
            );
            idx = next.findIndex((p) => p[0] === x);
            set(next);
          }
          drag.current = idx;
          ref.current?.setPointerCapture?.(e.pointerId);
          focusIdx.current = idx;
        }}
      />
      {[64, 128, 192].map((g) => (
        <g key={g} className="ra-curves__grid" aria-hidden="true">
          <line x1={g} y1="0" x2={g} y2="256" />
          <line x1="0" y1={g} x2="256" y2={g} />
        </g>
      ))}
      <path className="ra-curves__hist" d={histPath(hist, channel, 255)} aria-hidden="true" />
      <line className="ra-curves__diag" x1="0" y1="255" x2="255" y2="0" aria-hidden="true" />
      <path className="ra-curves__line" d={curve} style={{ stroke: color }} aria-hidden="true" />
      {pts.map((p, i) => (
        <g
          key={i}
          data-idx={i}
          className="ra-curves__pt"
          role="slider"
          tabIndex={0}
          aria-label={t("raster.adjust.curves_point", { n: i + 1, total: pts.length })}
          aria-valuemin={0}
          aria-valuemax={255}
          aria-valuenow={p[1]}
          aria-valuetext={t("raster.adjust.curves_point_value", { x: p[0], y: p[1] })}
          transform={`translate(${p[0]} ${255 - p[1]})`}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            drag.current = i;
            ref.current?.setPointerCapture?.(e.pointerId);
            (e.currentTarget as unknown as HTMLElement).focus?.();
          }}
          onDoubleClick={() => remove(i)}
          onKeyDown={(e) => {
            if (e.key === "Delete" || e.key === "Backspace") {
              e.preventDefault();
              remove(i);
              return;
            }
            const step = e.shiftKey ? 10 : 1;
            const d: Record<string, [number, number]> = {
              ArrowLeft: [-step, 0],
              ArrowRight: [step, 0],
              ArrowUp: [0, step],
              ArrowDown: [0, -step],
            };
            const m = d[e.key];
            if (!m) return;
            e.preventDefault();
            const cur = ptsRef.current[i]!;
            moveTo(i, cur[0] + m[0], cur[1] + m[1]);
          }}
        >
          <circle r="9" fill="transparent" />
          <circle r="4.5" className="ra-curves__dot" style={{ stroke: color }} />
        </g>
      ))}
    </svg>
  );
}

// ------------------------------------------------------------------------------------------------------------
// Panneau
// ------------------------------------------------------------------------------------------------------------

interface Info {
  created: boolean;
  /** Entrées d'historique empilées par ce panneau. */
  mine: number;
  /** Position de l'historique juste après la dernière de ses entrées. */
  last: number;
  original: AdjustmentParams | null;
  done: boolean;
}

export default function AdjustPanel({
  initialType,
  layerId,
  onClose,
}: {
  initialType?: AdjustmentType;
  layerId?: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const host = useRasterHost();
  const { session } = host;
  useSessionVersion(session, ["structure"]);

  const [id, setId] = useState<string | undefined>();
  const [adj, setAdj] = useState<AdjustmentParams>(() => ({
    type: initialType ?? "brightness",
    values: cloneAdj({ type: "brightness", values: DEFAULTS[initialType ?? "brightness"] }).values,
  }));
  const [previewOn, setPreviewOn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [hist, setHist] = useState<Float64Array | null>(null);
  const adjRef = useRef(adj);
  const committedRef = useRef(adj);
  const infoRef = useRef<Info | null>(null);
  const selfRef = useRef(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  const idRef = useRef<string | undefined>(undefined);
  idRef.current = id;
  const previewRef = useRef(true);
  previewRef.current = previewOn;

  /** Modifie le calque sans historique (aperçu). */
  const silent = (patch: Partial<RasterLayer>) => {
    const lid = idRef.current;
    if (!lid || !session.layer(lid)) return;
    selfRef.current = true;
    try {
      session.doc = { ...session.doc, layers: session.doc.layers.map((l) => (l.id === lid ? { ...l, ...patch } : l)) };
      session.emit({ kind: "structure" });
      session.emit({ kind: "pixels", area: undefined });
    } finally {
      selfRef.current = false;
    }
  };
  const typeLabel = (type: AdjustmentType) => t(typeKey(type));

  // Création (ou ouverture) du calque de réglage — une seule fois, même en mode strict.
  useEffect(() => {
    if (infoRef.current) return;
    if (layerId) {
      const l = session.layer(layerId);
      if (l?.kind !== "adjustment" || !l.adjustment) {
        host.notify(t("raster.adjust.err_missing_layer"));
        onClose?.();
        return;
      }
      const cur = cloneAdj(l.adjustment);
      infoRef.current = {
        created: false,
        mine: 0,
        last: session.history.position,
        original: cloneAdj(l.adjustment),
        done: false,
      };
      adjRef.current = cur;
      committedRef.current = cur;
      setAdj(cur);
      setId(layerId);
      return;
    }
    const type = initialType ?? "brightness";
    const first: AdjustmentParams = { type, values: cloneAdj({ type, values: DEFAULTS[type] }).values };
    try {
      selfRef.current = true;
      const layer = session.addAdjustment(first, typeLabel(type));
      infoRef.current = { created: true, mine: 1, last: session.history.position, original: null, done: false };
      adjRef.current = first;
      committedRef.current = first;
      setAdj(first);
      setId(layer.id);
    } catch (e) {
      host.notify((e as Error).message);
      onClose?.();
    } finally {
      selfRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (id) selectRef.current?.focus();
  }, [id]);

  /** Valide l'état courant : UNE entrée d'historique pour tout le geste. */
  const commit = () => {
    const lid = idRef.current;
    const info = infoRef.current;
    if (!lid || !info || info.done || !session.layer(lid)) return;
    const cur = adjRef.current;
    const base = committedRef.current;
    if (sameJson(cur, base)) return;
    silent({ adjustment: base });
    selfRef.current = true;
    try {
      session.setAdjustment(lid, cur);
    } finally {
      selfRef.current = false;
    }
    committedRef.current = cur;
    info.mine++;
    info.last = session.history.position;
  };

  const setLive = (patch: Vals, changed: string[] = Object.keys(patch)) => {
    const cur = adjRef.current;
    const next: AdjustmentParams = {
      type: cur.type,
      values: constrain(cur.type, { ...cur.values, ...patch }, changed),
    };
    adjRef.current = next;
    setAdj(next);
    silent({ adjustment: next });
  };

  const replaceAdjustment = (next: AdjustmentParams, rename: boolean) => {
    const lid = idRef.current;
    const info = infoRef.current;
    if (!lid || !info) return;
    commit();
    const layer = session.layer(lid);
    if (!layer) return;
    const old = adjRef.current;
    const auto = layer.name === typeLabel(old.type) || layer.name === old.type;
    adjRef.current = next;
    setAdj(next);
    selfRef.current = true;
    try {
      session.updateLayer(
        lid,
        { adjustment: next, ...(rename && auto ? { name: typeLabel(next.type) } : {}) },
        "Réglage",
      );
    } finally {
      selfRef.current = false;
    }
    committedRef.current = next;
    info.mine++;
    info.last = session.history.position;
  };

  const restoreVisible = () => {
    if (!previewRef.current) {
      previewRef.current = true;
      silent({ visible: true });
    }
  };

  // Aperçu libéré et dernier geste validé si le panneau est fermé par l'hôte.
  useEffect(
    () => () => {
      if (!infoRef.current || infoRef.current.done) return;
      commit();
      restoreVisible();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Histogramme (niveaux et courbes) : composite SOUS le calque de réglage, recalculé hors gestes propres.
  const type = adj.type;
  useEffect(() => {
    if (!id || (type !== "levels" && type !== "curves")) return;
    let token = { aborted: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      token.aborted = true;
      token = { aborted: false };
      const mine = token;
      const lid = idRef.current;
      if (!lid) return;
      sampleHistogram(session, session.indexOf(lid), mine)
        .then((h) => !mine.aborted && h && setHist(h))
        .catch(() => undefined);
    };
    timer = setTimeout(run, 0);
    const off = session.subscribe((e) => {
      if (selfRef.current || e.kind === "selection") return;
      clearTimeout(timer);
      timer = setTimeout(run, 300);
    });
    return () => {
      off();
      clearTimeout(timer);
      token.aborted = true;
    };
  }, [id, type, session]);

  if (!id) return null;
  const layer = session.layer(id);
  if (!layer) {
    return (
      <section className="ra-panel" aria-label={t("raster.adjust.title")}>
        <p className="ra-note" role="status">
          {t("raster.adjust.err_missing_layer")}
        </p>
        <div className="ra-foot">
          <button type="button" className="eb eb--sm eb--outline" onClick={() => onClose?.()}>
            {t("common.close")}
          </button>
        </div>
      </section>
    );
  }

  const values = adj.values;
  const channel = String(values.channel ?? "rgb");

  const keep = () => {
    commit();
    restoreVisible();
    if (infoRef.current) infoRef.current.done = true;
    onClose?.();
  };

  const cancel = () => {
    const info = infoRef.current!;
    restoreVisible();
    silent({ adjustment: committedRef.current }); // abandonne le geste en cours
    const h = session.history;
    if (info.mine > 0 && h.position === info.last) {
      for (let i = 0; i < info.mine; i++) h.undo();
    } else if (info.created) {
      session.deleteLayer(id);
    } else if (info.original && !sameJson(committedRef.current, info.original)) {
      session.setAdjustment(id, info.original);
    }
    info.done = true;
    onClose?.();
  };

  const applyToPixels = async () => {
    commit();
    const cur = cloneAdj(adjRef.current);
    let target: RasterLayer | undefined;
    for (let i = session.indexOf(id) - 1; i >= 0; i--) {
      const l = session.doc.layers[i]!;
      if (l.kind === "raster") {
        target = l;
        break;
      }
    }
    if (!target) return host.notify(t("raster.adjust.err_no_target"));
    if (target.locked) return host.notify(t("raster.adjust.err_locked", { name: target.name }));
    const targetId = target.id;
    const label = t("raster.adjust.apply_label", { type: typeLabel(cur.type) });
    const src = session.gridOf(targetId).toPixmap();
    setBusy(true);
    let out: Pixmap | undefined;
    try {
      out = await host.runJob(label, (job) =>
        runPixelOp(
          "adjust",
          src,
          { type: cur.type, values: cur.values },
          { onProgress: job.progress, signal: job.signal },
        ),
      );
    } finally {
      setBusy(false);
    }
    if (!out) return; // annulé ou en erreur (déjà notifié) : le calque de réglage reste en place
    const adjLayer = session.layer(id);
    const tgt = session.layer(targetId);
    if (!adjLayer || !tgt || tgt.locked) return host.notify(t("raster.adjust.err_missing_layer"));
    restoreVisible();
    const off = tgt.offset ?? { x: 0, y: 0 };
    const mk = session.masks.get(id);
    const maskPix =
      mk && adjLayer.maskEnabled !== false
        ? mk.readRect({ x: off.x, y: off.y, w: src.width, h: src.height })
        : undefined;
    const mixed = mixPixmaps(
      src,
      out,
      mixOptionsFor(session, tgt, { opacity: adjLayer.opacity, ...(maskPix ? { mask: maskPix } : {}) }),
    );
    selfRef.current = true;
    try {
      session.history.group(label, () => {
        bakeIntoLayer(session, targetId, label, mixed);
        session.deleteLayer(id);
      });
    } finally {
      selfRef.current = false;
    }
    session.pixelsChanged(undefined);
    if (infoRef.current) infoRef.current.done = true;
    host.notify(t("raster.adjust.applied", { name: tgt.name }));
    onClose?.();
  };

  const ctls = CTLS[type] ?? [];
  return (
    <section className="ra-panel" aria-label={t("raster.adjust.title")} onPointerUp={commit} onKeyUp={commit}>
      <h2 className="ra-title">{t("raster.adjust.title")}</h2>
      <div className="ra-field">
        <label htmlFor="ra-type">{t("raster.adjust.type_label")}</label>
        <select
          id="ra-type"
          ref={selectRef}
          value={type}
          disabled={busy}
          onChange={(e) => {
            const nt = e.target.value as AdjustmentType;
            replaceAdjustment({ type: nt, values: cloneAdj({ type: nt, values: DEFAULTS[nt] }).values }, true);
          }}
        >
          {ADJUSTMENT_TYPES.map((k) => (
            <option key={k} value={k}>
              {typeLabel(k)}
            </option>
          ))}
        </select>
      </div>

      {(type === "levels" || type === "curves") && (
        <div className="ra-field">
          <label htmlFor="ra-channel">{t("raster.adjust.channel_label")}</label>
          <select
            id="ra-channel"
            value={channel}
            disabled={busy}
            onChange={(e) => (setLive({ channel: e.target.value }), commit())}
          >
            {CHANNELS.map((c) => (
              <option key={c} value={c}>
                {t(CHANNEL_KEY[c]!)}
              </option>
            ))}
          </select>
        </div>
      )}

      {type === "levels" && <LevelsEditor values={values} hist={hist} onLive={setLive} onEnd={commit} t={t} />}
      {type === "curves" && (
        <>
          <CurvesEditor
            points={Array.isArray(values.points) ? (values.points as number[]) : [0, 0, 255, 255]}
            channel={channel}
            hist={hist}
            onLive={(pts) => setLive({ points: pts })}
            onEnd={commit}
            t={t}
          />
          <p className="ra-hint">{t("raster.adjust.curves_hint")}</p>
        </>
      )}

      {ctls.map((c) => (
        <SliderField
          key={c.key}
          label={t(c.label)}
          value={numOf(values, c.key, numOf(DEFAULTS[type], c.key, 0))}
          min={c.min}
          max={c.max}
          step={c.step}
          digits={c.digits}
          {...(c.unit ? { unit: c.unit } : {})}
          disabled={busy}
          onLive={(v) => setLive({ [c.key]: v }, [c.key])}
          onEnd={commit}
        />
      ))}
      {type === "noise" && (
        <label className="ra-check">
          <input
            type="checkbox"
            checked={numOf(values, "monochrome", 0) > 0}
            disabled={busy}
            onChange={(e) => (setLive({ monochrome: e.target.checked ? 1 : 0 }), commit())}
          />
          {t("raster.adjust.p_monochrome")}
        </label>
      )}

      <div className="ra-row">
        <button
          type="button"
          className="eb eb--sm eb--outline"
          aria-pressed={!previewOn}
          disabled={busy}
          onClick={() => {
            const next = !previewOn;
            previewRef.current = next;
            setPreviewOn(next);
            silent({ visible: next });
          }}
        >
          {previewOn ? t("raster.adjust.preview_hide") : t("raster.adjust.preview_show")}
        </button>
        <button
          type="button"
          className="eb eb--sm eb--outline"
          disabled={busy}
          onClick={() => {
            const def = cloneAdj({ type, values: DEFAULTS[type] }).values;
            setLive(def, Object.keys(def));
            commit();
          }}
        >
          {t("common.reset")}
        </button>
      </div>

      {busy && (
        <p className="ra-note" role="status">
          {t("raster.adjust.applying")}
        </p>
      )}
      <div className="ra-foot">
        <button type="button" className="eb eb--sm eb--outline" disabled={busy} onClick={cancel}>
          {t("common.cancel")}
        </button>
        <button type="button" className="eb eb--sm eb--outline" disabled={busy} onClick={() => void applyToPixels()}>
          {t("raster.adjust.apply_pixels")}
        </button>
        <button type="button" className="eb eb--sm eb--primary" disabled={busy} onClick={keep}>
          {t("raster.adjust.keep")}
        </button>
      </div>
    </section>
  );
}
