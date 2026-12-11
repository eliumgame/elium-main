/**
 * Canevas Retouche : affichage (cache de tuiles composées, zoom/pan, damier, fourmis de sélection) et interaction
 * de tous les outils. Tous les gestes passent par la session : un geste = une entrée d'historique.
 * Le zoom et le déplacement ne recalculent rien : ils changent seulement la transformation de dessin.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { DisplayCache } from "../engine/display";
import type { Rect } from "../engine/pixmap";
import type { RasterSession } from "../engine/session";
import {
  selectEllipse,
  selectPolygon,
  selectRect,
  selectWand,
  selectionBounds,
  selectionOutline,
  type Selection,
  type SelectionMode,
} from "../model/selection";
import { BrushStroke, cloneSource, samplePixel, spotHeal } from "../tools/brush";
import { applySelection, bucketFill, drawShape, gradientFill } from "../tools/fill";
import { cropCanvas } from "../tools/geometry";
import { drawTextOnLayer } from "../tools/text";
import type { RasterTool, ToolOptions } from "./toolTypes";

export interface RasterCanvasHandle {
  zoomBy: (k: number) => void;
  zoomTo: (z: number) => void;
  fit: () => void;
  visibleRect: () => Rect;
  applyCrop: () => void;
  cancelCrop: () => void;
  hasCrop: () => boolean;
  /** Termine un lasso polygonal en cours (Entrée). */
  closePolygon: () => void;
  cancelGesture: () => void;
}

export interface RasterCanvasProps {
  session: RasterSession;
  tool: RasterTool;
  options: ToolOptions;
  fg: [number, number, number];
  bg: [number, number, number];
  setFg: (c: [number, number, number]) => void;
  setBg: (c: [number, number, number]) => void;
  editTarget: "layer" | "mask";
  notify: (m: string) => void;
  onZoom: (z: number) => void;
  onCursor: (p: { x: number; y: number; rgba?: [number, number, number, number] } | null) => void;
  onCropActive: (active: boolean) => void;
  /** Mémoire du cache d'affichage (jauge). */
  onCacheBytes?: (bytes: number) => void;
}

interface View {
  zoom: number;
  x: number;
  y: number;
}
type Pt = { x: number; y: number };
const MIN_ZOOM = 0.02;
const MAX_ZOOM = 64;

const hex = (c: [number, number, number]) => `rgb(${c[0]},${c[1]},${c[2]})`;
const norm = (a: Pt, b: Pt): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  w: Math.abs(a.x - b.x),
  h: Math.abs(a.y - b.y),
});

