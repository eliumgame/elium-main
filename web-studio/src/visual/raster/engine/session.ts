/**
 * RasterSession — l'état vivant d'un document Retouche ouvert : métadonnées (`RasterDoc`), pixels (une grille de tuiles
 * par calque raster, une par masque), sélection et historique. Toutes les opérations de calques passent par ici, chacune
 * empile UNE entrée d'historique. Pur (aucun DOM) : testable sous Node.
 */
import {
  createRasterDoc,
  newAdjustmentLayer,
  newRasterLayer,
  assertCanAddLayer,
  assertRasterSize,
  type AdjustmentParams,
  type RasterDoc,
  type RasterLayer,
} from "../model/doc";
import { RasterHistory } from "../model/history";
import { TILE, TileGrid, unionRects } from "../model/tiles";
import type { Selection } from "../model/selection";
import { createPixmap, type Pixmap, type Rect } from "./pixmap";
import { composeAll, composeRect, type ComposeSource } from "./compose";
import { compositeOver } from "./blend";
import { applyAdjustment } from "../filters/adjust";
import { newId } from "../../model/doc";

export type SessionEvent =
  /** Pixels modifiés dans `area` (undefined = tout). */
  | { kind: "pixels"; area: Rect | null | undefined }
  /** Calques ajoutés/supprimés/réordonnés ou propriétés changées. */
  | { kind: "structure" }
  | { kind: "selection" };

const FULL = (w: number, h: number): Rect => ({ x: 0, y: 0, w, h });

export class RasterSession implements ComposeSource {
  doc: RasterDoc;
  readonly grids = new Map<string, TileGrid>();
  readonly masks = new Map<string, TileGrid>();
  selection: Selection | undefined;
  readonly history: RasterHistory;
  /** Incrémenté à chaque changement (abonnement React, détection de « modifié »). */
  version = 0;
  private listeners = new Set<(e: SessionEvent) => void>();

  constructor(doc: RasterDoc, history = new RasterHistory()) {
    this.doc = doc;
    this.history = history;
    history.onChange((area) => {
      this.emit({ kind: "structure" });
      this.emit({ kind: "pixels", area });
    });
  }

  /** Nouveau document : un calque d'arrière-plan, rempli d'une couleur si demandé. */
  static create(o: {
    width: number;
    height: number;
    dpi?: number;
    background?: [number, number, number, number];
    name?: string;
  }): RasterSession {
    const doc = createRasterDoc({
      width: o.width,
      height: o.height,
      ...(o.dpi ? { dpi: o.dpi } : {}),
      ...(o.name ? { name: o.name } : {}),
    });
    const s = new RasterSession(doc);
    const g = new TileGrid(doc.width, doc.height);
    if (o.background) g.clear(o.background);
    g.clearDirty();
    s.grids.set(doc.layers[0]!.id, g);
    return s;
  }

  /** Ouvre une image : calque d'arrière-plan contenant les pixels. */
  static fromPixmap(
    p: Pixmap,
    o: { dpi?: number; name?: string; source?: { name: string; mime: string } } = {},
  ): RasterSession {
    assertRasterSize(p.width, p.height);
    const doc = createRasterDoc({
      width: p.width,
      height: p.height,
      ...(o.dpi ? { dpi: o.dpi } : {}),
      name: o.name ?? "Arrière-plan",
    });
    if (o.source) doc.source = o.source;
    const s = new RasterSession(doc);
    s.grids.set(doc.layers[0]!.id, TileGrid.fromPixmap(p));
    return s;
  }

  // --- ComposeSource -----------------------------------------------------------------------------
  grid(id: string): TileGrid | undefined {
    return this.grids.get(id);
  }
  mask(id: string): TileGrid | undefined {
    return this.masks.get(id);
  }

