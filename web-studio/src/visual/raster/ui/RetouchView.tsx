/**
 * Elium Retouche — vue principale. Charge la session raster depuis le visuel (assets chiffrés), branche le canevas,
 * les outils, les panneaux et les dialogues, et fige les pixels dans le store `visuals` (autosave débouncé + avant
 * chaque écriture). Aucune donnée ne quitte l'appareil.
 */
import {
  BoxSelect,
  Brush,
  Circle,
  Crop,
  Droplet,
  Eraser,
  Hand,
  Lasso,
  MousePointer2,
  Pentagon,
  PaintBucket,
  Pipette,
  Shapes,
  Sparkles,
  Stamp,
  Type,
  Wand2,
  ZoomIn,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../../i18n";
import { announce } from "../../../ui/announce";
import { IconButton } from "../../ui/fields";
import { TopBar, type TopBarProps } from "../../ui/Toolbar";
import type { VisualDoc } from "../../model/doc";
import type { VisualStore } from "../../useVisualStore";
import type { RasterSession } from "../engine/session";
import { JobAborted } from "../engine/pixmap";
import { RASTER_LIMITS, RasterLimitError, type AdjustmentType } from "../model/doc";
import { selectAll, invertSelection } from "../model/selection";
import { makeRasterThumb } from "../io/thumb";
import { loadSession, snapshotSession, SnapshotCache } from "../io/persist";
import type { MetadataSummary } from "../io/metadata";
import { flip } from "../tools/geometry";
import AdjustPanel from "./AdjustPanel";
import DocumentTools from "./DocumentTools";
import FilterDialog, { type FilterId } from "./FilterDialog";
import ImageSizeDialog, { TransformMenu } from "./ImageSizeDialog";
import OcrDialog from "./OcrDialog";
import RasterCanvas, { type RasterCanvasHandle } from "./RasterCanvas";
import RasterExportDialog from "./RasterExportDialog";
import RasterHistoryPanel from "./RasterHistoryPanel";
import RasterLayersPanel from "./RasterLayersPanel";
import RasterSelectionPanel from "./RasterSelectionPanel";
import { RasterHostContext, useSessionVersion, type JobHandle, type RasterHost } from "./host";
import { DEFAULT_TOOL_OPTIONS, RASTER_TOOLS, TOOL_KEYS, type RasterTool, type ToolOptions } from "./toolTypes";
import "../raster.css";

const TOOL_ICON: Record<RasterTool, React.ReactNode> = {
  move: <MousePointer2 size={18} />,
  marquee: <BoxSelect size={18} />,
  ellipse: <Circle size={18} />,
  lasso: <Lasso size={18} />,
  polygon: <Pentagon size={18} />,
  wand: <Wand2 size={18} />,
  crop: <Crop size={18} />,
  eyedropper: <Pipette size={18} />,
  brush: <Brush size={18} />,
  eraser: <Eraser size={18} />,
  clone: <Stamp size={18} />,
  heal: <Sparkles size={18} />,
  gradient: <Droplet size={18} />,
  bucket: <PaintBucket size={18} />,
  text: <Type size={18} />,
  shape: <Shapes size={18} />,
  hand: <Hand size={18} />,
  zoom: <ZoomIn size={18} />,
};
const TOOL_KEY_OF: Partial<Record<RasterTool, string>> = Object.fromEntries(
  Object.entries(TOOL_KEYS).flatMap(([k, ts]) => ts.map((t) => [t, k.toUpperCase()])),
);

const FILTERS: FilterId[] = [
  "gaussianBlur",
  "directionalBlur",
  "sharpen",
  "unsharpMask",
  "noise",
  "denoise",
  "pixelate",
  "vignette",
];
const ADJUSTMENTS: AdjustmentType[] = [
  "exposure",
  "brightness",
  "contrast",
  "levels",
  "curves",
  "hsl",
  "saturation",
  "white-balance",
  "threshold",
  "posterize",
];

type SideTab = "layers" | "adjust" | "selection" | "history";
const SIDE_TABS: SideTab[] = ["layers", "adjust", "selection", "history"];

const toHex = (c: [number, number, number]) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string): [number, number, number] => {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const mib = (n: number) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);

