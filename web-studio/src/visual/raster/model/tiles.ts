/**
 * Tuiles : un calque raster est une grille de tuiles 512×512 (RGBA 8 bits non prémultiplié), allouées à la demande.
 * Une tuile absente vaut `fill` (transparent pour un calque, blanc pour un masque). Les tuiles modifiées sont
 * marquées « sales » : le moteur ne recompose que ce rectangle, l'historique ne copie que ces tuiles.
 * Pur : aucun DOM, utilisable dans un Worker.
 */
import { createPixmap, type Pixmap, type Rect } from "../engine/pixmap";

export const TILE = 512;

export type Rgba = [number, number, number, number];

export const intersectRect = (a: Rect, b: Rect): Rect | null => {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
};

export const unionRects = (a: Rect | null, b: Rect | null): Rect | null => {
  if (!a) return b;
  if (!b) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};

/** Copie figée de tuiles (clé → octets, `null` = tuile absente/vide). Sert de « avant » / « après » à l'historique. */
export type TileSnapshot = Map<number, Uint8ClampedArray | null>;

let gridCounter = 0;

export class TileGrid {
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
  readonly fill: Rgba;
  /** Identifiant stable (clé des transactions d'historique). */
  readonly uid = ++gridCounter;
  /** Incrémenté à chaque modification : permet de ne ré-enregistrer que les calques changés. */
  revision = 0;
  private tiles = new Map<number, Uint8ClampedArray>();
  private dirty = new Set<number>();
  private dirtyRect: Rect | null = null;

  constructor(width: number, height: number, fill: Rgba = [0, 0, 0, 0]) {
    this.width = width;
    this.height = height;
    this.cols = Math.ceil(width / TILE);
    this.rows = Math.ceil(height / TILE);
    this.fill = fill;
  }

  static fromPixmap(p: Pixmap, fill: Rgba = [0, 0, 0, 0]): TileGrid {
    const g = new TileGrid(p.width, p.height, fill);
    g.writeRect({ x: 0, y: 0, w: p.width, h: p.height }, p);
    g.clearDirty();
    return g;
  }

  // --- Géométrie des tuiles ----------------------------------------------------------------------

  key(tx: number, ty: number): number {
    return ty * this.cols + tx;
  }
  tileRect(key: number): Rect {
    const tx = key % this.cols;
    const ty = Math.floor(key / this.cols);
    return {
      x: tx * TILE,
      y: ty * TILE,
      w: Math.min(TILE, this.width - tx * TILE),
      h: Math.min(TILE, this.height - ty * TILE),
    };
  }
  /** Clés des tuiles qui recouvrent un rectangle (borné au document). */
  keysInRect(r: Rect): number[] {
    const c = intersectRect(r, { x: 0, y: 0, w: this.width, h: this.height });
    if (!c) return [];
    const out: number[] = [];
    for (let ty = Math.floor(c.y / TILE); ty <= Math.floor((c.y + c.h - 1) / TILE); ty++)
      for (let tx = Math.floor(c.x / TILE); tx <= Math.floor((c.x + c.w - 1) / TILE); tx++) out.push(this.key(tx, ty));
    return out;
  }

  // --- Tuiles ----------------------------------------------------------------------------------------

  hasTile(key: number): boolean {
    return this.tiles.has(key);
  }
  get tileCount(): number {
    return this.tiles.size;
  }
  /** Octets estimés occupés par les tuiles allouées (jauge mémoire). */
  memoryBytes(): number {
    let n = 0;
    for (const t of this.tiles.values()) n += t.byteLength;
    return n;
  }

  private alloc(key: number): Uint8ClampedArray {
    let t = this.tiles.get(key);
    if (!t) {
      const r = this.tileRect(key);
      t = new Uint8ClampedArray(r.w * r.h * 4);
      const [fr, fg, fb, fa] = this.fill;
      if (fr || fg || fb || fa)
        for (let i = 0; i < t.length; i += 4) {
          t[i] = fr;
          t[i + 1] = fg;
          t[i + 2] = fb;
          t[i + 3] = fa;
        }
      this.tiles.set(key, t);
    }
    return t;
  }

  /** Octets d'une tuile pour lecture (undefined = tuile vide = `fill`). */
  peekTile(key: number): Uint8ClampedArray | undefined {
    return this.tiles.get(key);
  }

  // --- Pixels --------------------------------------------------------------------------------------

  getPixel(x: number, y: number): Rgba {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return [0, 0, 0, 0];
    const key = this.key(Math.floor(x / TILE), Math.floor(y / TILE));
    const t = this.tiles.get(key);
    if (!t) return [...this.fill] as Rgba;
    const r = this.tileRect(key);
    const i = ((y - r.y) * r.w + (x - r.x)) * 4;
    return [t[i]!, t[i + 1]!, t[i + 2]!, t[i + 3]!];
  }

