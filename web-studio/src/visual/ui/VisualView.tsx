/**
 * Elium Studio — vue principale. Coordonne le canevas, les panneaux, l'historique, la persistance (magasin
 * `visuals`, reprise après incident) et l'export. Shell d'onglets (« Studio » aujourd'hui ; « Retouche » s'y
 * ajoute sans le refaire). Aucune donnée ne quitte l'appareil.
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { VaultSecret } from "../../crypto/local-vault";
import { cloneNodes } from "../../canvas-kit/selection";
import type { ShapeKind } from "../../canvas-kit/shapes";
import { useRegisterCommands, type AppCommand } from "../../commands/registry";
import { useI18n } from "../../i18n";
import { announce } from "../../ui/announce";
import { useDialogs } from "../../ui/dialogs";
import { SaveToDriveButton } from "../../components/DriveSyncUi";
import { useItemSync, type ItemSession } from "../../workspace/useItemSync";
import type { WorkspaceApi } from "../../workspace/useWorkspace";
import Canvas, { type CanvasHandle, type Tool } from "../design/Canvas";
import { importImageFile, acceptedImageTypes, importImagesFromClipboard } from "../io/import";
import { makeExportEnv } from "../io/env";
import { exportRaster } from "../io/export";
import { makeThumbnail } from "../io/thumb";
import type { AssetRef } from "../model/assets";
import { createVisualDoc, newId, newImage, type NewDocOptions, type VisualDoc } from "../model/doc";
import type { VisualNode } from "../model/nodes";
import {
  addNodes,
  addPage,
  duplicateNodes,
  duplicatePage,
  groupNodes,
  movePage,
  moveNodes,
  patchNodes,
  refreshGroups,
  removeNodes,
  removePage,
  ungroupNodes,
} from "../model/ops";
import { artboardPx } from "../model/units";
import { docToTemplate, instantiateTemplate, type Template, type UserTemplate } from "../templates";
import { deleteUserTemplate, listUserTemplates, saveUserTemplate } from "../templates/user-store";
import { isVisualPristine, useVisualStore } from "../useVisualStore";
import AssetsPanel from "./AssetsPanel";
import ExportDialog from "./ExportDialog";
import LayersPanel from "./LayersPanel";
import NewVisualDialog from "./NewVisualDialog";
import PagesPanel from "./PagesPanel";
import PropertiesPanel from "./PropertiesPanel";
import ShortcutsSheet from "./ShortcutsSheet";
import TemplatesPanel from "./TemplatesPanel";
import { ToolRail, TopBar } from "./Toolbar";
import VisualStatusBar from "./VisualStatusBar";
import type { MetadataSummary } from "../raster/io/metadata";
import type { RasterSession } from "../raster/engine/session";
import type { SnapshotCache } from "../raster/io/persist";
import "../visual.css";

// Retouche (éditeur raster) : chunk séparé, chargé seulement quand on l'ouvre.
const RetouchView = lazy(() => import("../raster/ui/RetouchView"));
const NewRetouchDialog = lazy(() => import("../raster/ui/NewRetouchDialog"));

/** Session raster créée par le shell, remise telle quelle à RetouchView (évite d'encoder puis de relire les pixels). */
export interface RasterHandoff {
  session: RasterSession;
  cache?: SnapshotCache;
}

type PanelTab = "props" | "layers" | "pages" | "assets" | "templates";
const PANEL_TABS: PanelTab[] = ["props", "layers", "pages", "assets", "templates"];

/** Presse-papiers interne (partagé entre visuels de la session) : nœuds copiés, jamais envoyés ailleurs. */
let clipboard: VisualNode[] = [];

const isField = (el: EventTarget | null) => {
  const e = el as HTMLElement | null;
  return !!e && (e.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName));
};