  // --- Événements ----------------------------------------------------------------------------------
  subscribe(fn: (e: SessionEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(e: SessionEvent): void {
    this.version++;
    for (const l of this.listeners) l(e);
  }
  /** À appeler après avoir modifié des pixels (outil, filtre) pour rafraîchir l'affichage. */
  pixelsChanged(area: Rect | null | undefined): void {
    this.emit({ kind: "pixels", area });
  }

  // --- Accès ------------------------------------------------------------------------------------
  layer(id: string): RasterLayer | undefined {
    return this.doc.layers.find((l) => l.id === id);
  }
  indexOf(id: string): number {
    return this.doc.layers.findIndex((l) => l.id === id);
  }
  get active(): RasterLayer {
    return this.layer(this.doc.activeLayerId) ?? this.doc.layers[this.doc.layers.length - 1]!;
  }
  /** Grille de pixels d'un calque raster (créée vide au besoin). */
  gridOf(id: string): TileGrid {
    let g = this.grids.get(id);
    if (!g) this.grids.set(id, (g = new TileGrid(this.doc.width, this.doc.height)));
    return g;
  }
  compose(rect: Rect, opts?: { until?: number; skipLayerId?: string }): Pixmap {
    return composeRect(this, rect, opts);
  }
  composeAll(): Pixmap {
    return composeAll(this);
  }

  /** Mémoire de pixels réellement allouée (calques + masques), pour la jauge. */
  memoryBytes(): number {
    let n = 0;
    for (const g of this.grids.values()) n += g.memoryBytes();
    for (const g of this.masks.values()) n += g.memoryBytes();
    return n;
  }

  private setLayers(layers: RasterLayer[], active?: string): void {
    this.doc = { ...this.doc, layers, activeLayerId: active ?? this.doc.activeLayerId };
  }

  // --- Calques ------------------------------------------------------------------------------------

  private insert(layer: RasterLayer, index: number, grid?: TileGrid, mask?: TileGrid): void {
    const layers = [...this.doc.layers];
    layers.splice(index, 0, layer);
    this.setLayers(layers, layer.id);
    if (grid) this.grids.set(layer.id, grid);
    if (mask) this.masks.set(layer.id, mask);
  }

  private remove(id: string): { layer: RasterLayer; index: number; grid?: TileGrid; mask?: TileGrid } {
    const index = this.indexOf(id);
    const layer = this.doc.layers[index]!;
    const grid = this.grids.get(id);
    const mask = this.masks.get(id);
    this.grids.delete(id);
    this.masks.delete(id);
    const layers = this.doc.layers.filter((l) => l.id !== id);
    const nextActive =
      this.doc.activeLayerId === id ? layers[Math.min(index, layers.length - 1)]!.id : this.doc.activeLayerId;
    this.setLayers(layers, nextActive);
    return { layer, index, ...(grid ? { grid } : {}), ...(mask ? { mask } : {}) };
  }

  private structural(
    label: string,
    undo: () => void,
    redo: () => void,
    area: Rect | null | undefined = undefined,
  ): void {
    this.history.pushCommand(
      label,
      () => (undo(), area),
      () => (redo(), area),
    );
    this.emit({ kind: "structure" });
    this.emit({ kind: "pixels", area });
  }

  setActive(id: string): void {
    if (!this.layer(id) || id === this.doc.activeLayerId) return;
    this.doc = { ...this.doc, activeLayerId: id };
    this.emit({ kind: "structure" });
  }

  addLayer(name?: string, over: Partial<RasterLayer> = {}): RasterLayer {
    assertCanAddLayer(this.doc);
    const layer = newRasterLayer(name ?? `Calque ${this.doc.layers.length + 1}`, over);
    const index = this.indexOf(this.doc.activeLayerId) + 1;
    const grid = new TileGrid(this.doc.width, this.doc.height);
    const prevActive = this.doc.activeLayerId;
    this.insert(layer, index, grid);
    this.structural(
      "Nouveau calque",
      () => (this.remove(layer.id), (this.doc = { ...this.doc, activeLayerId: prevActive })),
      () => this.insert(layer, index, grid),
      null,
    );
    return layer;
  }

  addAdjustment(adj: AdjustmentParams, name?: string): RasterLayer {
    if (this.doc.layers.length >= 16) assertCanAddLayer(this.doc, 0);
    const layer = newAdjustmentLayer(adj, name ?? adj.type);
    const index = this.indexOf(this.doc.activeLayerId) + 1;
    const prevActive = this.doc.activeLayerId;
    this.insert(layer, index);
    this.structural(
      "Calque de réglage",
      () => (this.remove(layer.id), (this.doc = { ...this.doc, activeLayerId: prevActive })),
      () => this.insert(layer, index),
    );
    return layer;
  }

  /** Remplace les paramètres d'un calque de réglage (annulable). */
  setAdjustment(id: string, adj: AdjustmentParams): void {
    const l = this.layer(id);
    if (!l || l.kind !== "adjustment") return;
    this.updateLayer(id, { adjustment: adj }, "Réglage");
  }

  duplicateLayer(id: string): RasterLayer | undefined {
    const src = this.layer(id);
    if (!src) return undefined;
    assertCanAddLayer(this.doc, src.kind === "raster" ? this.doc.width * this.doc.height * 4 : 0);
    const copy: RasterLayer = { ...src, id: newId("l"), name: `${src.name} copie` };
    const index = this.indexOf(id) + 1;
    const g = this.grids.get(id);
    const m = this.masks.get(id);
    const grid = g ? cloneGrid(g) : undefined;
    const mask = m ? cloneGrid(m) : undefined;
    const prevActive = this.doc.activeLayerId;
    this.insert(copy, index, grid, mask);
    this.structural(
      "Dupliquer le calque",
      () => (this.remove(copy.id), (this.doc = { ...this.doc, activeLayerId: prevActive })),
      () => this.insert(copy, index, grid, mask),
    );
    return copy;
  }

  deleteLayer(id: string): boolean {
    if (this.doc.layers.length <= 1 || !this.layer(id)) return false;
    const prevActive = this.doc.activeLayerId;
    const rec = this.remove(id);
    this.structural(
      "Supprimer le calque",
      () => (
        this.insert(rec.layer, rec.index, rec.grid, rec.mask),
        (this.doc = { ...this.doc, activeLayerId: prevActive })
      ),
      () => this.remove(id),
    );
    return true;
  }

  moveLayer(id: string, toIndex: number): void {
    const from = this.indexOf(id);
    const to = Math.max(0, Math.min(this.doc.layers.length - 1, toIndex));
    if (from < 0 || from === to) return;
    const order = (a: number, b: number) => {
      const layers = [...this.doc.layers];
      const [l] = layers.splice(a, 1);
      layers.splice(b, 0, l!);
      this.setLayers(layers);
    };
    order(from, to);
    this.structural(
      "Réorganiser les calques",
      () => order(to, from),
      () => order(from, to),
    );
  }

  /** Modifie des propriétés (nom, visibilité, verrou, opacité, mode, détourage, étiquette, réglage), annulable. */
  updateLayer(id: string, patch: Partial<Omit<RasterLayer, "id" | "kind">>, label = "Propriétés du calque"): void {
    const l = this.layer(id);
    if (!l) return;
    const before: Partial<RasterLayer> = {};
    for (const k of Object.keys(patch) as Array<keyof RasterLayer>) (before as Record<string, unknown>)[k] = l[k];
    const apply = (p: Partial<RasterLayer>) =>
      this.setLayers(this.doc.layers.map((x) => (x.id === id ? { ...x, ...p } : x)));
    apply(patch);
    this.structural(
      label,
      () => apply(before),
      () => apply(patch),
    );
  }

  /** Déplacement interactif d'un calque : met à jour le décalage SANS historique (aperçu). Finir par `commitMove`. */
  moveLive(id: string, offset: { x: number; y: number }): void {
    this.setLayers(
      this.doc.layers.map((l) =>
        l.id === id ? { ...l, offset: { x: Math.round(offset.x), y: Math.round(offset.y) } } : l,
      ),
    );
    this.emit({ kind: "pixels", area: undefined });
  }

  /** Enregistre le déplacement fait avec `moveLive` en UNE entrée d'historique (`before` = décalage de départ). */
  commitMove(id: string, before: { x: number; y: number }): void {
    const after = this.layer(id)?.offset ?? { x: 0, y: 0 };
    if (after.x === before.x && after.y === before.y) return;
    const apply = (o: { x: number; y: number }) =>
      this.setLayers(this.doc.layers.map((l) => (l.id === id ? { ...l, offset: o } : l)));
    this.history.pushCommand(
      "Déplacer le calque",
      () => (apply(before), undefined),
      () => (apply(after), undefined),
    );
    this.emit({ kind: "structure" });
  }

  // --- Masques -------------------------------------------------------------------------------------

  /** Ajoute un masque (blanc = tout visible), ou issu de la sélection courante. */
  addMask(id: string, fromSelection = false): TileGrid | undefined {
    const l = this.layer(id);
    if (!l || this.masks.has(id)) return this.masks.get(id);
    const mask = new TileGrid(this.doc.width, this.doc.height, [255, 255, 255, 255]);
    const sel = fromSelection ? this.selection : undefined;
    if (sel) {
      const px = createPixmap(this.doc.width, this.doc.height);
      for (let i = 0; i < sel.mask.length; i++) {
        const v = sel.mask[i]!;
        px.data[i * 4] = px.data[i * 4 + 1] = px.data[i * 4 + 2] = v;
        px.data[i * 4 + 3] = 255;
      }
      mask.writeRect(FULL(this.doc.width, this.doc.height), px);
      mask.clearDirty();
    }
    this.masks.set(id, mask);
    this.structural(
      "Ajouter un masque",
      () => this.masks.delete(id),
      () => this.masks.set(id, mask),
    );
    return mask;
  }

  removeMask(id: string): void {
    const m = this.masks.get(id);
    if (!m) return;
    this.masks.delete(id);
    this.structural(
      "Supprimer le masque",
      () => this.masks.set(id, m),
      () => this.masks.delete(id),
    );
  }

  /** Applique le masque aux pixels du calque (canal alpha) puis le supprime. */
  applyMask(id: string): void {
    const m = this.masks.get(id);
    const g = this.grids.get(id);
    if (!m || !g) return;
    this.history.group("Appliquer le masque", () => {
      const tx = this.history.begin("Appliquer le masque");
      tx.touchAll(g);
      for (const key of g.keysInRect(FULL(this.doc.width, this.doc.height))) {
        const r = g.tileRect(key);
        const px = g.readRect(r);
        const mk = m.readRect(r);
        for (let i = 0; i < px.data.length; i += 4) px.data[i + 3] = Math.round((px.data[i + 3]! * mk.data[i]!) / 255);
        g.writeRect(r, px);
      }
      tx.commit();
      this.removeMask(id);
    });
    this.emit({ kind: "pixels", area: undefined });
  }

  // --- Fusion / aplatissement ---------------------------------------------------------------------

  /** Fusionne un calque avec celui du dessous (raster sur raster ; un réglage s'applique aux pixels du dessous). */
  mergeDown(id: string): boolean {
    const i = this.indexOf(id);
    if (i <= 0) return false;
    const upper = this.doc.layers[i]!;
    const lower = this.doc.layers[i - 1]!;
    if (lower.kind !== "raster") return false;
    const lg = this.gridOf(lower.id);
    this.history.group("Fusionner vers le bas", () => {
      const tx = this.history.begin("Fusionner vers le bas");
      tx.touchAll(lg);
      for (const key of lg.keysInRect(FULL(this.doc.width, this.doc.height))) {
        const r = lg.tileRect(key);
        // Marge pour les réglages à voisinage (flou…) : on lit un peu autour de la tuile.
        const pad = upper.kind === "adjustment" ? 8 : 0;
        const big = { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 };
        let under = lg.readRect(big);
        if (upper.kind === "raster") {
          const ug = this.grids.get(upper.id);
          if (!ug || !ug.tileCount) continue;
          const off = upper.offset ?? { x: 0, y: 0 };
          const src = ug.readRect({ x: r.x - off.x, y: r.y - off.y, w: r.w, h: r.h });
          const mk = this.masks.get(upper.id);
          const mask =
            mk && upper.maskEnabled !== false
              ? mk.readRect({ x: r.x - off.x, y: r.y - off.y, w: r.w, h: r.h })
              : undefined;
          under = lg.readRect(r);
          compositeOver(under, src, {
            dx: 0,
            dy: 0,
            opacity: upper.opacity,
            mode: upper.blendMode,
            ...(mask ? { mask } : {}),
          });
          lg.writeRect(r, under);
        } else if (upper.adjustment) {
          const adjusted = applyAdjustment(under, upper.adjustment);
          const mk = this.masks.get(upper.id);
          const mask = mk && upper.maskEnabled !== false ? mk.readRect(r) : undefined;
          for (let y = 0; y < r.h; y++)
            for (let x = 0; x < r.w; x++) {
              const k = ((y + pad) * big.w + (x + pad)) * 4;
              const s = upper.opacity * (mask ? mask.data[(y * r.w + x) * 4]! / 255 : 1);
              for (let c = 0; c < 3; c++)
                under.data[k + c] = under.data[k + c]! + (adjusted.data[k + c]! - under.data[k + c]!) * s;
            }
          lg.writeRect(r, cropFrom(under, big.w, pad, r));
        }
      }
      tx.commit();
      this.deleteLayer(id);
    });
    this.emit({ kind: "pixels", area: undefined });
    return true;
  }

  /** Aplatit toutes les couches visibles en un seul calque (tuile par tuile : mémoire bornée). */
  flatten(): void {
    if (this.doc.layers.length <= 1 && this.doc.layers[0]?.kind === "raster" && !this.masks.size) return;
    const oldDoc = this.doc;
    const oldGrids = new Map(this.grids);
    const oldMasks = new Map(this.masks);
    const flat = new TileGrid(this.doc.width, this.doc.height);
    for (const key of flat.keysInRect(FULL(this.doc.width, this.doc.height))) {
      const r = flat.tileRect(key);
      flat.writeRect(r, composeRect(this, r));
    }
    flat.clearDirty();
    const layer = newRasterLayer("Arrière-plan");
    const apply = (doc: RasterDoc, grids: Map<string, TileGrid>, masks: Map<string, TileGrid>) => {
      this.doc = doc;
      this.grids.clear();
      this.masks.clear();
      for (const [k, v] of grids) this.grids.set(k, v);
      for (const [k, v] of masks) this.masks.set(k, v);
    };
    const newDoc: RasterDoc = { ...oldDoc, layers: [layer], activeLayerId: layer.id };
    apply(newDoc, new Map([[layer.id, flat]]), new Map());
    this.history.push({
      label: "Aplatir l'image",
      at: Date.now(),
      bytes: [...oldGrids.values()].reduce((n, g) => n + g.memoryBytes(), 0),
      undo: () => (apply(oldDoc, oldGrids, oldMasks), undefined),
      redo: () => (apply(newDoc, new Map([[layer.id, flat]]), new Map()), undefined),
    });
    this.emit({ kind: "structure" });
    this.emit({ kind: "pixels", area: undefined });
  }

  // --- Sélection ------------------------------------------------------------------------------------

  setSelection(sel: Selection | undefined, label = "Sélection"): void {
    const before = this.selection;
    if (before === sel) return;
    this.selection = sel;
    this.history.pushCommand(
      label,
      () => ((this.selection = before), this.emit({ kind: "selection" }), null),
      () => ((this.selection = sel), this.emit({ kind: "selection" }), null),
      (sel?.mask.byteLength ?? 0) + (before?.mask.byteLength ?? 0) > 0 ? (sel?.mask.byteLength ?? 0) : 0,
    );
    this.emit({ kind: "selection" });
  }

  // --- Géométrie globale --------------------------------------------------------------------------

  /**
   * Remplace TOUS les calques par de nouvelles grilles (recadrage, redimensionnement, rotation, redressement…).
   * `map` reçoit la grille d'un calque (ou masque) et renvoie la grille transformée aux nouvelles dimensions.
   * Annulable : les anciennes grilles sont conservées (références, pas de copie).
   */
  transformAll(
    label: string,
    width: number,
    height: number,
    map: (g: TileGrid, isMask: boolean, layer: RasterLayer) => TileGrid,
    dpi?: number,
  ): void {
    assertRasterSize(width, height);
    const oldDoc = this.doc;
    const oldGrids = new Map(this.grids);
    const oldMasks = new Map(this.masks);
    const oldSel = this.selection;
    const nextGrids = new Map<string, TileGrid>();
    const nextMasks = new Map<string, TileGrid>();
    for (const l of this.doc.layers) {
      const g = this.grids.get(l.id);
      if (g) nextGrids.set(l.id, map(g, false, l));
      const m = this.masks.get(l.id);
      if (m) nextMasks.set(l.id, map(m, true, l));
    }
    const nextDoc: RasterDoc = { ...oldDoc, width, height, ...(dpi ? { dpi } : {}) };
    const apply = (
      doc: RasterDoc,
      grids: Map<string, TileGrid>,
      masks: Map<string, TileGrid>,
      sel: Selection | undefined,
    ) => {
      this.doc = doc;
      this.grids.clear();
      this.masks.clear();
      for (const [k, v] of grids) this.grids.set(k, v);
      for (const [k, v] of masks) this.masks.set(k, v);
      this.selection = sel;
    };
    apply(nextDoc, nextGrids, nextMasks, undefined);
    this.history.push({
      label,
      at: Date.now(),
      bytes: [...oldGrids.values(), ...oldMasks.values()].reduce((n, g) => n + g.memoryBytes(), 0),
      undo: () => (apply(oldDoc, oldGrids, oldMasks, oldSel), undefined),
      redo: () => (apply(nextDoc, nextGrids, nextMasks, undefined), undefined),
    });
    this.emit({ kind: "structure" });
    this.emit({ kind: "selection" });
    this.emit({ kind: "pixels", area: undefined });
  }

  /** Rectangle englobant le document (aide). */
  get bounds(): Rect {
    return FULL(this.doc.width, this.doc.height);
  }
}

export function cloneGrid(g: TileGrid): TileGrid {
  const out = new TileGrid(g.width, g.height, g.fill);
  const keys = g.keysInRect({ x: 0, y: 0, w: g.width, h: g.height });
  for (const k of keys) {
    const t = g.peekTile(k);
    if (t) out.tileForWrite(k).set(t);
  }
  out.clearDirty();
  return out;
}

function cropFrom(p: Pixmap, stride: number, pad: number, r: Rect): Pixmap {
  const out = createPixmap(r.w, r.h);
  for (let y = 0; y < r.h; y++) {
    const si = ((y + pad) * stride + pad) * 4;
    out.data.set(p.data.subarray(si, si + r.w * 4), y * r.w * 4);
  }
  return out;
}

export { TILE, unionRects };