  setPixel(x: number, y: number, c: Rgba): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const key = this.key(Math.floor(x / TILE), Math.floor(y / TILE));
    const t = this.alloc(key);
    const r = this.tileRect(key);
    const i = ((y - r.y) * r.w + (x - r.x)) * 4;
    t[i] = c[0];
    t[i + 1] = c[1];
    t[i + 2] = c[2];
    t[i + 3] = c[3];
    this.markDirty(key, { x, y, w: 1, h: 1 });
  }

  /** Lit un rectangle dans un Pixmap neuf (hors document = transparent). */
  readRect(r: Rect): Pixmap {
    const out = createPixmap(r.w, r.h);
    const [fr, fg, fb, fa] = this.fill;
    for (const key of this.keysInRect(r)) {
      const tr = this.tileRect(key);
      const c = intersectRect(tr, r)!;
      const t = this.tiles.get(key);
      for (let y = c.y; y < c.y + c.h; y++) {
        let di = ((y - r.y) * r.w + (c.x - r.x)) * 4;
        if (t) {
          const si = ((y - tr.y) * tr.w + (c.x - tr.x)) * 4;
          out.data.set(t.subarray(si, si + c.w * 4), di);
        } else if (fr || fg || fb || fa) {
          for (let x = 0; x < c.w; x++, di += 4) {
            out.data[di] = fr;
            out.data[di + 1] = fg;
            out.data[di + 2] = fb;
            out.data[di + 3] = fa;
          }
        }
      }
    }
    return out;
  }

  /** Écrit un Pixmap à la position du rectangle (rognage aux bords du document). Marque les tuiles sales. */
  writeRect(r: Rect, src: Pixmap): void {
    for (const key of this.keysInRect(r)) {
      const tr = this.tileRect(key);
      const c = intersectRect(tr, r)!;
      const t = this.alloc(key);
      for (let y = c.y; y < c.y + c.h; y++) {
        const si = ((y - r.y) * src.width + (c.x - r.x)) * 4;
        const di = ((y - tr.y) * tr.w + (c.x - tr.x)) * 4;
        t.set(src.data.subarray(si, si + c.w * 4), di);
      }
      this.markDirty(key, c);
    }
  }

  /** Le document entier, aplati dans un Pixmap (attention : 40 Mpx = 160 Mo ; réservé à l'export, aux tests). */
  toPixmap(): Pixmap {
    return this.readRect({ x: 0, y: 0, w: this.width, h: this.height });
  }

  // --- Suivi des zones modifiées -------------------------------------------------------------

  markDirty(key: number, r?: Rect): void {
    this.revision++;
    this.dirty.add(key);
    this.dirtyRect = unionRects(this.dirtyRect, r ?? this.tileRect(key));
  }
  /** Marque un rectangle comme modifié (après une écriture directe dans une tuile). */
  markRectDirty(r: Rect): void {
    this.revision++;
    for (const key of this.keysInRect(r)) this.dirty.add(key);
    const c = intersectRect(r, { x: 0, y: 0, w: this.width, h: this.height });
    this.dirtyRect = unionRects(this.dirtyRect, c);
  }
  get isDirty(): boolean {
    return this.dirty.size > 0;
  }
  /** Rectangle englobant les modifications depuis le dernier `takeDirty`, puis remet à zéro. */
  takeDirty(): Rect | null {
    const r = this.dirtyRect;
    this.clearDirty();
    return r;
  }
  clearDirty(): void {
    this.dirty.clear();
    this.dirtyRect = null;
  }

  /**
   * Accès en écriture à une tuile (allouée au besoin) — à utiliser par les outils qui peignent directement.
   * L'appelant doit avoir « touché » la tuile dans la transaction d'historique AVANT d'écrire.
   */
  tileForWrite(key: number): Uint8ClampedArray {
    return this.alloc(key);
  }

  // --- Instantanés (historique) ----------------------------------------------------------------

  snapshot(keys: Iterable<number>): TileSnapshot {
    const s: TileSnapshot = new Map();
    for (const k of keys) {
      const t = this.tiles.get(k);
      s.set(k, t ? new Uint8ClampedArray(t) : null);
    }
    return s;
  }

  /** Remet des tuiles dans l'état d'un instantané ; renvoie le rectangle englobant touché. */
  restore(s: TileSnapshot): Rect | null {
    let area: Rect | null = null;
    for (const [k, bytes] of s) {
      if (bytes) this.tiles.set(k, new Uint8ClampedArray(bytes));
      else this.tiles.delete(k);
      const r = this.tileRect(k);
      this.markDirty(k, r);
      area = unionRects(area, r);
    }
    return area;
  }

  /** Remplit tout le calque (ex. nouvelle couleur de fond). Libère les tuiles si la couleur = `fill`. */
  clear(c: Rgba = this.fill): void {
    const same = c.every((v, i) => v === this.fill[i]);
    this.revision++;
    for (let k = 0; k < this.cols * this.rows; k++) {
      if (same) this.tiles.delete(k);
      else {
        const t = this.alloc(k);
        for (let i = 0; i < t.length; i += 4) {
          t[i] = c[0];
          t[i + 1] = c[1];
          t[i + 2] = c[2];
          t[i + 3] = c[3];
        }
      }
      this.dirty.add(k);
    }
    this.dirtyRect = { x: 0, y: 0, w: this.width, h: this.height };
  }

  /** Rectangle englobant des pixels non vides (alpha > 0), ou null. Sert au recadrage automatique et aux tests. */
  contentBounds(): Rect | null {
    let out: Rect | null = null;
    for (const [key, t] of this.tiles) {
      const tr = this.tileRect(key);
      let x0 = tr.w;
      let y0 = tr.h;
      let x1 = -1;
      let y1 = -1;
      for (let y = 0; y < tr.h; y++)
        for (let x = 0; x < tr.w; x++)
          if (t[(y * tr.w + x) * 4 + 3]! > 0) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
      if (x1 >= 0) out = unionRects(out, { x: tr.x + x0, y: tr.y + y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
    }
    return out;
  }
}