export interface RetouchViewProps {
  store: VisualStore;
  title: string;
  /** Props de la barre supérieure fournies par le shell (nom, onglets, enregistrement, Drive…). */
  bar: Pick<TopBarProps, "onRename" | "onHome" | "tabs" | "extra" | "onShortcuts"> & { banner?: React.ReactNode };
  /** Métadonnées de la photo ouverte (jamais enregistrées dans le document) : pour l'affichage à l'export. */
  openedMeta?: { meta: MetadataSummary; exif?: Uint8Array };
  /** Le shell demande la vignette à l'enregistrement : on lui fournit le générateur (mis en cache par version). */
  /** Session fournie par le shell (nouvelle retouche / image ouverte) : consommée au montage. */
  handoff?: React.MutableRefObject<{ session: RasterSession; cache?: SnapshotCache } | null>;
  registerThumb?: (fn: (() => Promise<{ bytes: Uint8Array; mime: string } | undefined>) | null) => void;
}

export default function RetouchView({ store, title, bar, openedMeta, registerThumb, handoff }: RetouchViewProps) {
  const { t } = useI18n();
  const [session, setSession] = useState<RasterSession | null>(null);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [missing, setMissing] = useState<string[]>([]);
  const cache = useRef(new SnapshotCache());
  const docRef = useRef(store.doc);
  docRef.current = store.doc;

  // --- Chargement unique de la session depuis le visuel ------------------------------------------------------
  const fresh = useRef(false);
  useEffect(() => {
    let off = false;
    const given = handoff?.current;
    if (given) {
      fresh.current = true;
      if (given.cache) cache.current = given.cache;
      setSession(given.session);
      return;
    }
    loadSession(store.doc, store.readAsset).then(
      (r) => {
        if (off) return;
        cache.current = r.cache;
        setMissing(r.missing);
        setSession(r.session);
      },
      (e) => !off && setLoadError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (loadError)
    return (
      <div className="vs-fatal" role="alert">
        <h2>{t("raster.view.load_error")}</h2>
        <p>{loadError}</p>
        <button type="button" className="eb eb--sm eb--primary" onClick={bar.onHome}>
          {t("visual.home")}
        </button>
      </div>
    );
  if (!session) return <div className="vs-fatal">{t("raster.view.loading")}</div>;
  return (
    <Editor
      session={session}
      store={store}
      title={title}
      bar={bar}
      openedMeta={openedMeta}
      registerThumb={registerThumb}
      missing={missing}
      cache={cache.current}
      docRef={docRef}
      fresh={fresh.current}
    />
  );
}

function Editor({
  session,
  store,
  title,
  bar,
  openedMeta,
  registerThumb,
  missing,
  cache,
  docRef,
  fresh,
}: RetouchViewProps & {
  session: RasterSession;
  missing: string[];
  cache: SnapshotCache;
  docRef: React.MutableRefObject<VisualDoc>;
  fresh: boolean;
}) {
  const { t, tn } = useI18n();
  useSessionVersion(session);
  const [tool, setToolState] = useState<RasterTool>("brush");
  const [options, setOptions] = useState<ToolOptions>(DEFAULT_TOOL_OPTIONS);
  const [fg, setFg] = useState<[number, number, number]>([0, 0, 0]);
  const [bg, setBg] = useState<[number, number, number]>([255, 255, 255]);
  const [editTarget, setEditTarget] = useState<"layer" | "mask">("layer");
  const [side, setSide] = useState<SideTab>("layers");
  const [adjust, setAdjust] = useState<{ type?: AdjustmentType; layerId?: string } | null>(null);
  const [filter, setFilter] = useState<FilterId | null>(null);
  const [dialog, setDialog] = useState<null | "export" | "image" | "canvas" | "ocr" | "document" | "shortcuts">(null);
  const [menu, setMenu] = useState<null | "image" | "filters">(null);
  const [zoom, setZoom] = useState(1);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [cacheBytes, setCacheBytes] = useState(0);
  const [cropActive, setCropActive] = useState(false);
  const [message, setMessage] = useState("");
  const [job, setJob] = useState<{ label: string; ratio: number; ctl: { aborted: boolean } } | null>(null);
  const canvas = useRef<RasterCanvasHandle>(null);
  const root = useRef<HTMLDivElement>(null);

  const notify = useCallback((m: string) => {
    setMessage(m);
    announce(m);
    window.setTimeout(() => setMessage((c) => (c === m ? "" : c)), 6000);
  }, []);

  const setTool = useCallback((next: RasterTool) => setToolState(next), []);

  // --- Persistance : instantané des pixels → assets + document (débouncé, et avant chaque écriture du store) ------
  const lastSnap = useRef(fresh ? -1 : 0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const snapshot = useCallback((): Promise<{ doc: VisualDoc; changed: boolean } | undefined> => {
    const run = async () => {
      const v = session.version;
      const sel = selectionVersion.current;
      void sel;
      if (v === lastSnap.current && docRef.current.mode === "retouch" && docRef.current.raster)
        return { doc: docRef.current, changed: false };
      const doc = await snapshotSession(session, cache, store.putAssetBytes, undefined, docRef.current);
      lastSnap.current = v;
      // Même contenu (un geste annulé puis rétabli, un événement de vue…) : on ne republie pas un nouvel objet, sinon
      // le document repasse « modifié » alors que rien n'a changé.
      if (JSON.stringify(doc) === JSON.stringify(docRef.current)) return { doc: docRef.current, changed: false };
      store.setQuiet(() => doc);
      docRef.current = doc;
      return { doc, changed: true };
    };
    const next = chain.current.then(run, run);
    chain.current = next.catch(() => undefined);
    return next;
  }, [session, cache, store, docRef]);
  const selectionVersion = useRef(0);

  useEffect(() => {
    if (fresh) void snapshot().catch(() => undefined); // nouvelle retouche / image ouverte : on fige tout de suite les pixels
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    store.setBeforeFlush(snapshot); // jamais remis à null : la fermeture de l'éditeur écrit encore une dernière fois
  }, [store, snapshot]);

  useEffect(() => {
    let cached: { v: number; r: { bytes: Uint8Array; mime: string } | undefined } | null = null;
    registerThumb?.(async () => {
      if (cached && cached.v === session.version) return cached.r;
      const v = session.version;
      const r = await makeRasterThumb(session);
      cached = { v, r };
      return r;
    });
  }, [session, registerThumb]);

  useEffect(() => {
    let timer = 0;
    const off = session.subscribe((e) => {
      if (e.kind === "selection") return;
      window.clearTimeout(timer);
      timer = window.setTimeout(
        () =>
          void snapshot().catch((err) =>
            notify(t("raster.view.save_failed", { error: String(err instanceof Error ? err.message : err) })),
          ),
        800,
      );
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [session, snapshot, notify, t]);

  const persistNow = useCallback(async () => {
    await snapshot();
    await store.flush();
  }, [snapshot, store]);

  // --- Opérations longues ------------------------------------------------------------------------------------------
  const runJob = useCallback(
    async <T,>(label: string, fn: (j: JobHandle) => Promise<T>): Promise<T | undefined> => {
      const ctl = { aborted: false };
      setJob({ label, ratio: 0, ctl });
      try {
        return await fn({ signal: ctl, progress: (r) => setJob((j) => (j && j.ctl === ctl ? { ...j, ratio: r } : j)) });
      } catch (e) {
        if (e instanceof JobAborted || ctl.aborted) notify(t("raster.view.job_cancelled"));
        else if (e instanceof RasterLimitError) notify(e.message);
        else notify(t("raster.view.job_failed", { error: e instanceof Error ? e.message : String(e) }));
        return undefined;
      } finally {
        setJob(null);
      }
    },
    [notify, t],
  );

  const host: RasterHost = useMemo(
    () => ({
      session,
      notify,
      runJob,
      fg,
      bg,
      setFg,
      setBg,
      visibleRect: () => canvas.current?.visibleRect() ?? { x: 0, y: 0, w: session.doc.width, h: session.doc.height },
      editTarget,
      setEditTarget,
      openAdjust: (type, layerId) => {
        setAdjust({ type, layerId });
        setSide("adjust");
      },
      persistNow,
    }),
    [session, notify, runJob, fg, bg, editTarget, persistNow],
  );

  // --- Mémoire ------------------------------------------------------------------------------------------------------------
  const memBytes = session.memoryBytes();
  const memRatio = Math.min(1, memBytes / RASTER_LIMITS.maxDocBytes);
  const heap = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  const heapRatio = heap ? heap.usedJSHeapSize / heap.jsHeapSizeLimit : 0;
  const tight = memRatio > 0.8 || heapRatio > 0.85;

  // --- Clavier -------------------------------------------------------------------------------------------------------------
  const onKeyDown = (e: React.KeyboardEvent) => {
    const el = e.target as HTMLElement;
    if (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === "z") {
      e.preventDefault();
      if (e.shiftKey) session.history.redo();
      else session.history.undo();
    } else if (mod && k === "y") {
      e.preventDefault();
      session.history.redo();
    } else if (mod && k === "s") {
      e.preventDefault();
      void persistNow();
    } else if (mod && k === "a") {
      e.preventDefault();
      session.setSelection(selectAll(session.doc.width, session.doc.height), "Tout sélectionner");
    } else if (mod && k === "d") {
      e.preventDefault();
      session.setSelection(undefined, "Désélectionner");
    } else if (mod && k === "i" && e.shiftKey) {
      e.preventDefault();
      if (session.selection) session.setSelection(invertSelection(session.selection), "Inverser la sélection");
    } else if (mod && k === "j") {
      e.preventDefault();
      session.duplicateLayer(session.doc.activeLayerId);
    } else if (mod && k === "0") {
      e.preventDefault();
      canvas.current?.fit();
    } else if (mod && k === "1") {
      e.preventDefault();
      canvas.current?.zoomTo(1);
    } else if (!mod && !e.altKey && TOOL_KEYS[k]) {
      const list = TOOL_KEYS[k]!;
      const i = list.indexOf(tool);
      setTool(list[(i + 1) % list.length]!);
    } else if (!mod && k === "x") {
      setFg(bg);
      setBg(fg);
    } else if (!mod && k === "d") {
      setFg([0, 0, 0]);
      setBg([255, 255, 255]);
    } else if (!mod && (k === "[" || k === "]")) {
      setOptions((o) => ({
        ...o,
        brush: {
          ...o.brush,
          size: Math.max(1, Math.min(1000, Math.round(o.brush.size * (k === "]" ? 1.25 : 0.8)) + (k === "]" ? 1 : -1))),
        },
      }));
    } else if (!mod && (k === "+" || k === "=")) canvas.current?.zoomBy(1.25);
    else if (!mod && k === "-") canvas.current?.zoomBy(0.8);
    else if (k === "?" || k === "f1") setDialog("shortcuts");
    else if (k === "delete" && session.selection) {
      // Supprimer = effacer la sélection du calque actif (transparent).
      void import("../tools/fill").then(({ fillSelection }) => {
        const id = session.doc.activeLayerId;
        const l = session.layer(id);
        if (l?.kind === "raster" && !l.locked) fillSelection(session, id, bg, 1, "Remplir avec l'arrière-plan");
      });
    }
  };

  // Les menus se ferment au clic ailleurs.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);

  const o = options;
  const setBrush = (p: Partial<ToolOptions["brush"]>) => setOptions((x) => ({ ...x, brush: { ...x.brush, ...p } }));
  const num = (
    label: string,
    value: number,
    set: (v: number) => void,
    min: number,
    max: number,
    step = 1,
    unit = "",
  ) => (
    <label className="rv-opt">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => set(Number(e.target.value))} />
      <output>
        {Math.round(value * 100) / 100}
        {unit}
      </output>
    </label>
  );

  const brushy = tool === "brush" || tool === "eraser" || tool === "clone" || tool === "heal";

  return (
    <RasterHostContext.Provider value={host}>
      <div className="vs-root rv-root" ref={root} onKeyDown={onKeyDown}>
        <TopBar
          title={title}
          onRename={bar.onRename}
          onHome={bar.onHome}
          tabs={bar.tabs}
          saveState={store.saveState}
          onSave={() => void persistNow()}
          canUndo={session.history.canUndo}
          canRedo={session.history.canRedo}
          onUndo={() => session.history.undo()}
          onRedo={() => session.history.redo()}
          zoom={zoom}
          onZoomIn={() => canvas.current?.zoomBy(1.25)}
          onZoomOut={() => canvas.current?.zoomBy(0.8)}
          onZoomFit={() => canvas.current?.fit()}
          onZoom100={() => canvas.current?.zoomTo(1)}
          grid={false}
          onGrid={() => undefined}
          rulers={false}
          onRulers={() => undefined}
          snap={false}
          onSnap={() => undefined}
          hideAids
          onShortcuts={() => setDialog("shortcuts")}
          onExport={() => setDialog("export")}
          extra={bar.extra}
        />
        {bar.banner}
        {missing.length > 0 && (
          <div className="vs-banner" role="alert">
            {t("raster.view.missing_layers", { names: missing.join(", ") })}
          </div>
        )}
        {tight && (
          <div className="vs-banner" role="alert">
            <span>{t("raster.view.memory_tight")}</span>
            <button type="button" className="eb eb--sm eb--primary" onClick={() => session.flatten()}>
              {t("raster.view.flatten")}
            </button>
            <button type="button" className="eb eb--sm eb--outline" onClick={() => setDialog("image")}>
              {t("raster.view.reduce")}
            </button>
          </div>
        )}

        {/* Barre d'options contextuelle + menus d'actions */}
        <div className="rv-options" role="toolbar" aria-label={t("raster.view.options")}>
          <div className="rv-menu" onPointerDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="eb eb--sm eb--ghost"
              aria-haspopup="menu"
              aria-expanded={menu === "image"}
              onClick={() => setMenu(menu === "image" ? null : "image")}
            >
              {t("raster.view.menu_image")}
            </button>
            {menu === "image" && (
              <div className="rv-menu__list" role="menu">
                <button type="button" role="menuitem" onClick={() => (setDialog("image"), setMenu(null))}>
                  {t("raster.view.image_size")}
                </button>
                <button type="button" role="menuitem" onClick={() => (setDialog("canvas"), setMenu(null))}>
                  {t("raster.view.canvas_size")}
                </button>
                <TransformMenu onClose={() => setMenu(null)} />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => (flip(session, "horizontal"), setMenu(null))}
                  hidden
                >
                  {t("raster.view.flip")}
                </button>
                <button type="button" role="menuitem" onClick={() => (setDialog("document"), setMenu(null))}>
                  {t("raster.view.document_tools")}
                </button>
                <button type="button" role="menuitem" onClick={() => (setDialog("ocr"), setMenu(null))}>
                  {t("raster.view.ocr")}
                </button>
              </div>
            )}
          </div>
          <div className="rv-menu" onPointerDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="eb eb--sm eb--ghost"
              aria-haspopup="menu"
              aria-expanded={menu === "filters"}
              onClick={() => setMenu(menu === "filters" ? null : "filters")}
            >
              {t("raster.view.menu_filters")}
            </button>
            {menu === "filters" && (
              <div className="rv-menu__list" role="menu">
                {FILTERS.map((f) => (
                  <button key={f} type="button" role="menuitem" onClick={() => (setFilter(f), setMenu(null))}>
                    {t(`raster.view.filter.${f}` as never)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <span className="rv-sep" aria-hidden="true" />
          <strong className="rv-tool-name">{t(`raster.view.tool.${tool}` as never)}</strong>
          {brushy && (
            <>
              {num(t("raster.view.size"), o.brush.size, (v) => setBrush({ size: v }), 1, 500, 1, " px")}
              {tool !== "heal" &&
                num(
                  t("raster.view.hardness"),
                  Math.round(o.brush.hardness * 100),
                  (v) => setBrush({ hardness: v / 100 }),
                  0,
                  100,
                  1,
                  " %",
                )}
              {tool !== "heal" &&
                num(
                  t("raster.view.opacity"),
                  Math.round(o.brush.opacity * 100),
                  (v) => setBrush({ opacity: v / 100 }),
                  1,
                  100,
                  1,
                  " %",
                )}
              {tool !== "heal" &&
                num(
                  t("raster.view.flow"),
                  Math.round(o.brush.flow * 100),
                  (v) => setBrush({ flow: v / 100 }),
                  1,
                  100,
                  1,
                  " %",
                )}
            </>
          )}
          {tool === "clone" && <span className="rv-hint">{t("raster.view.clone_hint")}</span>}
          {(tool === "marquee" || tool === "ellipse" || tool === "lasso" || tool === "polygon" || tool === "wand") && (
            <label className="rv-opt">
              <span>{t("raster.view.sel_mode")}</span>
              <select
                value={o.selectionMode}
                onChange={(e) =>
                  setOptions((x) => ({ ...x, selectionMode: e.target.value as ToolOptions["selectionMode"] }))
                }
              >
                {(["replace", "add", "subtract", "intersect"] as const).map((m) => (
                  <option key={m} value={m}>
                    {t(`raster.view.sel.${m}` as never)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {tool === "wand" && (
            <>
              {num(
                t("raster.view.tolerance"),
                o.wandTolerance,
                (v) => setOptions((x) => ({ ...x, wandTolerance: v })),
                0,
                255,
              )}
              <label className="rv-opt rv-opt--check">
                <input
                  type="checkbox"
                  checked={o.wandContiguous}
                  onChange={(e) => setOptions((x) => ({ ...x, wandContiguous: e.target.checked }))}
                />{" "}
                {t("raster.view.contiguous")}
              </label>
            </>
          )}
          {tool === "bucket" && (
            <>
              {num(
                t("raster.view.tolerance"),
                o.bucketTolerance,
                (v) => setOptions((x) => ({ ...x, bucketTolerance: v })),
                0,
                255,
              )}
              <label className="rv-opt rv-opt--check">
                <input
                  type="checkbox"
                  checked={o.bucketContiguous}
                  onChange={(e) => setOptions((x) => ({ ...x, bucketContiguous: e.target.checked }))}
                />{" "}
                {t("raster.view.contiguous")}
              </label>
            </>
          )}
          {tool === "gradient" && (
            <label className="rv-opt">
              <span>{t("raster.view.gradient_type")}</span>
              <select
                value={o.gradientType}
                onChange={(e) => setOptions((x) => ({ ...x, gradientType: e.target.value as "linear" | "radial" }))}
              >
                <option value="linear">{t("raster.view.linear")}</option>
                <option value="radial">{t("raster.view.radial")}</option>
              </select>
            </label>
          )}
          {tool === "shape" && (
            <>
              <label className="rv-opt">
                <span>{t("raster.view.shape")}</span>
                <select
                  value={o.shape.kind}
                  onChange={(e) =>
                    setOptions((x) => ({
                      ...x,
                      shape: { ...x.shape, kind: e.target.value as ToolOptions["shape"]["kind"] },
                    }))
                  }
                >
                  {(["rect", "ellipse", "line", "arrow", "highlight"] as const).map((k) => (
                    <option key={k} value={k}>
                      {t(`raster.view.shape_${k}` as never)}
                    </option>
                  ))}
                </select>
              </label>
              {num(
                t("raster.view.stroke"),
                o.shape.stroke,
                (v) => setOptions((x) => ({ ...x, shape: { ...x.shape, stroke: v } })),
                1,
                60,
                1,
                " px",
              )}
            </>
          )}
          {tool === "text" && (
            <>
              {num(
                t("raster.view.size"),
                o.text.size,
                (v) => setOptions((x) => ({ ...x, text: { ...x.text, size: v } })),
                8,
                400,
                1,
                " px",
              )}
              <label className="rv-opt rv-opt--check">
                <input
                  type="checkbox"
                  checked={o.text.bold}
                  onChange={(e) => setOptions((x) => ({ ...x, text: { ...x.text, bold: e.target.checked } }))}
                />{" "}
                {t("raster.view.bold")}
              </label>
              <label className="rv-opt rv-opt--check">
                <input
                  type="checkbox"
                  checked={o.text.italic}
                  onChange={(e) => setOptions((x) => ({ ...x, text: { ...x.text, italic: e.target.checked } }))}
                />{" "}
                {t("raster.view.italic")}
              </label>
            </>
          )}
          {tool === "crop" && (
            <>
              <label className="rv-opt">
                <span>{t("raster.view.ratio")}</span>
                <select
                  value={o.cropRatio}
                  onChange={(e) => setOptions((x) => ({ ...x, cropRatio: Number(e.target.value) }))}
                >
                  <option value={0}>{t("raster.view.ratio_free")}</option>
                  <option value={1}>1:1</option>
                  <option value={4 / 3}>4:3</option>
                  <option value={3 / 2}>3:2</option>
                  <option value={16 / 9}>16:9</option>
                  <option value={210 / 297}>A4</option>
                </select>
              </label>
              <button
                type="button"
                className="eb eb--sm eb--primary"
                disabled={!cropActive}
                onClick={() => canvas.current?.applyCrop()}
              >
                {t("raster.view.crop_apply")}
              </button>
              <button type="button" className="eb eb--sm eb--outline" onClick={() => canvas.current?.cancelCrop()}>
                {t("raster.view.crop_cancel")}
              </button>
            </>
          )}
          {tool === "polygon" && (
            <button type="button" className="eb eb--sm eb--outline" onClick={() => canvas.current?.closePolygon()}>
              {t("raster.view.close_polygon")}
            </button>
          )}
          {(tool === "eyedropper" || tool === "wand" || tool === "bucket" || tool === "clone") && (
            <label className="rv-opt rv-opt--check">
              <input
                type="checkbox"
                checked={o.sampleAll}
                onChange={(e) => setOptions((x) => ({ ...x, sampleAll: e.target.checked }))}
              />{" "}
              {t("raster.view.sample_all")}
            </label>
          )}
          <span className="rv-grow" />
          <label className="rv-color">
            <span className="vs-sr">{t("raster.view.fg")}</span>
            <input
              type="color"
              value={toHex(fg)}
              onChange={(e) => setFg(fromHex(e.target.value))}
              aria-label={t("raster.view.fg")}
            />
          </label>
          <button
            type="button"
            className="vs-ib"
            aria-label={t("raster.view.swap")}
            title={`${t("raster.view.swap")} (X)`}
            onClick={() => (setFg(bg), setBg(fg))}
          >
            ⇄
          </button>
          <label className="rv-color">
            <span className="vs-sr">{t("raster.view.bg")}</span>
            <input
              type="color"
              value={toHex(bg)}
              onChange={(e) => setBg(fromHex(e.target.value))}
              aria-label={t("raster.view.bg")}
            />
          </label>
          {editTarget === "mask" && <span className="rv-badge">{t("raster.view.editing_mask")}</span>}
        </div>

        <div className="vs-body">
          <div className="vs-rail" role="toolbar" aria-label={t("raster.view.tools")} aria-orientation="vertical">
            {RASTER_TOOLS.map((id) => (
              <IconButton
                key={id}
                label={t(`raster.view.tool.${id}` as never)}
                shortcut={TOOL_KEY_OF[id]}
                active={tool === id}
                onClick={() => setTool(id)}
              >
                {TOOL_ICON[id]}
              </IconButton>
            ))}
          </div>
          <div className="vs-center">
            <RasterCanvas
              ref={canvas}
              session={session}
              tool={tool}
              options={options}
              fg={fg}
              bg={bg}
              setFg={setFg}
              setBg={setBg}
              editTarget={editTarget}
              notify={notify}
              onZoom={setZoom}
              onCursor={setCursor}
              onCropActive={setCropActive}
              onCacheBytes={setCacheBytes}
            />
            <div className="vs-status" role="status">
              <span>{t("visual.status.size", { w: session.doc.width, h: session.doc.height, unit: "px" })}</span>
              <span>{Math.round(zoom * 100)} %</span>
              <span>{t("raster.view.dpi", { n: session.doc.dpi })}</span>
              {cursor && <span>{t("visual.status.cursor", { x: cursor.x, y: cursor.y })}</span>}
              {session.selection && <span>{t("raster.view.has_selection")}</span>}
              <span className="vs-status__grow" />
              {message && <span className="vs-status__warn">{message}</span>}
              <span className="rv-mem" title={t("raster.view.memory_hint", { limit: mib(RASTER_LIMITS.maxDocBytes) })}>
                {t("raster.view.memory", { size: mib(memBytes + cacheBytes) })}
                <meter
                  min={0}
                  max={1}
                  low={0.6}
                  high={0.8}
                  optimum={0}
                  value={Math.max(memRatio, heapRatio)}
                  aria-label={t("raster.view.memory_gauge")}
                />
              </span>
              <span>{tn("raster.view.layers_count", session.doc.layers.length)}</span>
            </div>
          </div>
          <aside className="vs-side" aria-label={t("visual.panels")}>
            <div className="vs-side__tabs" role="tablist" aria-label={t("visual.panels")}>
              {SIDE_TABS.map((p) => (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  id={`rv-tab-${p}`}
                  aria-selected={side === p}
                  aria-controls={`rv-panel-${p}`}
                  className={side === p ? "is-on" : ""}
                  onClick={() => setSide(p)}
                  onKeyDown={(e) => {
                    const i = SIDE_TABS.indexOf(p);
                    const next =
                      e.key === "ArrowRight"
                        ? SIDE_TABS[(i + 1) % SIDE_TABS.length]
                        : e.key === "ArrowLeft"
                          ? SIDE_TABS[(i + SIDE_TABS.length - 1) % SIDE_TABS.length]
                          : undefined;
                    if (next) {
                      e.preventDefault();
                      setSide(next);
                      root.current?.querySelector<HTMLElement>(`#rv-tab-${next}`)?.focus();
                    }
                  }}
                >
                  {t(`raster.view.panel.${p}` as never)}
                </button>
              ))}
            </div>
            <div className="vs-side__body" role="tabpanel" id={`rv-panel-${side}`} aria-labelledby={`rv-tab-${side}`}>
              {side === "layers" && <RasterLayersPanel />}
              {side === "history" && <RasterHistoryPanel />}
              {side === "selection" && <RasterSelectionPanel />}
              {side === "adjust" &&
                (adjust ? (
                  <AdjustPanel
                    key={`${adjust.layerId ?? "new"}-${adjust.type ?? ""}`}
                    initialType={adjust.type}
                    layerId={adjust.layerId}
                    onClose={() => setAdjust(null)}
                  />
                ) : (
                  <div className="rv-adjust-list">
                    <p>{t("raster.view.adjust_intro")}</p>
                    {ADJUSTMENTS.map((a) => (
                      <button
                        key={a}
                        type="button"
                        className="eb eb--sm eb--outline"
                        onClick={() => setAdjust({ type: a })}
                      >
                        {t(`raster.view.adj.${a.replace("-", "_")}` as never)}
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          </aside>
        </div>

        {filter && <FilterDialog filter={filter} onClose={() => setFilter(null)} />}
        {dialog === "export" && (
          <RasterExportDialog
            title={title}
            sourceMeta={openedMeta?.meta}
            exif={openedMeta?.exif}
            onClose={() => setDialog(null)}
          />
        )}
        {dialog === "image" && <ImageSizeDialog mode="image" onClose={() => setDialog(null)} />}
        {dialog === "canvas" && <ImageSizeDialog mode="canvas" onClose={() => setDialog(null)} />}
        {dialog === "ocr" && <OcrDialog onClose={() => setDialog(null)} />}
        {dialog === "document" && <DocumentTools onClose={() => setDialog(null)} />}
        {dialog === "shortcuts" && (
          <div className="vs-modal-back" onMouseDown={(e) => e.target === e.currentTarget && setDialog(null)}>
            <div
              className="vs-modal"
              role="dialog"
              aria-modal="true"
              aria-label={t("raster.view.shortcuts_title")}
              onKeyDown={(e) => e.key === "Escape" && setDialog(null)}
            >
              <h2>{t("raster.view.shortcuts_title")}</h2>
              <ul className="rv-shortcuts">
                {RASTER_TOOLS.map((id) => (
                  <li key={id}>
                    <kbd>{TOOL_KEY_OF[id] ?? "—"}</kbd> {t(`raster.view.tool.${id}` as never)}
                  </li>
                ))}
                {(
                  [
                    "undo",
                    "redo",
                    "select_all",
                    "deselect",
                    "invert",
                    "duplicate",
                    "swap",
                    "brush_size",
                    "zoom",
                    "fit",
                    "pan",
                    "alt_source",
                  ] as const
                ).map((k) => (
                  <li key={k}>{t(`raster.view.sc.${k}` as never)}</li>
                ))}
              </ul>
              <div className="vs-modal__foot">
                <button type="button" className="eb eb--sm eb--primary" autoFocus onClick={() => setDialog(null)}>
                  {t("common.close")}
                </button>
              </div>
            </div>
          </div>
        )}
        {job && (
          <div className="vs-modal-back" role="presentation">
            <div className="vs-modal rv-job" role="alertdialog" aria-modal="true" aria-label={job.label}>
              <h2>{job.label}</h2>
              <progress max={1} value={job.ratio} aria-label={job.label} />
              <div className="vs-modal__foot">
                <button
                  type="button"
                  className="eb eb--sm eb--outline"
                  autoFocus
                  onClick={() => (job.ctl.aborted = true)}
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </RasterHostContext.Provider>
  );
}