const RasterCanvas = forwardRef<RasterCanvasHandle, RasterCanvasProps>(function RasterCanvas(props, ref) {
  const { session } = props;
  const host = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null);
  const P = useRef(props);
  P.current = props;
  const view = useRef<View>({ zoom: 1, x: 0, y: 0 });
  const size = useRef({ w: 0, h: 0, dpr: 1 });
  const cache = useRef<DisplayCache | null>(null);
  const raf = useRef(0);
  const overRaf = useRef(0);
  const space = useRef(false);
  const [textBox, setTextBox] = useState<{ x: number; y: number; sx: number; sy: number } | null>(null);
  const [cursorClass, setCursorClass] = useState("");

  // --- État des gestes ----------------------------------------------------------------------------
  const g = useRef<{
    kind:
      | "none"
      | "pan"
      | "brush"
      | "marquee"
      | "lasso"
      | "move"
      | "gradient"
      | "shape"
      | "crop-new"
      | "crop-drag"
      | "eyedrop";
    start: Pt;
    cur: Pt;
    stroke?: BrushStroke;
    pts: Pt[];
    mode?: SelectionMode;
    moveId?: string;
    moveBefore?: Pt;
    panFrom?: { vx: number; vy: number; sx: number; sy: number };
    cropHandle?: string;
    cropFrom?: Rect;
    shift?: boolean;
    alt?: boolean;
  }>({ kind: "none", start: { x: 0, y: 0 }, cur: { x: 0, y: 0 }, pts: [] });
  const poly = useRef<Pt[]>([]);
  const hover = useRef<Pt | null>(null);
  const crop = useRef<Rect | null>(null);
  const cloneSrc = useRef<Pt | null>(null);
  const cloneOffset = useRef<Pt | null>(null);

  // --- Conversions ---------------------------------------------------------------------------------
  const toDoc = useCallback((e: { clientX: number; clientY: number }): Pt => {
    const r = host.current!.getBoundingClientRect();
    const v = view.current;
    return { x: (e.clientX - r.left - v.x) / v.zoom, y: (e.clientY - r.top - v.y) / v.zoom };
  }, []);

  const visibleRect = useCallback((): Rect => {
    const v = view.current;
    const { w, h } = size.current;
    const d = P.current.session.doc;
    const x0 = Math.max(0, Math.floor(-v.x / v.zoom));
    const y0 = Math.max(0, Math.floor(-v.y / v.zoom));
    const x1 = Math.min(d.width, Math.ceil((w - v.x) / v.zoom));
    const y1 = Math.min(d.height, Math.ceil((h - v.y) / v.zoom));
    return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  }, []);

  // --- Rendu ---------------------------------------------------------------------------------------
  const checker = useMemo(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 16;
    const x = c.getContext("2d")!;
    x.fillStyle = "#ffffff";
    x.fillRect(0, 0, 16, 16);
    x.fillStyle = "#d9dde3";
    x.fillRect(0, 0, 8, 8);
    x.fillRect(8, 8, 8, 8);
    return c;
  }, []);

  const drawBase = useCallback(() => {
    raf.current = 0;
    const cv = base.current;
    const dc = cache.current;
    if (!cv || !dc) return;
    const ctx = cv.getContext("2d")!;
    const { w, h, dpr } = size.current;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const v = view.current;
    const d = P.current.session.doc;
    const dw = d.width * v.zoom;
    const dh = d.height * v.zoom;
    // Ombre + damier sous le document.
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,.35)";
    ctx.shadowBlur = 12;
    ctx.fillStyle = "#fff";
    ctx.fillRect(v.x, v.y, dw, dh);
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.rect(v.x, v.y, dw, dh);
    ctx.clip();
    ctx.fillStyle = ctx.createPattern(checker, "repeat")!;
    ctx.translate(v.x % 16, v.y % 16);
    ctx.fillRect(-16, -16, w + 32, h + 32);
    ctx.translate(-(v.x % 16), -(v.y % 16));
    ctx.imageSmoothingEnabled = v.zoom < 1;
    ctx.imageSmoothingQuality = "medium";
    const vr = visibleRect();
    const tx0 = Math.floor(vr.x / 512);
    const ty0 = Math.floor(vr.y / 512);
    const tx1 = Math.floor((vr.x + vr.w - 1) / 512);
    const ty1 = Math.floor((vr.y + vr.h - 1) / 512);
    for (let ty = ty0; ty <= ty1; ty++)
      for (let tx = tx0; tx <= tx1; tx++) {
        const t = dc.tile(tx, ty);
        if (!t) continue;
        // +0,5 px de recouvrement évite les coutures entre tuiles quand le zoom n'est pas entier.
        ctx.drawImage(
          t.canvas,
          v.x + t.x * v.zoom,
          v.y + t.y * v.zoom,
          t.w * v.zoom + (v.zoom % 1 ? 0.5 : 0),
          t.h * v.zoom + (v.zoom % 1 ? 0.5 : 0),
        );
      }
    ctx.restore();
    dc.trim();
    P.current.onCacheBytes?.(dc.bytes);
    drawOver();
  }, [checker, visibleRect]); // eslint-disable-line react-hooks/exhaustive-deps

  const requestBase = useCallback(() => {
    if (!raf.current) raf.current = requestAnimationFrame(drawBase);
  }, [drawBase]);

  // Points du contour de la sélection (cache par objet Selection).
  const outlineCache = useRef<{ sel: Selection; pts: Array<[number, number]> | null } | null>(null);
  const outlineOf = (sel: Selection): Array<[number, number]> | null => {
    if (outlineCache.current?.sel === sel) return outlineCache.current.pts;
    const b = selectionBounds(sel);
    let pts: Array<[number, number]> | null = null;
    if (b && b.w * b.h <= 6_000_000) pts = selectionOutline(sel, b);
    outlineCache.current = { sel, pts };
    return pts;
  };

  const phase = useRef(0);
  const drawOver = useCallback(() => {
    const cv = over.current;
    if (!cv) return;
    const ctx = cv.getContext("2d")!;
    const { w, h, dpr } = size.current;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const p = P.current;
    const v = view.current;
    const z = v.zoom;
    const S = (q: Pt) => ({ x: q.x * z + v.x, y: q.y * z + v.y });

    // Sélection : fourmis marchantes.
    const sel = p.session.selection;
    if (sel) {
      const pts = outlineOf(sel);
      if (pts) {
        const stride = Math.max(1, Math.ceil(pts.length / 80_000));
        const size1 = Math.max(1, Math.min(z, 3));
        for (const par of [0, 1]) {
          ctx.beginPath();
          for (let i = 0; i < pts.length; i += stride) {
            const [x, y] = pts[i]!;
            if (((((x + y + phase.current) >> 2) & 1) ^ par) !== 0) continue;
            ctx.rect(x * z + v.x, y * z + v.y, size1, size1);
          }
          ctx.fillStyle = par ? "#fff" : "#000";
          ctx.fill();
        }
      } else {
        const b = selectionBounds(sel);
        if (b) {
          ctx.setLineDash([6, 4]);
          ctx.lineDashOffset = -phase.current;
          ctx.strokeStyle = "#000";
          ctx.strokeRect(b.x * z + v.x + 0.5, b.y * z + v.y + 0.5, b.w * z, b.h * z);
        }
      }
    }
    ctx.setLineDash([]);

    const gs = g.current;
    ctx.lineWidth = 1;
    const dash = (fn: () => void) => {
      ctx.strokeStyle = "#fff";
      ctx.setLineDash([]);
      fn();
      ctx.strokeStyle = "#000";
      ctx.setLineDash([5, 5]);
      fn();
      ctx.setLineDash([]);
    };

    if (gs.kind === "marquee") {
      let r = norm(gs.start, gs.cur);
      if (gs.shift && p.tool !== "crop") r = square(gs.start, gs.cur);
      const s0 = S({ x: r.x, y: r.y });
      dash(() => {
        ctx.beginPath();
        if (p.tool === "ellipse")
          ctx.ellipse(s0.x + (r.w * z) / 2, s0.y + (r.h * z) / 2, (r.w * z) / 2, (r.h * z) / 2, 0, 0, Math.PI * 2);
        else ctx.rect(s0.x + 0.5, s0.y + 0.5, r.w * z, r.h * z);
        ctx.stroke();
      });
    }
    if (gs.kind === "lasso" && gs.pts.length > 1) {
      dash(() => {
        ctx.beginPath();
        gs.pts.forEach((q, i) => (i ? ctx.lineTo(S(q).x, S(q).y) : ctx.moveTo(S(q).x, S(q).y)));
        ctx.stroke();
      });
    }
    if (poly.current.length) {
      dash(() => {
        ctx.beginPath();
        poly.current.forEach((q, i) => (i ? ctx.lineTo(S(q).x, S(q).y) : ctx.moveTo(S(q).x, S(q).y)));
        if (hover.current) ctx.lineTo(S(hover.current).x, S(hover.current).y);
        ctx.stroke();
      });
    }
    if (
      gs.kind === "gradient" ||
      (gs.kind === "shape" && (p.options.shape.kind === "line" || p.options.shape.kind === "arrow"))
    ) {
      dash(() => {
        ctx.beginPath();
        ctx.moveTo(S(gs.start).x, S(gs.start).y);
        ctx.lineTo(S(gs.cur).x, S(gs.cur).y);
        ctx.stroke();
      });
    } else if (gs.kind === "shape") {
      const r = norm(gs.start, gs.cur);
      const s0 = S({ x: r.x, y: r.y });
      dash(() => {
        ctx.beginPath();
        if (p.options.shape.kind === "ellipse")
          ctx.ellipse(s0.x + (r.w * z) / 2, s0.y + (r.h * z) / 2, (r.w * z) / 2, (r.h * z) / 2, 0, 0, Math.PI * 2);
        else ctx.rect(s0.x + 0.5, s0.y + 0.5, r.w * z, r.h * z);
        ctx.stroke();
      });
    }

    // Recadrage : voile hors cadre, règle des tiers, poignées.
    if (crop.current) {
      const c = crop.current;
      const a = S({ x: c.x, y: c.y });
      const cw = c.w * z;
      const ch = c.h * z;
      ctx.fillStyle = "rgba(0,0,0,.5)";
      const dr = { x: v.x, y: v.y, w: p.session.doc.width * z, h: p.session.doc.height * z };
      ctx.fillRect(dr.x, dr.y, dr.w, a.y - dr.y);
      ctx.fillRect(dr.x, a.y + ch, dr.w, dr.y + dr.h - (a.y + ch));
      ctx.fillRect(dr.x, a.y, a.x - dr.x, ch);
      ctx.fillRect(a.x + cw, a.y, dr.x + dr.w - (a.x + cw), ch);
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1;
      ctx.strokeRect(a.x + 0.5, a.y + 0.5, cw, ch);
      ctx.strokeStyle = "rgba(255,255,255,.55)";
      ctx.beginPath();
      for (let i = 1; i <= 2; i++) {
        ctx.moveTo(a.x + (cw * i) / 3, a.y);
        ctx.lineTo(a.x + (cw * i) / 3, a.y + ch);
        ctx.moveTo(a.x, a.y + (ch * i) / 3);
        ctx.lineTo(a.x + cw, a.y + (ch * i) / 3);
      }
      ctx.stroke();
      ctx.fillStyle = "#fff";
      ctx.strokeStyle = "#000";
      for (const hd of cropHandles(a.x, a.y, cw, ch)) {
        ctx.fillRect(hd.x - 4, hd.y - 4, 8, 8);
        ctx.strokeRect(hd.x - 4.5, hd.y - 4.5, 9, 9);
      }
    }

    // Curseur de pinceau (taille réelle) et source du clonage.
    const hv = hover.current;
    if (hv && ["brush", "eraser", "clone", "heal"].includes(p.tool) && gs.kind !== "pan") {
      const r = Math.max(1, (p.options.brush.size * z) / 2);
      const s = S(hv);
      ctx.strokeStyle = "#fff";
      ctx.beginPath();
      ctx.arc(s.x, s.y, r + 0.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "#000";
      ctx.beginPath();
      ctx.arc(s.x, s.y, r - 0.5, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (p.tool === "clone" && cloneSrc.current) {
      let c = cloneSrc.current;
      if (cloneOffset.current && hv && gs.kind === "brush")
        c = { x: hv.x + cloneOffset.current.x, y: hv.y + cloneOffset.current.y };
      const s = S(c);
      ctx.strokeStyle = "#ff3b30";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(s.x - 9, s.y);
      ctx.lineTo(s.x + 9, s.y);
      ctx.moveTo(s.x, s.y - 9);
      ctx.lineTo(s.x, s.y + 9);
      ctx.stroke();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const requestOver = useCallback(() => {
    if (!overRaf.current)
      overRaf.current = requestAnimationFrame(() => {
        overRaf.current = 0;
        drawOver();
      });
  }, [drawOver]);

  // --- Dimensionnement / cache ---------------------------------------------------------------------------
  const resize = useCallback(() => {
    const el = host.current;
    if (!el || !base.current || !over.current) return;
    const r = el.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    size.current = { w: Math.max(1, Math.round(r.width)), h: Math.max(1, Math.round(r.height)), dpr };
    for (const c of [base.current, over.current]) {
      c.width = Math.round(size.current.w * dpr);
      c.height = Math.round(size.current.h * dpr);
      c.style.width = `${size.current.w}px`;
      c.style.height = `${size.current.h}px`;
    }
    requestBase();
  }, [requestBase]);

  const setZoomAt = useCallback(
    (z: number, at?: Pt) => {
      const v = view.current;
      const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
      const { w, h } = size.current;
      const c = at ?? { x: w / 2, y: h / 2 }; // point d'ancrage en pixels écran
      const dx = (c.x - v.x) / v.zoom;
      const dy = (c.y - v.y) / v.zoom;
      view.current = { zoom: nz, x: c.x - dx * nz, y: c.y - dy * nz };
      P.current.onZoom(nz);
      requestBase();
    },
    [requestBase],
  );

  const fit = useCallback(() => {
    const { w, h } = size.current;
    const d = P.current.session.doc;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min((w - 48) / d.width, (h - 48) / d.height, 1)));
    view.current = { zoom: z, x: (w - d.width * z) / 2, y: (h - d.height * z) / 2 };
    P.current.onZoom(z);
    requestBase();
  }, [requestBase]);

  useEffect(() => {
    cache.current = new DisplayCache(session, undefined, undefined, () => requestBase());
    resize();
    fit();
    const ro = new ResizeObserver(resize);
    if (host.current) ro.observe(host.current);
    const off = session.subscribe((e) => {
      if (e.kind === "selection") requestOver();
    });
    const ants = window.setInterval(() => {
      if (!P.current.session.selection) return;
      phase.current = (phase.current + 1) % 8;
      requestOver();
    }, 140);
    return () => {
      ro.disconnect();
      off();
      clearInterval(ants);
      cache.current?.dispose();
      cache.current = null;
      cancelAnimationFrame(raf.current);
      cancelAnimationFrame(overRaf.current);
      raf.current = overRaf.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  // Quand les dimensions du document changent (recadrage, taille de l'image…), on recadre la vue.
  const dims = `${session.doc.width}x${session.doc.height}`;
  useEffect(() => {
    if (size.current.w) fit();
  }, [dims]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Interface impérative ----------------------------------------------------------------------------------
  const cancelGesture = useCallback(() => {
    const gs = g.current;
    gs.stroke?.cancel();
    if (gs.kind === "move" && gs.moveId && gs.moveBefore) P.current.session.moveLive(gs.moveId, gs.moveBefore);
    g.current = { kind: "none", start: gs.start, cur: gs.cur, pts: [] };
    poly.current = [];
    setTextBox(null);
    requestOver();
  }, [requestOver]);

  const setCrop = (r: Rect | null) => {
    crop.current = r;
    P.current.onCropActive(!!r);
    requestOver();
  };

  useImperativeHandle(
    ref,
    () => ({
      zoomBy: (k) => setZoomAt(view.current.zoom * k),
      zoomTo: (z) => setZoomAt(z),
      fit,
      visibleRect,
      hasCrop: () => !!crop.current,
      applyCrop: () => {
        const c = crop.current;
        if (!c) return;
        const r = { x: Math.round(c.x), y: Math.round(c.y), w: Math.round(c.w), h: Math.round(c.h) };
        setCrop(null);
        if (r.w >= 1 && r.h >= 1) cropCanvas(P.current.session, r);
      },
      cancelCrop: () => setCrop(null),
      closePolygon: () => finishPolygon(),
      cancelGesture,
    }),
    [setZoomAt, fit, visibleRect, cancelGesture], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Quitter l'outil de recadrage ou changer d'outil abandonne les gestes inachevés.
  useEffect(() => {
    if (props.tool !== "crop" && crop.current) setCrop(null);
    if (props.tool !== "polygon") poly.current = [];
    if (props.tool === "crop" && !crop.current) {
      const d = session.doc;
      setCrop({ x: 0, y: 0, w: d.width, h: d.height });
    }
    setTextBox(null);
    const cls =
      props.tool === "hand"
        ? "is-hand"
        : props.tool === "zoom"
          ? "is-zoom"
          : props.tool === "move"
            ? "is-move"
            : ["brush", "eraser", "clone", "heal"].includes(props.tool)
              ? "is-brush"
              : "is-cross";
    setCursorClass(cls);
    requestOver();
  }, [props.tool]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Utilitaires d'édition ----------------------------------------------------------------------------------
  /** Calque raster actif éditable, ou null (avec un message clair). */
  const paintable = (): string | null => {
    const p = P.current;
    const l = p.session.active;
    if (l.kind !== "raster")
      return (p.notify("Sélectionnez un calque raster : un calque de réglage n'a pas de pixels."), null);
    if (l.locked) return (p.notify("Ce calque est verrouillé."), null);
    if (!l.visible) return (p.notify("Ce calque est masqué : affichez-le pour peindre dessus."), null);
    if (p.editTarget === "mask" && !p.session.masks.has(l.id))
      return (p.notify("Ce calque n'a pas de masque : ajoutez-en un depuis le panneau Calques."), null);
    return l.id;
  };

  const finishPolygon = () => {
    const pts = poly.current;
    poly.current = [];
    if (pts.length >= 3)
      applySelection(
        P.current.session,
        selectPolygon(P.current.session.doc.width, P.current.session.doc.height, pts),
        modeOf(false, false),
        "Lasso polygonal",
      );
    requestOver();
  };

  const modeOf = (shift: boolean, alt: boolean): SelectionMode =>
    shift && alt ? "intersect" : shift ? "add" : alt ? "subtract" : P.current.options.selectionMode;

  const brushFor = (layerId: string, alt: boolean): BrushStroke | null => {
    const p = P.current;
    const o = p.options.brush;
    const toMask = p.editTarget === "mask";
    const lum = 0.299 * p.fg[0] + 0.587 * p.fg[1] + 0.114 * p.fg[2];
    const base = {
      size: o.size,
      hardness: o.hardness,
      opacity: o.opacity,
      flow: o.flow,
      spacing: o.spacing,
      color: p.fg,
      target: toMask ? ("mask" as const) : ("layer" as const),
      maskValue: p.tool === "eraser" ? 255 : lum > 127 ? 255 : 0,
    };
    if (p.tool === "clone") {
      if (alt) return null;
      if (!cloneSrc.current) return (p.notify("Alt+clic pour choisir la zone à copier."), null);
      return null; // construit au début du geste (besoin du point de départ)
    }
    return new BrushStroke(p.session, layerId, { ...base, mode: p.tool === "eraser" && !toMask ? "erase" : "paint" });
  };

  // --- Pointeur ------------------------------------------------------------------------------------------------------
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button === 2) return;
    const p = P.current;
    host.current!.focus({ preventScroll: true });
    const d = toDoc(e);
    const gs = g.current;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    gs.start = d;
    gs.cur = d;
    gs.shift = e.shiftKey;
    gs.alt = e.altKey;
    gs.pts = [d];
    const tool = p.tool;

    if (e.button === 1 || space.current || tool === "hand") {
      gs.kind = "pan";
      gs.panFrom = { vx: view.current.x, vy: view.current.y, sx: e.clientX, sy: e.clientY };
      setCursorClass("is-grabbing");
      return;
    }
    if (tool === "zoom") {
      const r = host.current!.getBoundingClientRect();
      setZoomAt(view.current.zoom * (e.altKey ? 0.5 : 2), { x: e.clientX - r.left, y: e.clientY - r.top });
      return;
    }
    if (tool === "eyedropper") {
      gs.kind = "eyedrop";
      const c = samplePixel(p.session, d.x, d.y, p.options.sampleAll);
      (e.altKey ? p.setBg : p.setFg)([c[0], c[1], c[2]]);
      return;
    }
    if (tool === "marquee" || tool === "ellipse") {
      gs.kind = "marquee";
      gs.mode = modeOf(e.shiftKey, e.altKey);
      return;
    }
    if (tool === "lasso") {
      gs.kind = "lasso";
      gs.mode = modeOf(e.shiftKey, e.altKey);
      return;
    }
    if (tool === "polygon") {
      const pts = poly.current;
      if (pts.length >= 3 && Math.hypot(d.x - pts[0]!.x, d.y - pts[0]!.y) * view.current.zoom < 8)
        return finishPolygon();
      if (e.detail >= 2) return finishPolygon();
      pts.push(d);
      requestOver();
      return;
    }
    if (tool === "wand") {
      const l = p.session.active;
      const off = l.offset ?? { x: 0, y: 0 };
      let sel: Selection | null = null;
      if (p.options.sampleAll || l.kind !== "raster") {
        sel = selectWand(
          p.session.composeAll(),
          Math.floor(d.x),
          Math.floor(d.y),
          p.options.wandTolerance,
          p.options.wandContiguous,
        );
      } else {
        const gr = p.session.gridOf(l.id);
        const px = gr.toPixmap();
        const local = selectWand(
          px,
          Math.floor(d.x) - off.x,
          Math.floor(d.y) - off.y,
          p.options.wandTolerance,
          p.options.wandContiguous,
        );
        if (off.x === 0 && off.y === 0) sel = local;
        else {
          sel = {
            width: p.session.doc.width,
            height: p.session.doc.height,
            mask: new Uint8Array(p.session.doc.width * p.session.doc.height),
          };
          for (let y = 0; y < local.height; y++)
            for (let x = 0; x < local.width; x++) {
              const X = x + off.x;
              const Y = y + off.y;
              if (X >= 0 && Y >= 0 && X < sel.width && Y < sel.height)
                sel.mask[Y * sel.width + X] = local.mask[y * local.width + x]!;
            }
        }
      }
      applySelection(p.session, sel, modeOf(e.shiftKey, e.altKey), "Baguette magique");
      return;
    }
    if (tool === "move") {
      const l = p.session.active;
      if (l.locked) return p.notify("Ce calque est verrouillé.");
      if (l.kind !== "raster") return p.notify("Un calque de réglage ne se déplace pas.");
      gs.kind = "move";
      gs.moveId = l.id;
      gs.moveBefore = { ...(l.offset ?? { x: 0, y: 0 }) };
      return;
    }
    if (tool === "crop") {
      const c = crop.current;
      const hit = c ? hitCrop(c, e, view.current) : null;
      if (hit) {
        gs.kind = "crop-drag";
        gs.cropHandle = hit;
        gs.cropFrom = { ...c! };
      } else {
        gs.kind = "crop-new";
      }
      return;
    }
    if (tool === "text") {
      const id = paintable();
      if (!id) return;
      const r = host.current!.getBoundingClientRect();
      setTextBox({ x: d.x, y: d.y, sx: e.clientX - r.left, sy: e.clientY - r.top });
      return;
    }
    if (tool === "gradient" || tool === "shape") {
      if (!paintable()) return;
      gs.kind = tool;
      return;
    }
    if (tool === "bucket") {
      const id = paintable();
      if (!id || p.editTarget === "mask")
        return id ? p.notify("Le pot de peinture agit sur les pixels du calque.") : undefined;
      bucketFill(p.session, id, d.x, d.y, p.fg, {
        tolerance: p.options.bucketTolerance,
        contiguous: p.options.bucketContiguous,
        opacity: p.options.bucketOpacity,
        sampleAll: p.options.sampleAll,
      });
      return;
    }
    if (tool === "heal") {
      const id = paintable();
      if (!id || p.editTarget === "mask") return;
      spotHeal(p.session, id, d.x, d.y, Math.max(2, p.options.brush.size / 2));
      return;
    }
    if (tool === "clone" && e.altKey) {
      cloneSrc.current = d;
      cloneOffset.current = null;
      p.notify("Source du clonage définie.");
      requestOver();
      return;
    }
    if (tool === "brush" || tool === "eraser" || tool === "clone") {
      const id = paintable();
      if (!id) return;
      let stroke: BrushStroke | null;
      if (tool === "clone") {
        if (!cloneSrc.current) return p.notify("Alt+clic pour choisir la zone à copier.");
        if (!cloneOffset.current) cloneOffset.current = { x: cloneSrc.current.x - d.x, y: cloneSrc.current.y - d.y };
        const o = p.options.brush;
        stroke = new BrushStroke(
          p.session,
          id,
          {
            size: o.size,
            hardness: o.hardness,
            opacity: o.opacity,
            flow: o.flow,
            spacing: o.spacing,
            color: p.fg,
            mode: "paint",
          },
          { source: cloneSource(p.session, id, cloneOffset.current, p.options.sampleAll) },
        );
      } else stroke = brushFor(id, e.altKey);
      if (!stroke) return;
      gs.kind = "brush";
      gs.stroke = stroke;
      stroke.begin(d.x, d.y, e.pointerType === "pen" ? e.pressure || 0.5 : 1);
      return;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = P.current;
    const d = toDoc(e);
    const gs = g.current;
    hover.current = d;
    if (gs.kind === "none") {
      const l = p.session.doc;
      const inside = d.x >= 0 && d.y >= 0 && d.x < l.width && d.y < l.height;
      p.onCursor(inside ? { x: Math.floor(d.x), y: Math.floor(d.y) } : null);
    }
    gs.cur = d;
    if (gs.kind === "none") {
      if (p.tool === "crop" && crop.current) {
        const hit = hitCrop(crop.current, e, view.current);
        host.current!.style.cursor = hit ? cropCursor(hit) : "crosshair";
      }
      if (p.tool === "polygon" || ["brush", "eraser", "clone", "heal"].includes(p.tool)) requestOver();
      return;
    }
    if (gs.kind === "pan" && gs.panFrom) {
      view.current = {
        ...view.current,
        x: gs.panFrom.vx + (e.clientX - gs.panFrom.sx),
        y: gs.panFrom.vy + (e.clientY - gs.panFrom.sy),
      };
      requestBase();
      return;
    }
    if (gs.kind === "brush" && gs.stroke) {
      const evs = (e.nativeEvent as PointerEvent).getCoalescedEvents?.() ?? [];
      const list = evs.length ? evs : [e.nativeEvent as PointerEvent];
      for (const ev of list) {
        const q = toDoc(ev);
        gs.stroke.move(q.x, q.y, ev.pointerType === "pen" ? ev.pressure || 0.5 : 1);
      }
      requestOver();
      return;
    }
    if (gs.kind === "eyedrop") {
      const c = samplePixel(p.session, d.x, d.y, p.options.sampleAll);
      (e.altKey ? p.setBg : p.setFg)([c[0], c[1], c[2]]);
      return;
    }
    if (gs.kind === "lasso") {
      gs.pts.push(d);
    }
    if (gs.kind === "move" && gs.moveId && gs.moveBefore) {
      p.session.moveLive(gs.moveId, {
        x: gs.moveBefore.x + (d.x - gs.start.x),
        y: gs.moveBefore.y + (d.y - gs.start.y),
      });
      return;
    }
    if (gs.kind === "crop-new") {
      const dw = p.session.doc.width;
      const dh = p.session.doc.height;
      setCrop(clampRect(ratioRect(gs.start, d, p.options.cropRatio), dw, dh));
      return;
    }
    if (gs.kind === "crop-drag" && gs.cropFrom && gs.cropHandle && crop.current) {
      setCrop(
        dragCrop(
          gs.cropFrom,
          gs.cropHandle,
          d,
          gs.start,
          p.options.cropRatio,
          p.session.doc.width,
          p.session.doc.height,
        ),
      );
      return;
    }
    gs.shift = e.shiftKey;
    requestOver();
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const p = P.current;
    const gs = g.current;
    const d = toDoc(e);
    gs.cur = d;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* déjà relâché */
    }
    switch (gs.kind) {
      case "brush":
        gs.stroke?.end();
        break;
      case "marquee": {
        const dw = p.session.doc.width;
        const dh = p.session.doc.height;
        let r = norm(gs.start, d);
        if (gs.shift && p.tool !== "crop") r = square(gs.start, d);
        if (r.w < 1 && r.h < 1) {
          if (p.session.selection) p.session.setSelection(undefined, "Désélectionner");
        } else {
          const R = {
            x: Math.round(r.x),
            y: Math.round(r.y),
            w: Math.max(1, Math.round(r.w)),
            h: Math.max(1, Math.round(r.h)),
          };
          applySelection(
            p.session,
            p.tool === "ellipse" ? selectEllipse(dw, dh, R) : selectRect(dw, dh, R),
            gs.mode ?? "replace",
            p.tool === "ellipse" ? "Ellipse de sélection" : "Rectangle de sélection",
          );
        }
        break;
      }
      case "lasso":
        if (gs.pts.length >= 3)
          applySelection(
            p.session,
            selectPolygon(p.session.doc.width, p.session.doc.height, gs.pts),
            gs.mode ?? "replace",
            "Lasso",
          );
        break;
      case "move":
        if (gs.moveId && gs.moveBefore) p.session.commitMove(gs.moveId, gs.moveBefore);
        break;
      case "gradient": {
        const id = paintable();
        if (id && p.editTarget === "layer" && Math.hypot(d.x - gs.start.x, d.y - gs.start.y) > 2)
          gradientFill(p.session, id, {
            type: p.options.gradientType,
            from: gs.start,
            to: d,
            color1: p.fg,
            color2: p.bg,
          });
        break;
      }
      case "shape": {
        const id = paintable();
        if (id && p.editTarget === "layer" && (Math.abs(d.x - gs.start.x) > 1 || Math.abs(d.y - gs.start.y) > 1)) {
          const s = p.options.shape;
          drawShape(p.session, id, {
            kind: s.kind,
            from: gs.start,
            to: d,
            color: p.fg,
            stroke: s.stroke,
            fill: s.fill,
            ...(s.kind === "highlight" ? {} : { opacity: s.opacity }),
          });
        }
        break;
      }
      default:
        break;
    }
    g.current = { kind: "none", start: gs.start, cur: d, pts: [] };
    if (p.tool === "hand" || space.current) setCursorClass(p.tool === "hand" || space.current ? "is-hand" : "");
    requestOver();
  };

  const onWheel = (e: React.WheelEvent) => {
    const r = host.current!.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey || P.current.tool === "zoom") {
      setZoomAt(view.current.zoom * Math.exp(-e.deltaY * 0.0015), { x: e.clientX - r.left, y: e.clientY - r.top });
    } else {
      view.current = {
        ...view.current,
        x: view.current.x - (e.shiftKey ? e.deltaY : e.deltaX),
        y: view.current.y - (e.shiftKey ? 0 : e.deltaY),
      };
      requestBase();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === " " && !textBox) {
      space.current = true;
      setCursorClass("is-hand");
      e.preventDefault();
    }
    if (e.key === "Enter") {
      if (P.current.tool === "polygon") finishPolygon();
      else if (P.current.tool === "crop" && crop.current)
        (ref as React.RefObject<RasterCanvasHandle>).current?.applyCrop();
    }
    if (e.key === "Escape") {
      if (crop.current)
        setCrop(
          P.current.tool === "crop"
            ? { x: 0, y: 0, w: P.current.session.doc.width, h: P.current.session.doc.height }
            : null,
        );
      cancelGesture();
    }
    if (e.key === "Backspace" && poly.current.length) {
      poly.current.pop();
      requestOver();
    }
  };
  const onKeyUp = (e: React.KeyboardEvent) => {
    if (e.key === " ") {
      space.current = false;
      setCursorClass("");
    }
  };

  const commitText = (text: string) => {
    const p = P.current;
    const tb = textBox;
    setTextBox(null);
    if (!tb || !text.trim()) return;
    const id = paintable();
    if (!id || p.editTarget === "mask") return;
    drawTextOnLayer(p.session, id, text, tb.x, tb.y, { ...p.options.text, color: p.fg });
  };

  return (
    <div
      ref={host}
      className={`rv-canvas ${cursorClass}`}
      tabIndex={0}
      role="application"
      aria-label="Zone de travail de la retouche"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={() => {
        hover.current = null;
        props.onCursor(null);
        requestOver();
      }}
      onWheel={onWheel}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onContextMenu={(e) => e.preventDefault()}
    >
      <canvas ref={base} className="rv-canvas__base" aria-hidden="true" />
      <canvas ref={over} className="rv-canvas__over" aria-hidden="true" />
      {textBox && (
        <textarea
          className="rv-text-input"
          autoFocus
          aria-label="Texte à insérer"
          style={{
            left: textBox.sx,
            top: textBox.sy,
            fontSize: Math.max(10, props.options.text.size * view.current.zoom),
            color: hex(props.fg),
            fontFamily: props.options.text.family,
          }}
          rows={1}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") setTextBox(null);
            else if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              commitText((e.target as HTMLTextAreaElement).value);
            }
          }}
          onBlur={(e) => commitText(e.target.value)}
        />
      )}
    </div>
  );
});

export default RasterCanvas;

// --- Géométrie du recadrage ----------------------------------------------------------------------------------------

function square(a: Pt, b: Pt): Rect {
  const s = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  return { x: b.x < a.x ? a.x - s : a.x, y: b.y < a.y ? a.y - s : a.y, w: s, h: s };
}

function ratioRect(a: Pt, b: Pt, ratio: number): Rect {
  const r = norm(a, b);
  if (!ratio) return r;
  const w = Math.max(r.w, r.h * ratio);
  const h = w / ratio;
  return { x: b.x < a.x ? a.x - w : a.x, y: b.y < a.y ? a.y - h : a.y, w, h };
}

function clampRect(r: Rect, W: number, H: number): Rect {
  const x = Math.max(0, Math.min(W, r.x));
  const y = Math.max(0, Math.min(H, r.y));
  return {
    x,
    y,
    w: Math.max(1, Math.min(W - x, r.w + Math.min(0, r.x))),
    h: Math.max(1, Math.min(H - y, r.h + Math.min(0, r.y))),
  };
}

function cropHandles(x: number, y: number, w: number, h: number): Array<Pt & { id: string }> {
  return [
    { id: "nw", x, y },
    { id: "n", x: x + w / 2, y },
    { id: "ne", x: x + w, y },
    { id: "e", x: x + w, y: y + h / 2 },
    { id: "se", x: x + w, y: y + h },
    { id: "s", x: x + w / 2, y: y + h },
    { id: "sw", x, y: y + h },
    { id: "w", x, y: y + h / 2 },
  ];
}

const cropCursor = (h: string) =>
  h === "move"
    ? "move"
    : h === "n" || h === "s"
      ? "ns-resize"
      : h === "e" || h === "w"
        ? "ew-resize"
        : h === "nw" || h === "se"
          ? "nwse-resize"
          : "nesw-resize";

function dragCrop(from: Rect, handle: string, d: Pt, start: Pt, ratio: number, W: number, H: number): Rect {
  if (handle === "move") {
    const x = Math.max(0, Math.min(W - from.w, from.x + (d.x - start.x)));
    const y = Math.max(0, Math.min(H - from.h, from.y + (d.y - start.y)));
    return { ...from, x, y };
  }
  let x0 = from.x;
  let y0 = from.y;
  let x1 = from.x + from.w;
  let y1 = from.y + from.h;
  const cx = Math.max(0, Math.min(W, d.x));
  const cy = Math.max(0, Math.min(H, d.y));
  if (handle.includes("w")) x0 = Math.min(cx, x1 - 1);
  if (handle.includes("e")) x1 = Math.max(cx, x0 + 1);
  if (handle.includes("n")) y0 = Math.min(cy, y1 - 1);
  if (handle.includes("s")) y1 = Math.max(cy, y0 + 1);
  const w = x1 - x0;
  let h = y1 - y0;
  if (ratio && handle.length === 2) {
    h = w / ratio;
    if (handle.includes("n")) y0 = y1 - h;
    else y1 = y0 + h;
  }
  return clampRect({ x: x0, y: y0, w, h }, W, H);
}

function hitCrop(c: Rect, e: React.PointerEvent, view: View): string | null {
  const host = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const sx = e.clientX - host.left;
  const sy = e.clientY - host.top;
  const a = { x: c.x * view.zoom + view.x, y: c.y * view.zoom + view.y };
  for (const hd of cropHandles(a.x, a.y, c.w * view.zoom, c.h * view.zoom))
    if (Math.abs(sx - hd.x) <= 7 && Math.abs(sy - hd.y) <= 7) return hd.id;
  if (sx >= a.x && sx <= a.x + c.w * view.zoom && sy >= a.y && sy <= a.y + c.h * view.zoom) return "move";
  return null;
}
