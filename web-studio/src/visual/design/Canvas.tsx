/**
 * Canevas d'Elium Studio : scène DOM/SVG d'une page, zoom/pan par transformation CSS (les coordonnées du
 * modèle ne sont jamais recalculées), sélection, déplacement avec guides magnétiques, redimensionnement aux
 * 8 poignées, rotation (aimantée à 15° avec Maj), cadre de sélection, outils de dessin, règles et grille.
 *
 * Le canevas ne modifie jamais le document lui-même : il demande des changements à son hôte (`update`).
 * Un geste continu = un `begin()` (point d'historique) puis des mises à jour « silencieuses » : une seule
 * entrée d'annulation. Les mises à jour de pointeur sont regroupées par image (requestAnimationFrame).
 */
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { marqueeHits, selectionAfterClick, expandGroups } from "../../canvas-kit/selection";
import { resizeRect, rotationFromPointer, normalizeRect, type HandleMode, type Rect } from "../../canvas-kit/geometry";
import { snapRect, type SnapGuide } from "../../canvas-kit/snap";
import type { ShapeKind } from "../../canvas-kit/shapes";
import { useI18n } from "../../i18n";
import { artboardPx, bleedPx } from "../model/units";
import {
  newChart,
  newEllipse,
  newRect,
  newShape,
  newTable,
  newText,
  type VisualDoc,
  type VisualPage,
} from "../model/doc";
import type { VisualNode } from "../model/nodes";
import { patchNodes, refreshGroups, scaleNodes } from "../model/ops";
import { NodeView, type AssetUrlFn } from "./NodeView";
import { Rulers } from "./Rulers";
import TextEditor from "./TextEditor";
import {
  HANDLES,
  clampZoom,
  fitView,
  handleCursor,
  handleLocal,
  resizeNodeRect,
  screenToPage,
  selectionBounds,
  zoomAt,
  type View,
} from "./viewport";

export type Tool = "select" | "hand" | "text" | "rect" | "ellipse" | "line" | "shape" | "image" | "table" | "chart";
const DRAW_TOOLS: Tool[] = ["text", "rect", "ellipse", "line", "shape", "table", "chart"];

export interface CanvasHandle {
  fit(): void;
  zoomTo(zoom: number): void;
  zoomBy(factor: number): void;
}

export interface CanvasProps {
  doc: VisualDoc;
  page: VisualPage;
  selection: string[];
  onSelect(ids: string[]): void;
  tool: Tool;
  onTool(tool: Tool): void;
  shapeKind: ShapeKind;
  showGrid: boolean;
  showRulers: boolean;
  snapOn: boolean;
  assetUrl: AssetUrlFn;
  /** Point d'historique (début d'un geste). */
  begin(): void;
  /** Applique un changement ; `quiet` = sans nouvelle entrée d'historique (suite d'un geste). */
  update(fn: (d: VisualDoc) => VisualDoc, quiet: boolean): void;
  /** Ajoute un nœud (et le sélectionne ; `edit` ouvre l'édition de texte). */
  insert(node: VisualNode, edit?: boolean): void;
  editingId?: string;
  onEdit(id?: string): void;
  cropId?: string;
  onPickImage(nodeId: string): void;
  onDropFiles(files: File[], at: { x: number; y: number }): void;
  onZoom(zoom: number): void;
  onCursor(p: { x: number; y: number } | null): void;
}

const GRID = 20;
const DRAG_THRESHOLD = 3;

type Gesture =
  | { kind: "pan"; sx: number; sy: number; view: View }
  | {
      kind: "move";
      start: { x: number; y: number };
      ids: string[];
      origin: Map<string, { x: number; y: number }>;
      box: Rect;
      others: Rect[];
      moved: boolean;
      sx: number;
      sy: number;
    }
  | {
      kind: "resize";
      mode: HandleMode;
      start: { x: number; y: number };
      ids: string[];
      rect: Rect;
      rotation: number;
      multi: boolean;
      began: boolean;
    }
  | { kind: "rotate"; id: string; center: { x: number; y: number }; began: boolean }
  | { kind: "marquee"; start: { x: number; y: number }; base: string[] }
  | { kind: "draw"; tool: Tool; start: { x: number; y: number } }
  | {
      kind: "crop";
      id: string;
      start: { x: number; y: number };
      crop: { x: number; y: number; w: number; h: number };
      began: boolean;
    };

