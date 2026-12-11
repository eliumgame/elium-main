/**
 * Historique par tuiles. Une entrée = un geste (trait de pinceau, filtre, déplacement…) :
 *  - transaction de tuiles : « avant » et « après » des seules tuiles touchées, pas une copie du document ;
 *  - ou commande structurelle (ajout/suppression/ordre de calques, propriétés) via `{ undo, redo }`.
 * Les gestes continus sont coalescés par construction (une transaction par geste). Limites : 100 pas et un budget
 * mémoire (256 Mio par défaut) ; au-delà, les plus anciennes entrées sont évincées. Pur : aucun DOM.
 */
import type { Rect } from "../engine/pixmap";
import { TileGrid, type TileSnapshot, unionRects } from "./tiles";

export const HISTORY_LIMIT = 100;
export const HISTORY_BUDGET_BYTES = 256 * 1024 * 1024;

export interface HistoryEntry {
  label: string;
  at: number;
  /** Mémoire retenue par l'entrée (octets). */
  bytes: number;
  /** Annule ; renvoie la zone à recomposer (null = rien de visuel, undefined = tout). */
  undo(): Rect | null | undefined;
  redo(): Rect | null | undefined;
}

export interface HistoryListener {
  /** Zone du document à recomposer après undo/redo/goto (undefined = tout). */
  (area: Rect | null | undefined): void;
}

const snapBytes = (s: TileSnapshot) => {
  let n = 0;
  for (const v of s.values()) n += v ? v.byteLength : 0;
  return n;
};

/** Transaction de tuiles : `touch` AVANT d'écrire, `commit` à la fin du geste, `cancel` pour abandonner. */
export class TileTransaction {
  private before = new Map<TileGrid, TileSnapshot>();
  private done = false;
  constructor(
    private readonly history: RasterHistory,
    readonly label: string,
  ) {}

  /** Sauvegarde l'état initial des tuiles d'un rectangle (une seule fois par tuile et par geste). */
  touch(grid: TileGrid, rect: Rect): void {
    if (this.done) return;
    let snap = this.before.get(grid);
    if (!snap) this.before.set(grid, (snap = new Map()));
    const missing = grid.keysInRect(rect).filter((k) => !snap!.has(k));
    for (const [k, v] of grid.snapshot(missing)) snap.set(k, v);
  }

  /** Touche toutes les tuiles du calque (filtre, remplissage, redimensionnement : opération globale). */
  touchAll(grid: TileGrid): void {
    this.touch(grid, { x: 0, y: 0, w: grid.width, h: grid.height });
  }

  get touchedBytes(): number {
    let n = 0;
    for (const s of this.before.values()) n += snapBytes(s);
    return n;
  }

  /** Clôt le geste : mémorise l'« après » et empile l'entrée. Sans modification réelle, rien n'est empilé. */
  commit(): HistoryEntry | undefined {
    if (this.done) return undefined;
    this.done = true;
    const pairs: Array<{ grid: TileGrid; before: TileSnapshot; after: TileSnapshot }> = [];
    let bytes = 0;
    for (const [grid, before] of this.before) {
      const after = grid.snapshot(before.keys());
      // Écarte les tuiles inchangées (un geste qui a touché sans modifier ne coûte rien).
      for (const k of [...before.keys()]) {
        if (sameTile(before.get(k) ?? null, after.get(k) ?? null)) {
          before.delete(k);
          after.delete(k);
        }
      }
      if (before.size) {
        pairs.push({ grid, before, after });
        bytes += snapBytes(before) + snapBytes(after);
      }
    }
    if (!pairs.length) return undefined;
    const run = (which: "before" | "after") => {
      let area: Rect | null = null;
      for (const p of pairs) area = unionRects(area, p.grid.restore(p[which]));
      return area;
    };
    const entry: HistoryEntry = {
      label: this.label,
      at: Date.now(),
      bytes,
      undo: () => run("before"),
      redo: () => run("after"),
    };
    this.history.push(entry);
    return entry;
  }

  cancel(): void {
    if (this.done) return;
    this.done = true;
    for (const [grid, before] of this.before) grid.restore(before);
  }
}