export default function VisualView({
  onHome,
  initial,
  vaultSecret,
  session,
  workspace,
  onExportElium,
  newMode,
  initialImage,
}: {
  onHome: () => void;
  initial?: VisualDoc;
  vaultSecret?: VaultSecret;
  session?: ItemSession;
  workspace: WorkspaceApi;
  /** Enregistre le visuel en .elium (images = ressources du package). */
  onExportElium?: (data: { doc: VisualDoc; assets: Map<string, Uint8Array> }, title: string) => Promise<boolean> | void;
  /** Nouvel élément : « retouch » ouvre directement l'assistant de Retouche au lieu du choix de format du Studio. */
  newMode?: "design" | "retouch";
  /** Image à ouvrir dans Retouche (Drive, glisser-déposer, accueil). */
  initialImage?: { name: string; bytes: Uint8Array };
}) {
  const { t } = useI18n();
  const dialogs = useDialogs();
  const sync = useItemSync(workspace, session, "visual");
  const storeRef = useRef<ReturnType<typeof useVisualStore> | null>(null);
  const retouchThumb = useRef<(() => Promise<{ bytes: Uint8Array; mime: string } | undefined>) | null>(null);
  const registerThumb = useCallback((fn: (() => Promise<{ bytes: Uint8Array; mime: string } | undefined>) | null) => {
    retouchThumb.current = fn;
  }, []);
  const handoff = useRef<RasterHandoff | null>(null);
  const [retouchNew, setRetouchNew] = useState(false);
  const [openedMeta, setOpenedMeta] = useState<{ meta: MetadataSummary; exif?: Uint8Array } | undefined>();

  const makeThumb = useCallback(async (d: VisualDoc) => {
    const s = storeRef.current;
    if (d.mode === "retouch") return retouchThumb.current?.() ?? undefined;
    if (!s || !d.pages[0]) return undefined;
    const blob = await exportRaster(
      d,
      0,
      { format: "webp", scale: 1, transparent: false, quality: 0.8 },
      makeExportEnv(d, s.readAsset),
    );
    const th = await makeThumbnail(blob, 256, "image/webp");
    return { bytes: th.bytes, mime: th.mime };
  }, []);

  const store = useVisualStore({
    initial,
    secret: vaultSecret,
    persist: session
      ? { id: session.id, isNew: session.isNew, onSaved: (_d, size) => sync.onSaved(_d, size) }
      : undefined,
    makeThumb,
  });
  storeRef.current = store;
  const { doc } = store;

  // --- État d'interface -----------------------------------------------------------------------------
  const [pageIndex, setPageIndex] = useState(0);
  const [selIds, setSelIds] = useState<string[]>([]);
  const [tool, setTool] = useState<Tool>("select");
  const [shapeKind, setShapeKind] = useState<ShapeKind>("star");
  const [grid, setGrid] = useState(false);
  const [rulers, setRulers] = useState(true);
  const [snap, setSnap] = useState(true);
  const [panel, setPanel] = useState<PanelTab>("props");
  const [editingId, setEditingId] = useState<string | undefined>();
  const [cropId, setCropId] = useState<string | undefined>();
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [exportOpen, setExportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [mine, setMine] = useState<UserTemplate[]>([]);
  const canvas = useRef<CanvasHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pickTarget = useRef<string | "insert">("insert");

  const notify = useCallback((m: string) => {
    setMessage(m);
    announce(m);
    window.setTimeout(() => setMessage((cur) => (cur === m ? "" : cur)), 6000);
  }, []);

  const pi = Math.min(pageIndex, doc.pages.length - 1);
  const page = doc.pages[pi]!;
  const pageRef = useRef(page);
  pageRef.current = page;
  const docRef = useRef(doc);
  docRef.current = doc;
  const byId = useMemo(() => new Map(page.layers.map((n) => [n.id, n])), [page.layers]);
  const selection = useMemo(
    () => selIds.filter((id) => byId.has(id) && byId.get(id)!.type !== "group"),
    [selIds, byId],
  );
  const selNodes = useMemo(() => selection.map((id) => byId.get(id)!), [selection, byId]);
  const selRef = useRef(selection);
  selRef.current = selection;
  const title = sync.title || t("visual.untitled");

  // Nouveau visuel vierge : on demande d'abord le format.
  const askedNew = useRef(false);
  useEffect(() => {
    if (askedNew.current || store.loading || store.loadError || store.recovery) return;
    askedNew.current = true;
    if (session?.isNew && !initial && isVisualPristine(doc)) {
      if (initialImage) void openImageBytesInRetouch(initialImage);
      else if (newMode === "retouch") setRetouchNew(true);
      else setNewOpen(true);
    }
  }, [store.loading, store.loadError, store.recovery]); // eslint-disable-line react-hooks/exhaustive-deps

  // Gabarits personnels.
  const refreshMine = useCallback(
    () => void listUserTemplates(vaultSecret).then(setMine, () => setMine([])),
    [vaultSecret],
  );
  useEffect(refreshMine, [refreshMine]);

  // --- Historique : gestes continus coalescés -------------------------------------------------------
  const liveOpen = useRef(false);
  const textLive = useRef(false);
  const editingRef = useRef(editingId);
  editingRef.current = editingId;

  const commit = useCallback(
    (fn: (d: VisualDoc) => VisualDoc) => {
      liveOpen.current = false;
      store.set(fn);
    },
    [store],
  );
  const liveUpdate = useCallback(
    (fn: (d: VisualDoc) => VisualDoc) => {
      if (!liveOpen.current) {
        store.checkpoint();
        liveOpen.current = true;
      }
      store.setQuiet(fn);
    },
    [store],
  );
  const endLive = useCallback(() => {
    liveOpen.current = false;
  }, []);

  const canvasUpdate = useCallback(
    (fn: (d: VisualDoc) => VisualDoc, quiet: boolean) => {
      if (!quiet) return commit(fn);
      // Frappe dans un texte déjà existant : un seul pas d'historique pour toute la session d'édition.
      if (editingRef.current && !textLive.current) {
        store.checkpoint();
        textLive.current = true;
      }
      store.setQuiet(fn);
    },
    [commit, store],
  );
  const setEditing = useCallback((id?: string, fresh = false) => {
    textLive.current = fresh && !!id;
    setEditingId(id);
  }, []);

  const patchSelected = useCallback(
    (p: Partial<VisualNode> | ((n: VisualNode) => Partial<VisualNode>), live = false) => {
      const nodes = selRef.current
        .map((id) => pageRef.current.layers.find((n) => n.id === id))
        .filter((n): n is VisualNode => !!n);
      if (!nodes.length) return;
      const patches = Object.fromEntries(nodes.map((n) => [n.id, typeof p === "function" ? p(n) : p]));
      const fn = (d: VisualDoc) => refreshGroups(patchNodes(d, pageRef.current.id, patches), pageRef.current.id);
      if (live) liveUpdate(fn);
      else commit(fn);
    },
    [commit, liveUpdate],
  );

  const insert = useCallback(
    (node: VisualNode, edit = false) => {
      commit((d) => addNodes(d, pageRef.current.id, [node]));
      setSelIds([node.id]);
      setEditing(edit ? node.id : undefined, true);
      setCropId(undefined);
    },
    [commit, setEditing],
  );

  // --- Images -----------------------------------------------------------------------------------------
  const importFiles = useCallback(
    async (files: File[], at?: { x: number; y: number }, replaceId?: string) => {
      const page0 = artboardPx(docRef.current.artboard);
      for (const file of files) {
        try {
          notify(t("visual.image.importing"));
          const r = await importImageFile(file, docRef.current.assets);
          await store.addAssetBytes(r.asset, r.bytes);
          const target = replaceId
            ? pageRef.current.layers.find((n) => n.id === replaceId && n.type === "image")
            : undefined;
          if (target) {
            commit((d) =>
              patchNodes(d, pageRef.current.id, {
                [target.id]: {
                  assetId: r.asset.id,
                  crop: undefined,
                  alt: target.type === "image" ? target.alt : undefined,
                } as Partial<VisualNode>,
              }),
            );
            setSelIds([target.id]);
          } else {
            const k = Math.min(1, (page0.w * 0.6) / r.asset.width, (page0.h * 0.6) / r.asset.height);
            const w = Math.max(24, Math.round(r.asset.width * k));
            const h = Math.max(24, Math.round(r.asset.height * k));
            const cx = at?.x ?? page0.w / 2;
            const cy = at?.y ?? page0.h / 2;
            insert(newImage(r.asset, Math.round(cx - w / 2), Math.round(cy - h / 2), w, h));
          }
          notify([t("visual.image.imported", { name: r.asset.name }), ...r.warnings].join(" "));
        } catch (e) {
          notify(t("visual.image.error", { name: file.name, error: e instanceof Error ? e.message : String(e) }));
        }
      }
    },
    [commit, insert, notify, store, t],
  );
  const pickImages = useCallback((target: string | "insert" = "insert") => {
    pickTarget.current = target;
    fileInput.current?.click();
  }, []);

  useEffect(() => {
    if (tool === "image") {
      pickImages("insert");
      setTool("select");
    }
  }, [tool, pickImages]);

  const insertAsset = (a: AssetRef) => {
    const p0 = artboardPx(doc.artboard);
    const k = Math.min(1, (p0.w * 0.6) / a.width, (p0.h * 0.6) / a.height);
    const w = Math.round(a.width * k);
    const h = Math.round(a.height * k);
    insert(newImage(a, Math.round((p0.w - w) / 2), Math.round((p0.h - h) / 2), w, h));
  };

  const toggleCrop = () => {
    const n = selNodes[0];
    if (!n || n.type !== "image") return;
    if (cropId) return setCropId(undefined);
    const a = doc.assets.find((x) => x.id === n.assetId);
    if (!a) return;
    if (!n.crop) {
      const r = n.w / n.h;
      const ir = a.width / a.height;
      const crop =
        ir > r ? { w: r / ir, h: 1, x: (1 - r / ir) / 2, y: 0 } : { w: 1, h: ir / r, x: 0, y: (1 - ir / r) / 2 };
      commit((d) => patchNodes(d, page.id, { [n.id]: { crop } as Partial<VisualNode> }));
    }
    setCropId(n.id);
  };
  useEffect(() => {
    if (cropId && selection[0] !== cropId) setCropId(undefined);
  }, [selection, cropId]);
  useEffect(() => {
    if (editingId && !selection.includes(editingId)) setEditing(undefined);
  }, [selection, editingId, setEditing]);

  // --- Actions sur la sélection ------------------------------------------------------------------------
  const deleteSel = useCallback(() => {
    if (!selRef.current.length) return;
    commit((d) => removeNodes(d, pageRef.current.id, selRef.current));
    setSelIds([]);
  }, [commit]);
  const duplicateSel = useCallback(() => {
    if (!selRef.current.length) return;
    let ids: string[] = [];
    commit((d) => {
      const r = duplicateNodes(d, pageRef.current.id, selRef.current);
      ids = r.ids;
      return r.doc;
    });
    setTimeout(() => ids.length && setSelIds(ids), 0);
  }, [commit]);
  const copySel = useCallback(() => {
    const ns = selRef.current
      .map((id) => pageRef.current.layers.find((n) => n.id === id))
      .filter((n): n is VisualNode => !!n);
    if (ns.length) {
      clipboard = ns;
      notify(t("visual.copied"));
    }
  }, [notify, t]);
  const pasteNodes = useCallback(() => {
    if (!clipboard.length) return notify(t("visual.paste_empty"));
    const clones = cloneNodes(clipboard, () => newId(), 24, 24);
    commit((d) => addNodes(d, pageRef.current.id, clones));
    setSelIds(clones.map((c) => c.id));
    clipboard = clipboard.map((n) => ({ ...n, x: n.x + 24, y: n.y + 24 })); // collages successifs en cascade
  }, [commit, notify, t]);
  const groupSel = () => commit((d) => groupNodes(d, pageRef.current.id, selRef.current).doc);
  const ungroupSel = () => {
    const gids = [
      ...new Set(
        selRef.current
          .map((id) => pageRef.current.layers.find((n) => n.id === id)?.groupId)
          .filter((g): g is string => !!g),
      ),
    ];
    if (gids.length) commit((d) => ungroupNodes(d, pageRef.current.id, gids));
  };

  const nudgeTimer = useRef<number | undefined>(undefined);
  const nudge = (dx: number, dy: number) => {
    if (!selRef.current.length) return;
    if (!liveOpen.current) {
      store.checkpoint();
      liveOpen.current = true;
    }
    store.setQuiet((d) => moveNodes(d, pageRef.current.id, selRef.current, dx, dy));
    window.clearTimeout(nudgeTimer.current);
    nudgeTimer.current = window.setTimeout(() => (liveOpen.current = false), 600);
  };

  // --- Pages -------------------------------------------------------------------------------------------
  const pageAdd = () => {
    let id = "";
    commit((d) => {
      const r = addPage(d, pageRef.current.id);
      id = r.pageId;
      return r.doc;
    });
    setTimeout(() => setPageIndex(Math.min(pi + 1, docRef.current.pages.length)), 0);
    void id;
  };
  const pageDuplicate = (i: number) => {
    commit((d) => duplicatePage(d, d.pages[i]!.id).doc);
    setPageIndex(i + 1);
  };
  const pageRemove = async (i: number) => {
    if (doc.pages.length <= 1) return notify(t("visual.pages.last_min"));
    if (
      doc.pages[i]!.layers.length &&
      !(await dialogs.confirm({
        title: t("visual.pages.delete"),
        message: doc.pages[i]!.name,
        confirmLabel: t("visual.pages.delete"),
      }))
    )
      return;
    commit((d) => removePage(d, d.pages[i]!.id));
    setPageIndex(Math.max(0, Math.min(i, doc.pages.length - 2)));
    setSelIds([]);
  };
  const pageMove = (from: number, to: number) => {
    commit((d) => movePage(d, d.pages[from]!.id, to));
    setPageIndex(to);
  };
  const goPage = (i: number) => {
    setPageIndex(Math.max(0, Math.min(doc.pages.length - 1, i)));
    setSelIds([]);
    setEditing(undefined);
  };

  // --- Gabarits, marque ----------------------------------------------------------------------------------
  const applyTemplate = async (tpl: Template) => {
    const has = doc.pages.some((p) => p.layers.length);
    if (
      has &&
      !(await dialogs.confirm({
        title: tpl.name,
        message: t("visual.templates.replace_warning"),
        confirmLabel: t("visual.templates.use", { name: tpl.name }),
      }))
    )
      return;
    const inst = instantiateTemplate(tpl, doc.brand);
    commit(() => ({
      ...inst,
      assets: doc.assets,
      brand: doc.brand ?? inst.brand,
      textStyles: inst.textStyles ?? doc.textStyles,
    }));
    setPageIndex(0);
    setSelIds([]);
    setPanel("props");
    setTimeout(() => canvas.current?.fit(), 50);
  };
  const saveAsTemplate = async () => {
    const name = await dialogs.prompt({
      title: t("visual.save_template"),
      label: t("visual.save_template_name"),
      defaultValue: title,
    });
    if (!name?.trim()) return;
    await saveUserTemplate(docToTemplate(doc, name.trim()), vaultSecret);
    refreshMine();
    notify(t("visual.save_template_done", { name: name.trim() }));
  };
  const setBrand = (fn: (b: NonNullable<VisualDoc["brand"]>) => NonNullable<VisualDoc["brand"]>) =>
    commit((d) => ({ ...d, brand: fn(d.brand ?? { colors: [], fonts: [], logos: [] }) }));
  const applyColor = (c: string) =>
    patchSelected((n) =>
      n.type === "text"
        ? { style: { ...n.style, color: c, textStyleId: undefined } }
        : n.type === "rect" || n.type === "ellipse" || n.type === "path"
          ? ({ fill: { type: "solid", color: c } } as Partial<VisualNode>)
          : {},
    );

  const createNew = (o: NewDocOptions) => {
    setNewOpen(false);
    store.replaceDoc(createVisualDoc(o));
    setPageIndex(0);
    setTimeout(() => canvas.current?.fit(), 50);
  };

  // --- Retouche : création, ouverture, bascule d'onglet --------------------------------------------------------------
  /** Fait de la session fournie le contenu raster du visuel (mode « retouch ») ; RetouchView la reprend telle quelle. */
  const enterRetouch = (rs: RasterSession) => {
    handoff.current = { session: rs };
    const { width, height, dpi } = rs.doc;
    store.set((d) => ({
      ...d,
      mode: "retouch" as const,
      raster: rs.doc,
      ...(d.pages.every((p) => p.layers.length === 0)
        ? { artboard: { width, height, unit: "px" as const, dpi, background: "#ffffff" } }
        : {}),
    }));
    setRetouchNew(false);
  };
  const createRetouch = async (o: {
    width: number;
    height: number;
    dpi: number;
    background: [number, number, number, number];
  }) => {
    try {
      const { RasterSession } = await import("../raster/engine/session");
      enterRetouch(RasterSession.create({ width: o.width, height: o.height, dpi: o.dpi, background: o.background }));
    } catch (e) {
      void dialogs.alert({ title: t("raster.view.load_error"), message: e instanceof Error ? e.message : String(e) });
    }
  };
  async function openImageBytesInRetouch(file: { name: string; bytes: Uint8Array }) {
    try {
      const { openImageFile } = await import("../raster/io/open");
      const { session: rs, opened } = await openImageFile(file);
      setOpenedMeta({ meta: opened.meta, ...(opened.exif ? { exif: opened.exif } : {}) });
      enterRetouch(rs);
    } catch (e) {
      void dialogs.alert({ title: t("raster.view.load_error"), message: e instanceof Error ? e.message : String(e) });
      setRetouchNew(true);
    }
  }
  const openImageInRetouch = async (f: File) =>
    openImageBytesInRetouch({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  const toRetouch = () => {
    if (docRef.current.raster) store.set((d) => ({ ...d, mode: "retouch" as const }));
    else setRetouchNew(true);
  };
  const toDesign = async () => {
    await store.flush(); // fige les pixels AVANT de quitter : le crochet d'écriture ne doit plus ramener le mode « retouch »
    store.setBeforeFlush(null);
    handoff.current = null;
    store.set((d) => ({ ...d, mode: "design" as const }));
  };

  const saveElium = async () => {
    await store.flush();
    const current = store.getDoc(); // à jour même en Retouche (les pixels viennent d'être figés)
    const assets = new Map<string, Uint8Array>();
    for (const a of current.assets) {
      const b = await store.readAsset(a.id);
      if (b) assets.set(a.id, b);
    }
    const name = await dialogs.prompt({
      title: t("visual.save_elium"),
      label: t("visual.save_template_name"),
      defaultValue: title,
    });
    if (name === null) return;
    await onExportElium?.({ doc: current, assets }, name.trim() || title);
  };

  // --- Clavier ------------------------------------------------------------------------------------------------
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isField(e.target) || e.nativeEvent.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod) {
      if (k === "z") return (e.preventDefault(), e.shiftKey ? store.redo() : store.undo());
      if (k === "y") return (e.preventDefault(), store.redo());
      if (k === "s") return (e.preventDefault(), void store.flush());
      if (k === "d") return (e.preventDefault(), duplicateSel());
      if (k === "g") return (e.preventDefault(), e.shiftKey ? ungroupSel() : groupSel());
      if (k === "a")
        return (
          e.preventDefault(),
          setSelIds(page.layers.filter((n) => n.visible && !n.locked && n.type !== "group").map((n) => n.id))
        );
      if (k === "c") return (e.preventDefault(), copySel());
      if (k === "x") return (e.preventDefault(), copySel(), deleteSel());
      if (k === "v") return; // géré par l'événement `paste` (images du presse-papiers comprises)
      if (k === "0") return (e.preventDefault(), canvas.current?.fit());
      if (k === "1") return (e.preventDefault(), canvas.current?.zoomTo(1));
      if (k === "=" || k === "+") return (e.preventDefault(), canvas.current?.zoomBy(1.25));
      if (k === "-") return (e.preventDefault(), canvas.current?.zoomBy(0.8));
      return;
    }
    switch (e.key) {
      case "Delete":
      case "Backspace":
        return (e.preventDefault(), deleteSel());
      case "Escape":
        if (cropId) setCropId(undefined);
        else if (tool !== "select") setTool("select");
        else setSelIds([]);
        return;
      case "Enter": {
        const n = selNodes[0];
        if (selNodes.length === 1 && n?.type === "text" && !n.locked) {
          e.preventDefault();
          setEditing(n.id);
        }
        return;
      }
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown": {
        if (!selection.length) return;
        e.preventDefault();
        const d = e.shiftKey ? 10 : 1;
        return nudge(
          e.key === "ArrowLeft" ? -d : e.key === "ArrowRight" ? d : 0,
          e.key === "ArrowUp" ? -d : e.key === "ArrowDown" ? d : 0,
        );
      }
      case "PageUp":
        return (e.preventDefault(), goPage(pi - 1));
      case "PageDown":
        return (e.preventDefault(), goPage(pi + 1));
      case "?":
        return setShortcutsOpen(true);
    }
    const map: Record<string, Tool> = { v: "select", t: "text", r: "rect", o: "ellipse", l: "line", h: "hand" };
    if (!e.altKey && map[k]) return (e.preventDefault(), setTool(map[k]!));
    if (k === "g" && !e.altKey) return (e.preventDefault(), setGrid((g) => !g));
  };

  const onPaste = (e: React.ClipboardEvent) => {
    if (isField(e.target)) return;
    const files = importImagesFromClipboard(e.nativeEvent);
    e.preventDefault();
    if (files.length) void importFiles(files);
    else pasteNodes();
  };

  // --- Commandes (palette) ----------------------------------------------------------------------------------
  const latest = useRef({ undo: store.undo, redo: store.redo, flush: store.flush, saveElium });
  latest.current = { undo: store.undo, redo: store.redo, flush: store.flush, saveElium };
  const commands = useMemo<AppCommand[]>(
    () => [
      { id: "visual.undo", label: t("visual.undo"), group: "module", hint: "Ctrl+Z", run: () => latest.current.undo() },
      {
        id: "visual.redo",
        label: t("visual.redo"),
        group: "module",
        hint: "Ctrl+Maj+Z",
        run: () => latest.current.redo(),
      },
      {
        id: "visual.save",
        label: t("visual.save"),
        group: "file",
        shortcutId: "save",
        run: () => void latest.current.flush(),
      },
      { id: "visual.export", label: t("visual.export"), group: "file", run: () => setExportOpen(true) },
      ...(onExportElium
        ? [
            {
              id: "visual.elium",
              label: t("visual.save_elium"),
              group: "file" as const,
              run: () => void latest.current.saveElium(),
            },
          ]
        : []),
      { id: "visual.page_add", label: t("visual.pages.add"), group: "module", run: () => pageAdd() },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t],
  );
  useRegisterCommands("visual", commands);

  // --- Rendu ------------------------------------------------------------------------------------------------------
  if (store.loadError)
    return (
      <div className="vs-fatal" role="alert">
        <h2>{t("visual.load_error_title")}</h2>
        <p>{t("visual.load_error_body", { error: store.loadError })}</p>
        <button type="button" className="eb eb--sm eb--primary" onClick={onHome}>
          {t("visual.home")}
        </button>
      </div>
    );
  if (store.loading) return <div className="vs-fatal">{t("visual.loading")}</div>;

  const editingNode = editingId ? byId.get(editingId) : undefined;
  const inRetouch = doc.mode === "retouch" && !!doc.raster;
  const tabs = (
    <div className="vs-modes" role="tablist" aria-label={t("visual.tabs_label")}>
      <button
        type="button"
        role="tab"
        aria-selected={!inRetouch}
        className={`vs-mode${inRetouch ? "" : " is-on"}`}
        onClick={() => inRetouch && void toDesign()}
      >
        {t("visual.tab.studio")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={inRetouch}
        className={`vs-mode${inRetouch ? " is-on" : ""}`}
        onClick={() => !inRetouch && toRetouch()}
      >
        {t("visual.tab.retouch")}
      </button>
    </div>
  );
  const recoveryBanner = store.recovery && (
    <div className="vs-banner" role="alertdialog" aria-label={t("visual.recover_title")}>
      <div>
        <strong>{t("visual.recover_title")}</strong>{" "}
        {t("visual.recover_body", { date: new Date(store.recovery.at).toLocaleString() })}
      </div>
      <button type="button" className="eb eb--sm eb--primary" onClick={store.restoreRecovery}>
        {t("visual.recover_restore")}
      </button>
      <button type="button" className="eb eb--sm eb--outline" onClick={store.ignoreRecovery}>
        {t("visual.recover_ignore")}
      </button>
    </div>
  );
  const driveExtra = session ? (
    <>
      {onExportElium && (
        <button type="button" className="eb eb--sm eb--outline" onClick={() => void saveElium()}>
          {t("visual.save_elium")}
        </button>
      )}
      <SaveToDriveButton
        itemId={session.id}
        variant="outline"
        beforeSave={async () => {
          const size = await store.flush();
          if (size !== undefined) await sync.registerNow(size);
          return size === undefined ? undefined : session.id;
        }}
        onDone={(_ok, m) => void dialogs.alert({ title: "Drive", message: m })}
      />
    </>
  ) : undefined;
  const retouchDialog = retouchNew && (
    <Suspense fallback={null}>
      <NewRetouchDialog
        onCreate={(o) => void createRetouch(o)}
        onOpenFile={(f) => void openImageInRetouch(f)}
        onCancel={() => (session?.isNew && isVisualPristine(doc) ? onHome() : setRetouchNew(false))}
      />
    </Suspense>
  );

  if (inRetouch)
    return (
      <Suspense fallback={<div className="vs-fatal">{t("raster.view.loading")}</div>}>
        {store.recovery ? (
          <div className="vs-root">{recoveryBanner}</div>
        ) : (
          <RetouchView
            key="retouch"
            store={store}
            title={title}
            bar={{
              onRename: session ? () => void sync.rename() : undefined,
              onHome,
              tabs,
              extra: driveExtra,
              onShortcuts: () => undefined,
            }}
            openedMeta={openedMeta}
            registerThumb={registerThumb}
            handoff={handoff}
          />
        )}
      </Suspense>
    );
  if (retouchNew && isVisualPristine(doc) && (newMode === "retouch" || initialImage))
    return <div className="vs-root">{retouchDialog}</div>;

  return (
    <div className="vs-root" ref={root} onKeyDown={onKeyDown} onPaste={onPaste}>
      <TopBar
        title={title}
        onRename={session ? () => void sync.rename() : undefined}
        onHome={onHome}
        tabs={tabs}
        saveState={store.saveState}
        onSave={() => void store.flush()}
        canUndo={store.canUndo}
        canRedo={store.canRedo}
        onUndo={store.undo}
        onRedo={store.redo}
        zoom={zoom}
        onZoomIn={() => canvas.current?.zoomBy(1.25)}
        onZoomOut={() => canvas.current?.zoomBy(0.8)}
        onZoomFit={() => canvas.current?.fit()}
        onZoom100={() => canvas.current?.zoomTo(1)}
        grid={grid}
        onGrid={() => setGrid((g) => !g)}
        rulers={rulers}
        onRulers={() => setRulers((r) => !r)}
        snap={snap}
        onSnap={() => setSnap((s) => !s)}
        onShortcuts={() => setShortcutsOpen(true)}
        onExport={() => setExportOpen(true)}
        extra={driveExtra}
      />
      {recoveryBanner}
      <div className="vs-body">
        <ToolRail tool={tool} onTool={setTool} shapeKind={shapeKind} onShape={setShapeKind} />
        <div className="vs-center">
          <Canvas
            ref={canvas}
            doc={doc}
            page={page}
            selection={selection}
            onSelect={setSelIds}
            tool={tool}
            onTool={setTool}
            shapeKind={shapeKind}
            showGrid={grid}
            showRulers={rulers}
            snapOn={snap}
            assetUrl={store.assetUrl}
            begin={store.checkpoint}
            update={canvasUpdate}
            insert={insert}
            editingId={editingNode?.type === "text" ? editingId : undefined}
            onEdit={(id) => setEditing(id)}
            cropId={cropId}
            onPickImage={(id) => pickImages(id)}
            onDropFiles={(files, at) =>
              void importFiles(
                files.filter((f) => f.type.startsWith("image/") || /\.(tiff?|avif|svg|webp|png|jpe?g)$/i.test(f.name)),
                at,
              )
            }
            onZoom={setZoom}
            onCursor={setCursor}
          />
          <VisualStatusBar
            doc={doc}
            selectionCount={selection.length}
            cursor={cursor}
            zoom={zoom}
            nodeCount={page.layers.length}
          />
        </div>
        <aside className="vs-side" aria-label={t("visual.panels")}>
          <div className="vs-side__tabs" role="tablist" aria-label={t("visual.panels")}>
            {PANEL_TABS.map((p) => (
              <button
                key={p}
                type="button"
                role="tab"
                id={`vs-tab-${p}`}
                aria-selected={panel === p}
                aria-controls={`vs-panel-${p}`}
                className={panel === p ? "is-on" : ""}
                onClick={() => setPanel(p)}
                onKeyDown={(e) => {
                  const i = PANEL_TABS.indexOf(p);
                  const next =
                    e.key === "ArrowRight"
                      ? PANEL_TABS[(i + 1) % PANEL_TABS.length]
                      : e.key === "ArrowLeft"
                        ? PANEL_TABS[(i + PANEL_TABS.length - 1) % PANEL_TABS.length]
                        : undefined;
                  if (next) {
                    e.preventDefault();
                    setPanel(next);
                    root.current?.querySelector<HTMLElement>(`#vs-tab-${next}`)?.focus();
                  }
                }}
              >
                {t(`visual.panel.${p}` as never)}
              </button>
            ))}
          </div>
          <div className="vs-side__body" role="tabpanel" id={`vs-panel-${panel}`} aria-labelledby={`vs-tab-${panel}`}>
            {panel === "props" && (
              <PropertiesPanel
                doc={doc}
                page={page}
                selected={selNodes}
                editingText={!!editingNode}
                cropping={!!cropId}
                patch={patchSelected}
                endLive={endLive}
                applyDoc={commit}
                onReplaceImage={(id) => pickImages(id)}
                onToggleCrop={toggleCrop}
              />
            )}
            {panel === "layers" && (
              <LayersPanel page={page} selection={selection} onSelect={setSelIds} applyDoc={commit} />
            )}
            {panel === "pages" && (
              <PagesPanel
                doc={doc}
                active={pi}
                onActive={goPage}
                onAdd={pageAdd}
                onDuplicate={pageDuplicate}
                onRemove={(i) => void pageRemove(i)}
                onMove={pageMove}
                assetUrl={store.assetUrl}
              />
            )}
            {panel === "assets" && (
              <AssetsPanel
                doc={doc}
                assetUrl={store.assetUrl}
                onImport={() => pickImages("insert")}
                onInsert={insertAsset}
                onToggleLogo={(id) =>
                  setBrand((b) => ({
                    ...b,
                    logos: b.logos.includes(id) ? b.logos.filter((x) => x !== id) : [...b.logos, id],
                  }))
                }
                brandColors={doc.brand?.colors ?? []}
                onAddColor={(c) =>
                  setBrand((b) => ({ ...b, colors: b.colors.includes(c) ? b.colors : [...b.colors, c] }))
                }
                onRemoveColor={(c) => setBrand((b) => ({ ...b, colors: b.colors.filter((x) => x !== c) }))}
                onApplyColor={applyColor}
              />
            )}
            {panel === "templates" && (
              <TemplatesPanel
                mine={mine}
                onUse={(tpl) => void applyTemplate(tpl)}
                onDeleteMine={(id) => void deleteUserTemplate(id).then(refreshMine)}
                onSaveCurrent={() => void saveAsTemplate()}
              />
            )}
          </div>
        </aside>
      </div>

      <input
        ref={fileInput}
        type="file"
        hidden
        multiple
        accept={acceptedImageTypes}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length)
            void importFiles(files, undefined, pickTarget.current === "insert" ? undefined : pickTarget.current);
        }}
      />
      <div className="vs-toast" role="status" aria-live="polite">
        {message}
      </div>
      {exportOpen && (
        <ExportDialog
          doc={doc}
          title={title}
          pageIndex={pi}
          readAsset={store.readAsset}
          onClose={() => setExportOpen(false)}
          onNotify={notify}
        />
      )}
      {shortcutsOpen && <ShortcutsSheet onClose={() => setShortcutsOpen(false)} />}
      {newOpen && <NewVisualDialog onCreate={createNew} onCancel={() => setNewOpen(false)} />}
      {retouchDialog}
    </div>
  );
}