const Canvas = forwardRef<CanvasHandle, CanvasProps>(function Canvas(props, ref) {
  const { t } = useI18n();
  const { doc, page, selection, tool } = props;
  const area = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const [view, setView] = useState<View>({ zoom: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [guides, setGuides] = useState<SnapGuide[]>([]);
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [drawRect, setDrawRect] = useState<Rect | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const gesture = useRef<Gesture | null>(null);
  const fitted = useRef(false);
  const propsRef = useRef(props);
  propsRef.current = props;

  const pageSize = useMemo(() => artboardPx(doc.artboard), [doc.artboard]);
  const bleed = bleedPx(doc.artboard);
  const pageSizeRef = useRef(pageSize);
  pageSizeRef.current = pageSize;

  // --- Taille de la zone + ajustement initial ----------------------------------------------------
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const next = { w: Math.max(100, r.width), h: Math.max(100, r.height) };
      setSize(next);
      if (!fitted.current && r.width > 0) {
        fitted.current = true;
        const v = fitView(next, pageSizeRef.current);
        setView(v);
        propsRef.current.onZoom(v.zoom);
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const applyView = useCallback((v: View) => {
    setView(v);
    propsRef.current.onZoom(v.zoom);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      fit: () => applyView(fitView(size, pageSizeRef.current)),
      zoomTo: (z) => applyView(zoomAt(viewRef.current, z, { x: size.w / 2, y: size.h / 2 }, true)),
      zoomBy: (f) => applyView(zoomAt(viewRef.current, f, { x: size.w / 2, y: size.h / 2 })),
    }),
    [size, applyView],
  );

  // Changement de format de la page : recadre la vue.
  const sizeKey = `${pageSize.w}x${pageSize.h}`;
  const lastSizeKey = useRef(sizeKey);
  useEffect(() => {
    if (lastSizeKey.current === sizeKey) return;
    lastSizeKey.current = sizeKey;
    applyView(fitView(size, pageSize));
  }, [sizeKey, size, pageSize, applyView]);

  // Barre d'espace maintenue = main temporaire.
  useEffect(() => {
    const isField = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
    };
    const down = (e: KeyboardEvent) => {
      if (e.code === "Space" && !isField(e)) {
        setSpaceDown(true);
        if (area.current?.contains(document.activeElement) || document.activeElement === document.body)
          e.preventDefault();
      }
    };
    const up = (e: KeyboardEvent) => e.code === "Space" && setSpaceDown(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  const assetById = useMemo(() => new Map(doc.assets.map((a) => [a.id, a])), [doc.assets]);
  const layers = page.layers;
  const byId = useMemo(() => new Map(layers.map((n) => [n.id, n])), [layers]);
  const selNodes = useMemo(
    () => selection.map((id) => byId.get(id)).filter((n): n is VisualNode => !!n && n.type !== "group"),
    [selection, byId],
  );

  /** Position du pointeur dans le repère de la page. */
  const pagePoint = (e: { clientX: number; clientY: number }) => {
    const r = area.current!.getBoundingClientRect();
    return screenToPage(viewRef.current, e.clientX - r.left, e.clientY - r.top);
  };

  // --- Mises à jour regroupées par image ---------------------------------------------------------
  const raf = useRef(0);
  const pending = useRef<PointerEvent | null>(null);
  const flushMove = useRef<(e: PointerEvent) => void>(() => undefined);

  const onPointerDown = (e: React.PointerEvent) => {
    const p = propsRef.current;
    if (e.button === 2) return;
    area.current?.focus({ preventScroll: true });
    const target = e.target as HTMLElement;
    const pt = pagePoint(e);
    const panning = tool === "hand" || spaceDown || e.button === 1;
    if (panning) {
      gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, view: viewRef.current };
      area.current!.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    if (p.editingId) {
      if (target.closest(".vs-node--editing")) return; // clic dans l'éditeur de texte : comportement natif
      p.onEdit(undefined);
    }
    area.current!.setPointerCapture(e.pointerId);

    // Poignées de la sélection.
    const handle = target.closest<HTMLElement>("[data-handle]")?.dataset.handle;
    if (handle && selNodes.length) {
      const ids = selNodes.map((n) => n.id);
      if (handle === "rotate") {
        const n = selNodes[0]!;
        gesture.current = { kind: "rotate", id: n.id, center: { x: n.x + n.w / 2, y: n.y + n.h / 2 }, began: false };
      } else if (selNodes.length === 1) {
        const n = selNodes[0]!;
        gesture.current = {
          kind: "resize",
          mode: handle as HandleMode,
          start: pt,
          ids,
          rect: { x: n.x, y: n.y, w: n.w, h: n.h },
          rotation: n.rotation,
          multi: false,
          began: false,
        };
      } else {
        const b = selectionBounds(selNodes)!;
        gesture.current = {
          kind: "resize",
          mode: handle as HandleMode,
          start: pt,
          ids,
          rect: b,
          rotation: 0,
          multi: true,
          began: false,
        };
      }
      e.preventDefault();
      return;
    }

    // Recadrage d'image : le glisser déplace l'image dans son cadre.
    if (p.cropId) {
      const n = byId.get(p.cropId);
      if (n?.type === "image" && n.crop && target.closest(`[data-node-id="${n.id}"]`)) {
        gesture.current = { kind: "crop", id: n.id, start: pt, crop: n.crop, began: false };
        e.preventDefault();
        return;
      }
    }

    // Outils de dessin.
    if (DRAW_TOOLS.includes(tool)) {
      gesture.current = { kind: "draw", tool, start: pt };
      setDrawRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      e.preventDefault();
      return;
    }

    // Sélection / déplacement.
    const nodeEl = target.closest<HTMLElement>("[data-node-id]");
    const node = nodeEl ? byId.get(nodeEl.dataset.nodeId!) : undefined;
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    if (node && !node.locked && node.type !== "group") {
      const next = selectionAfterClick(layers, selection, node.id, additive);
      if (next.join() !== selection.join()) p.onSelect(next);
      if (!additive || next.includes(node.id)) {
        const ids = expandGroups(layers, next);
        const movers = ids.map((id) => byId.get(id)).filter((n): n is VisualNode => !!n && !n.locked);
        const box = selectionBounds(movers);
        if (box) {
          const moverIds = new Set(ids);
          gesture.current = {
            kind: "move",
            start: pt,
            ids,
            origin: new Map(movers.map((n) => [n.id, { x: n.x, y: n.y }])),
            box,
            others: layers
              .filter((n) => n.visible && n.type !== "group" && !moverIds.has(n.id))
              .map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h })),
            moved: false,
            sx: e.clientX,
            sy: e.clientY,
          };
        }
      }
      e.preventDefault();
      return;
    }
    // Fond : cadre de sélection.
    gesture.current = { kind: "marquee", start: pt, base: additive ? selection : [] };
    if (!additive && selection.length) p.onSelect([]);
    setMarquee({ x: pt.x, y: pt.y, w: 0, h: 0 });
  };

  flushMove.current = (e: PointerEvent) => {
    const g = gesture.current;
    const p = propsRef.current;
    if (!g) return;
    const pt = pagePoint(e);
    const zoom = viewRef.current.zoom;
    switch (g.kind) {
      case "pan":
        setView({ ...g.view, x: g.view.x + (e.clientX - g.sx), y: g.view.y + (e.clientY - g.sy) });
        break;
      case "move": {
        if (!g.moved) {
          if (Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < DRAG_THRESHOLD) return;
          g.moved = true;
          p.begin();
        }
        let dx = pt.x - g.start.x;
        let dy = pt.y - g.start.y;
        if (e.shiftKey) {
          if (Math.abs(dx) > Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        let gl: SnapGuide[] = [];
        if (p.snapOn && !e.altKey) {
          const s = snapRect(
            { x: g.box.x + dx, y: g.box.y + dy, w: g.box.w, h: g.box.h },
            {
              threshold: 6 / zoom,
              frame: { x: 0, y: 0, w: pageSizeRef.current.w, h: pageSizeRef.current.h },
              others: g.others,
              grid: p.showGrid ? GRID : 0,
            },
          );
          dx = s.x - g.box.x;
          dy = s.y - g.box.y;
          gl = s.guides;
        }
        setGuides(gl);
        const patches: Record<string, Partial<VisualNode>> = {};
        for (const [id, o] of g.origin)
          patches[id] = { x: Math.round((o.x + dx) * 100) / 100, y: Math.round((o.y + dy) * 100) / 100 };
        p.update((d) => refreshGroups(patchNodes(d, p.page.id, patches), p.page.id), true);
        break;
      }
      case "resize": {
        if (!g.began) {
          g.began = true;
          p.begin();
        }
        const dx = pt.x - g.start.x;
        const dy = pt.y - g.start.y;
        if (!g.multi) {
          const r = resizeNodeRect(g.rect, g.rotation, g.mode, dx, dy, e.shiftKey);
          const id = g.ids[0]!;
          p.update((d) => patchNodes(d, p.page.id, { [id]: { x: r.x, y: r.y, w: r.w, h: r.h } }), true);
        } else {
          const huge = { minX: -1e9, minY: -1e9, maxX: 1e9, maxY: 1e9, minSize: 4 };
          const to = resizeRect(g.rect, g.mode, dx, dy, e.shiftKey, huge, (v) => Math.round(v * 100) / 100);
          p.update((d) => refreshGroups(scaleNodes(d, p.page.id, g.ids, g.rect, to), p.page.id), true);
        }
        break;
      }
      case "rotate": {
        if (!g.began) {
          g.began = true;
          p.begin();
        }
        const rot = rotationFromPointer(g.center.x, g.center.y, pt.x, pt.y, e.shiftKey, 15);
        p.update((d) => patchNodes(d, p.page.id, { [g.id]: { rotation: rot } }), true);
        break;
      }
      case "marquee": {
        const r = normalizeRect({ x: g.start.x, y: g.start.y, w: pt.x - g.start.x, h: pt.y - g.start.y });
        setMarquee(r);
        const hits = marqueeHits(
          p.page.layers.filter((n) => n.visible && !n.locked && n.type !== "group"),
          r,
        );
        const next = [...new Set([...g.base, ...hits])];
        if (next.join() !== p.selection.join()) p.onSelect(next);
        break;
      }
      case "draw":
        setDrawRect(normalizeRect({ x: g.start.x, y: g.start.y, w: pt.x - g.start.x, h: pt.y - g.start.y }));
        break;
      case "crop": {
        const n = p.page.layers.find((x) => x.id === g.id);
        if (!n || n.type !== "image") return;
        if (!g.began) {
          g.began = true;
          p.begin();
        }
        const c = g.crop;
        const nx = Math.min(1 - c.w, Math.max(0, c.x - ((pt.x - g.start.x) / n.w) * c.w));
        const ny = Math.min(1 - c.h, Math.max(0, c.y - ((pt.y - g.start.y) / n.h) * c.h));
        p.update((d) => patchNodes(d, p.page.id, { [g.id]: { crop: { ...c, x: nx, y: ny } } }), true);
        break;
      }
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const native = e.nativeEvent;
    if (!gesture.current) {
      const pt = pagePoint(e);
      propsRef.current.onCursor({ x: Math.round(pt.x), y: Math.round(pt.y) });
      return;
    }
    pending.current = native;
    if (!raf.current)
      raf.current = requestAnimationFrame(() => {
        raf.current = 0;
        const ev = pending.current;
        pending.current = null;
        if (ev) flushMove.current(ev);
      });
  };

  const endGesture = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g) return;
    if (raf.current) {
      cancelAnimationFrame(raf.current);
      raf.current = 0;
    }
    if (pending.current) {
      flushMove.current(pending.current);
      pending.current = null;
    }
    gesture.current = null;
    setGuides([]);
    setMarquee(null);
    setDrawRect(null);
    const p = propsRef.current;
    if (area.current?.hasPointerCapture(e.pointerId)) area.current.releasePointerCapture(e.pointerId);
    if (g.kind === "draw") {
      const pt = pagePoint(e);
      const r = normalizeRect({ x: g.start.x, y: g.start.y, w: pt.x - g.start.x, h: pt.y - g.start.y });
      const click = r.w < 6 && r.h < 6;
      const dflt: Record<string, [number, number]> = {
        text: [360, 90],
        rect: [220, 150],
        ellipse: [180, 180],
        line: [260, 6],
        shape: [180, 180],
      };
      let box = r;
      if (click) {
        const [w, h] = dflt[g.tool] ?? [200, 140];
        box = { x: pt.x - w / 2, y: pt.y - h / 2, w, h };
      }
      const round = (v: number) => Math.round(v);
      const [x, y, w, h] = [round(box.x), round(box.y), Math.max(4, round(box.w)), Math.max(4, round(box.h))];
      let node: VisualNode | undefined;
      switch (g.tool) {
        case "text":
          node = newText(x, y, w, Math.max(h, 40), `<p>${t("visual.text.default")}</p>`);
          break;
        case "rect":
          node = newRect(x, y, w, h);
          break;
        case "ellipse":
          node = newEllipse(x, y, w, h);
          break;
        case "line":
          node = newShape("line", x, y, w, Math.max(h, 6));
          break;
        case "shape":
          node = newShape(p.shapeKind, x, y, w, h);
          break;
        case "table":
          node = newTable(x, y);
          break;
        case "chart":
          node = newChart(x, y);
          break;
      }
      if (node) p.insert(node, g.tool === "text");
      p.onTool("select");
    }
    if (g.kind === "move" && g.moved) p.update((d) => d, true);
  };

  // --- Double-clic : édition de texte / image / entrée dans un groupe ------------------------------
  const onDoubleClick = (e: React.MouseEvent) => {
    const nodeEl = (e.target as HTMLElement).closest<HTMLElement>("[data-node-id]");
    const node = nodeEl ? byId.get(nodeEl.dataset.nodeId!) : undefined;
    if (!node || node.locked) return;
    if (node.type === "text") {
      props.onSelect([node.id]);
      props.onEdit(node.id);
    } else if (node.type === "image") {
      if (!node.assetId) props.onPickImage(node.id);
      else props.onSelect([node.id]);
    } else if (node.groupId) props.onSelect([node.id]);
  };

  // --- Zoom / pan à la molette ----------------------------------------------------------------------
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const at = { x: e.clientX - r.left, y: e.clientY - r.top };
      const v = viewRef.current;
      if (e.ctrlKey || e.metaKey) applyView(zoomAt(v, Math.exp(-e.deltaY * 0.0015), at));
      else if (e.shiftKey) applyView({ ...v, x: v.x - (e.deltaY || e.deltaX) });
      else applyView({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyView]);

  // --- Dépôt de fichiers ------------------------------------------------------------------------------
  const onDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  };
  const onDrop = (e: React.DragEvent) => {
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    e.preventDefault();
    props.onDropFiles(files, pagePoint(e));
  };

  // --- Rendu ----------------------------------------------------------------------------------------------
  const editing = props.editingId ? byId.get(props.editingId) : undefined;
  const editingText = editing?.type === "text" ? editing : undefined;
  const inv = 1 / view.zoom;
  const single = selNodes.length === 1 ? selNodes[0]! : undefined;
  const multiBox = selNodes.length > 1 ? selectionBounds(selNodes) : undefined;
  const locked = single?.locked;
  const cursor =
    tool === "hand" || spaceDown
      ? gesture.current?.kind === "pan"
        ? "grabbing"
        : "grab"
      : DRAW_TOOLS.includes(tool)
        ? "crosshair"
        : "default";

  return (
    <div
      ref={area}
      className="vs-area"
      tabIndex={0}
      role="application"
      aria-label={t("visual.canvas.label")}
      style={{ cursor }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endGesture}
      onPointerCancel={endGesture}
      onPointerLeave={() => !gesture.current && props.onCursor(null)}
      onDoubleClick={onDoubleClick}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        className="vs-stage"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`, ["--vs-inv" as string]: inv }}
      >
        <div
          className={`vs-page${props.showGrid ? " vs-page--grid" : ""}`}
          role="group"
          aria-label={t("visual.canvas.page_label", { name: page.name })}
          style={{ width: pageSize.w, height: pageSize.h, background: page.background ?? doc.artboard.background }}
        >
          {bleed > 0 && (
            <div
              className="vs-bleed"
              style={{ left: -bleed, top: -bleed, width: pageSize.w + bleed * 2, height: pageSize.h + bleed * 2 }}
              aria-hidden="true"
            />
          )}
          <div className="vs-clip">
            {layers.map((n) => (
              <NodeView
                key={n.id}
                node={n}
                asset={n.type === "image" ? assetById.get(n.assetId) : undefined}
                assetUrl={props.assetUrl}
                hidden={n.id === props.editingId}
              />
            ))}
            {editingText && (
              <TextEditor
                node={editingText}
                onInput={(html) => {
                  props.update((d) => patchNodes(d, page.id, { [editingText.id]: { html } }), true);
                }}
                onDone={(html) => {
                  props.update((d) => patchNodes(d, page.id, { [editingText.id]: { html } }), true);
                  props.onEdit(undefined);
                }}
              />
            )}
          </div>

          {layers.length === 0 && !drawRect && <div className="vs-empty">{t("visual.canvas.empty_page")}</div>}

          {/* Guides magnétiques */}
          {guides.map((g, i) =>
            g.x !== undefined ? (
              <div key={`gx${i}`} className="vs-guide vs-guide--v" style={{ left: g.x }} />
            ) : (
              <div key={`gy${i}`} className="vs-guide vs-guide--h" style={{ top: g.y }} />
            ),
          )}

          {/* Contours des objets sélectionnés */}
          {!props.editingId &&
            selNodes.map((n) => (
              <div
                key={n.id}
                className={`vs-sel${n.locked ? " vs-sel--locked" : ""}`}
                style={{
                  left: n.x,
                  top: n.y,
                  width: n.w,
                  height: n.h,
                  transform: n.rotation ? `rotate(${n.rotation}deg)` : undefined,
                }}
              />
            ))}

          {/* Poignées : un nœud (repère pivoté) ou une boîte englobante */}
          {!props.editingId && single && !locked && !props.cropId && (
            <div
              className="vs-handles"
              style={{
                left: single.x,
                top: single.y,
                width: single.w,
                height: single.h,
                transform: single.rotation ? `rotate(${single.rotation}deg)` : undefined,
              }}
            >
              {HANDLES.map((m) => {
                const p = handleLocal({ x: 0, y: 0, w: single.w, h: single.h }, m);
                return (
                  <span
                    key={m}
                    className="vs-handle"
                    data-handle={m}
                    style={{ left: p.x, top: p.y, cursor: handleCursor(m, single.rotation) }}
                  />
                );
              })}
              <span className="vs-rot-line" style={{ left: single.w / 2, height: 24 * inv }} />
              <span
                className="vs-handle vs-handle--rotate"
                data-handle="rotate"
                style={{ left: single.w / 2, top: -24 * inv, cursor: "grab" }}
              />
            </div>
          )}
          {!props.editingId && multiBox && (
            <div
              className="vs-handles vs-handles--multi"
              style={{ left: multiBox.x, top: multiBox.y, width: multiBox.w, height: multiBox.h }}
            >
              {HANDLES.map((m) => {
                const p = handleLocal({ x: 0, y: 0, w: multiBox.w, h: multiBox.h }, m);
                return (
                  <span
                    key={m}
                    className="vs-handle"
                    data-handle={m}
                    style={{ left: p.x, top: p.y, cursor: handleCursor(m, 0) }}
                  />
                );
              })}
            </div>
          )}

          {marquee && (
            <div
              className="vs-marquee"
              style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }}
            />
          )}
          {drawRect && (
            <div
              className="vs-draw"
              style={{ left: drawRect.x, top: drawRect.y, width: drawRect.w, height: drawRect.h }}
            />
          )}
        </div>
      </div>
      {props.showRulers && <Rulers view={view} width={size.w} height={size.h} unit={doc.artboard.unit} />}
      <span className="vs-sr-only" aria-live="polite">
        {selNodes.length === 1
          ? t("visual.canvas.node", { type: t(`visual.type.${selNodes[0]!.type}` as never), name: selNodes[0]!.name })
          : ""}
      </span>
    </div>
  );
});

export default memo(Canvas);
export { clampZoom };