function sameTile(a: Uint8ClampedArray | null, b: Uint8ClampedArray | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false; // absente ≠ allouée (prudent : le « fill » d'un masque n'est pas 0)
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class RasterHistory {
  private entries: HistoryEntry[] = [];
  /** Nombre d'entrées appliquées (le curseur) : 0 = état initial. */
  private cursor = 0;
  private listeners = new Set<HistoryListener>();
  private totalBytes = 0;

  constructor(
    readonly limit = HISTORY_LIMIT,
    readonly budgetBytes = HISTORY_BUDGET_BYTES,
  ) {}

  onChange(fn: HistoryListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(area: Rect | null | undefined) {
    for (const l of this.listeners) l(area);
  }

  begin(label: string): TileTransaction {
    return new TileTransaction(this, label);
  }

  /** Empile une commande (annule la branche « refaire »). */
  push(entry: HistoryEntry): void {
    for (const dropped of this.entries.splice(this.cursor)) this.totalBytes -= dropped.bytes;
    this.entries.push(entry);
    this.totalBytes += entry.bytes;
    this.cursor = this.entries.length;
    // Évince les plus anciennes : limite de pas puis budget mémoire (on garde toujours la dernière entrée).
    while (this.entries.length > this.limit || (this.totalBytes > this.budgetBytes && this.entries.length > 1)) {
      const old = this.entries.shift()!;
      this.totalBytes -= old.bytes;
      this.cursor--;
    }
  }

  /**
   * Regroupe en UNE entrée tout ce qui est empilé pendant `fn` (ex. fusion de calques = pixels + suppression).
   * L'annulation se fait dans l'ordre inverse. Si `fn` ne produit rien, rien n'est empilé.
   */
  group<T>(label: string, fn: () => T): T {
    const before = this.entries.length;
    const result = fn();
    const added = this.entries.splice(before);
    this.cursor = this.entries.length;
    for (const e of added) this.totalBytes -= e.bytes;
    if (added.length === 1) {
      this.push({ ...added[0]!, label });
    } else if (added.length > 1) {
      this.push({
        label,
        at: Date.now(),
        bytes: added.reduce((n, e) => n + e.bytes, 0),
        undo: () => {
          let area: Rect | null | undefined = null;
          for (const e of [...added].reverse()) {
            const a = e.undo();
            area = area === undefined || a === undefined ? undefined : unionRects(area, a);
          }
          return area;
        },
        redo: () => {
          let area: Rect | null | undefined = null;
          for (const e of added) {
            const a = e.redo();
            area = area === undefined || a === undefined ? undefined : unionRects(area, a);
          }
          return area;
        },
      });
    }
    return result;
  }

  /** Commande structurelle sans pixels. */
  pushCommand(
    label: string,
    undo: () => Rect | null | undefined,
    redo: () => Rect | null | undefined,
    bytes = 0,
  ): void {
    this.push({ label, at: Date.now(), bytes, undo, redo });
  }

  get canUndo(): boolean {
    return this.cursor > 0;
  }
  get canRedo(): boolean {
    return this.cursor < this.entries.length;
  }
  get memoryBytes(): number {
    return this.totalBytes;
  }
  get length(): number {
    return this.entries.length;
  }
  get position(): number {
    return this.cursor;
  }

  /** Liste pour le panneau Historique (de la plus ancienne à la plus récente). */
  list(): Array<{ label: string; at: number; applied: boolean }> {
    return this.entries.map((e, i) => ({ label: e.label, at: e.at, applied: i < this.cursor }));
  }

  undo(): boolean {
    if (!this.canUndo) return false;
    const e = this.entries[--this.cursor]!;
    this.emit(e.undo());
    return true;
  }

  redo(): boolean {
    if (!this.canRedo) return false;
    const e = this.entries[this.cursor++]!;
    this.emit(e.redo());
    return true;
  }

  /** Revient à l'état situé après la `position`-ième entrée (0 = initial). */
  goto(position: number): void {
    const target = Math.max(0, Math.min(this.entries.length, position));
    let area: Rect | null | undefined = null;
    const merge = (a: Rect | null | undefined) => {
      area = area === undefined || a === undefined ? undefined : unionRects(area, a);
    };
    while (this.cursor > target) merge(this.entries[--this.cursor]!.undo());
    while (this.cursor < target) merge(this.entries[this.cursor++]!.redo());
    this.emit(area);
  }

  clear(): void {
    this.entries = [];
    this.cursor = 0;
    this.totalBytes = 0;
  }
}
