import { describe, expect, it } from "vitest";
import { createPixmap, setPixel } from "../src/visual/raster/engine/pixmap";
import { TILE, TileGrid } from "../src/visual/raster/model/tiles";
import {
  combineSelection,
  emptySelection,
  featherSelection,
  growSelection,
  invertSelection,
  isEmptySelection,
  selectAll,
  selectEllipse,
  selectPolygon,
  selectRect,
  selectWand,
  selectionAt,
  selectionBounds,
  smoothSelection,
} from "../src/visual/raster/model/selection";
import { RasterHistory } from "../src/visual/raster/model/history";
import {
  RASTER_LIMITS,
  RasterDocError,
  RasterLimitError,
  assertCanAddLayer,
  assertRasterSize,
  createRasterDoc,
  estimateDocBytes,
  newAdjustmentLayer,
  newRasterLayer,
  rasterAssetIds,
  toVisualDoc,
  validateRasterDoc,
} from "../src/visual/raster/model/doc";
import { usedAssetIds, visualText } from "../src/visual/model/doc";

describe("tuiles", () => {
  it("géométrie : 1300×700 = 3×2 tuiles, tuiles de bord réduites", () => {
    const g = new TileGrid(1300, 700);
    expect([g.cols, g.rows]).toEqual([3, 2]);
    expect(g.tileRect(g.key(2, 1))).toEqual({ x: 1024, y: 512, w: 276, h: 188 });
    expect(g.keysInRect({ x: 500, y: 500, w: 30, h: 30 })).toHaveLength(4); // à cheval sur 4 tuiles
    expect(g.keysInRect({ x: -50, y: -50, w: 10, h: 10 })).toEqual([]);
  });

  it("allocation à la demande : un calque vide ne coûte rien, un pixel alloue UNE tuile", () => {
    const g = new TileGrid(4000, 4000);
    expect(g.memoryBytes()).toBe(0);
    g.setPixel(1000, 3000, [255, 0, 0, 255]);
    expect(g.tileCount).toBe(1);
    expect(g.getPixel(1000, 3000)).toEqual([255, 0, 0, 255]);
    expect(g.getPixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(g.getPixel(-1, 5)).toEqual([0, 0, 0, 0]);
  });

  it("remplissage rouge : écriture/lecture à cheval sur plusieurs tuiles", () => {
    const g = new TileGrid(1100, 600);
    const red = createPixmap(40, 40, [255, 0, 0, 255]);
    g.writeRect({ x: TILE - 20, y: TILE - 20, w: 40, h: 40 }, red);
    expect(g.getPixel(TILE - 1, TILE - 1)).toEqual([255, 0, 0, 255]);
    expect(g.getPixel(TILE, TILE)).toEqual([255, 0, 0, 255]);
    expect(g.getPixel(TILE - 21, TILE)).toEqual([0, 0, 0, 0]);
    const back = g.readRect({ x: TILE - 20, y: TILE - 20, w: 40, h: 40 });
    expect(Array.from(back.data)).toEqual(Array.from(red.data));
    expect(g.tileCount).toBe(4);
  });

  it("suivi des zones sales : rectangle englobant, puis remis à zéro", () => {
    const g = new TileGrid(2048, 2048);
    g.clearDirty();
    g.setPixel(10, 10, [1, 2, 3, 4]);
    g.setPixel(30, 20, [1, 2, 3, 4]);
    expect(g.takeDirty()).toEqual({ x: 10, y: 10, w: 21, h: 11 });
    expect(g.takeDirty()).toBeNull();
  });

  it("un masque (fill blanc) lit blanc là où aucune tuile n'existe", () => {
    const m = new TileGrid(600, 600, [255, 255, 255, 255]);
    expect(m.getPixel(300, 300)).toEqual([255, 255, 255, 255]);
    m.setPixel(0, 0, [0, 0, 0, 255]);
    expect(m.getPixel(1, 0)).toEqual([255, 255, 255, 255]); // le reste de la tuile allouée garde le fill
  });

  it("limites du contenu et instantané/restauration", () => {
    const g = new TileGrid(1024, 1024);
    g.writeRect({ x: 100, y: 200, w: 10, h: 5 }, createPixmap(10, 5, [0, 0, 0, 255]));
    expect(g.contentBounds()).toEqual({ x: 100, y: 200, w: 10, h: 5 });
    const snap = g.snapshot(g.keysInRect({ x: 0, y: 0, w: 1024, h: 1024 }));
    g.setPixel(100, 200, [9, 9, 9, 9]);
    g.restore(snap);
    expect(g.getPixel(100, 200)).toEqual([0, 0, 0, 255]);
  });
});

describe("sélections", () => {
  const W = 40;
  const H = 30;
  it("rectangle, ellipse (aires), polygone, tout, inverser", () => {
    const r = selectRect(W, H, { x: 5, y: 5, w: 10, h: 10 });
    expect(selectionBounds(r)).toEqual({ x: 5, y: 5, w: 10, h: 10 });
    expect(selectionAt(r, 5, 5)).toBe(255);
    expect(selectionAt(r, 4, 5)).toBe(0);
    const e = selectEllipse(W, H, { x: 0, y: 0, w: 20, h: 20 });
    const area = e.mask.reduce((s, v) => s + v / 255, 0);
    expect(area).toBeGreaterThan(Math.PI * 100 * 0.97);
    expect(area).toBeLessThan(Math.PI * 100 * 1.03);
    expect(selectionAt(e, 10, 10)).toBe(255);
    expect(selectionAt(e, 0, 0)).toBe(0);
    const poly = selectPolygon(W, H, [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ]);
    expect(selectionBounds(poly)).toEqual({ x: 0, y: 0, w: 10, h: 10 });
    expect(selectAll(W, H).mask.every((v) => v === 255)).toBe(true);
    expect(isEmptySelection(invertSelection(selectAll(W, H)))).toBe(true);
    expect(isEmptySelection(emptySelection(W, H))).toBe(true);
  });

  it("ajouter, soustraire, intersecter", () => {
    const a = selectRect(W, H, { x: 0, y: 0, w: 20, h: 20 });
    const b = selectRect(W, H, { x: 10, y: 10, w: 20, h: 20 });
    expect(selectionBounds(combineSelection(a, b, "add"))).toEqual({ x: 0, y: 0, w: 30, h: 30 });
    expect(selectionAt(combineSelection(a, b, "subtract"), 15, 15)).toBe(0);
    expect(selectionAt(combineSelection(a, b, "subtract"), 5, 5)).toBe(255);
    expect(selectionBounds(combineSelection(a, b, "intersect"))).toEqual({ x: 10, y: 10, w: 10, h: 10 });
    expect(combineSelection(undefined, b, "replace")).toBe(b);
  });

  it("contour progressif : valeurs intermédiaires, aire conservée à ±3 %", () => {
    const base = selectRect(60, 60, { x: 20, y: 20, w: 20, h: 20 });
    const f = featherSelection(base, 8);
    const sum = (s: { mask: Uint8Array }) => s.mask.reduce((t, v) => t + v, 0);
    expect(Math.abs(sum(f) - sum(base)) / sum(base)).toBeLessThan(0.03);
    const edge = selectionAt(f, 20, 30);
    expect(edge).toBeGreaterThan(40);
    expect(edge).toBeLessThan(215);
    expect(selectionAt(f, 30, 30)).toBeGreaterThan(230);
    expect(selectionAt(f, 2, 2)).toBe(0);
  });

  it("dilater / contracter / lisser", () => {
    const base = selectRect(60, 60, { x: 20, y: 20, w: 20, h: 20 });
    expect(selectionBounds(growSelection(base, 3))).toEqual({ x: 17, y: 17, w: 26, h: 26 });
    expect(selectionBounds(growSelection(base, -3))).toEqual({ x: 23, y: 23, w: 14, h: 14 });
    expect(isEmptySelection(growSelection(base, -11))).toBe(true);
    const noisy = combineSelection(base, selectRect(60, 60, { x: 30, y: 19, w: 1, h: 1 }), "add");
    expect(selectionAt(smoothSelection(noisy, 2), 30, 19)).toBe(0); // la pointe d'un pixel disparaît
  });

  it("baguette magique : contiguë vs globale, tolérance", () => {
    const p = createPixmap(10, 10, [255, 255, 255, 255]);
    for (let y = 0; y < 10; y++) setPixel(p, 5, y, [0, 0, 0, 255]); // mur noir vertical
    setPixel(p, 8, 8, [250, 250, 250, 255]); // quasi blanc, à droite du mur
    const contiguous = selectWand(p, 1, 1, 0, true);
    expect(selectionAt(contiguous, 1, 1)).toBe(255);
    expect(selectionAt(contiguous, 8, 1)).toBe(0); // de l'autre côté du mur
    const global = selectWand(p, 1, 1, 0, false);
    expect(selectionAt(global, 8, 1)).toBe(255);
    expect(selectionAt(global, 8, 8)).toBe(0); // 250 ≠ 255 à tolérance 0
    expect(selectionAt(selectWand(p, 1, 1, 10, false), 8, 8)).toBe(255);
    expect(isEmptySelection(selectWand(p, -1, 0, 10))).toBe(true);
  });
});

describe("historique par tuiles", () => {
  const paint = (g: TileGrid, x: number, y: number, c: [number, number, number, number]) => g.setPixel(x, y, c);

  it("un geste = une entrée : annuler / refaire restituent exactement les pixels", () => {
    const g = new TileGrid(1024, 1024);
    const h = new RasterHistory();
    const tx = h.begin("Trait");
    for (let i = 0; i < 50; i++) {
      tx.touch(g, { x: 100 + i, y: 100, w: 1, h: 1 });
      paint(g, 100 + i, 100, [255, 0, 0, 255]);
    }
    tx.commit();
    expect(h.length).toBe(1);
    expect(g.getPixel(120, 100)).toEqual([255, 0, 0, 255]);
    h.undo();
    expect(g.getPixel(120, 100)).toEqual([0, 0, 0, 0]);
    h.redo();
    expect(g.getPixel(120, 100)).toEqual([255, 0, 0, 255]);
  });

  it("annuler 20 gestes puis tout refaire", () => {
    const g = new TileGrid(600, 600);
    const h = new RasterHistory();
    for (let i = 0; i < 20; i++) {
      const tx = h.begin(`Geste ${i}`);
      tx.touch(g, { x: i * 10, y: 0, w: 5, h: 5 });
      for (let k = 0; k < 5; k++) paint(g, i * 10 + k, 0, [i + 1, 0, 0, 255]);
      tx.commit();
    }
    for (let i = 0; i < 20; i++) expect(h.undo()).toBe(true);
    expect(h.canUndo).toBe(false);
    expect(g.contentBounds()).toBeNull();
    for (let i = 0; i < 20; i++) h.redo();
    expect(g.getPixel(190, 0)).toEqual([20, 0, 0, 255]);
  });

  it("un geste sans modification n'est pas empilé ; cancel remet l'état", () => {
    const g = new TileGrid(600, 600);
    const h = new RasterHistory();
    const noop = h.begin("rien");
    noop.touch(g, { x: 0, y: 0, w: 10, h: 10 });
    expect(noop.commit()).toBeUndefined();
    expect(h.length).toBe(0);
    const t = h.begin("annulé");
    t.touch(g, { x: 0, y: 0, w: 10, h: 10 });
    paint(g, 1, 1, [9, 9, 9, 255]);
    t.cancel();
    expect(g.getPixel(1, 1)).toEqual([0, 0, 0, 0]);
  });

  it("nouvelle action après un undo : la branche « refaire » est abandonnée", () => {
    const g = new TileGrid(600, 600);
    const h = new RasterHistory();
    for (const x of [1, 2, 3]) {
      const t = h.begin("p");
      t.touch(g, { x, y: 0, w: 1, h: 1 });
      paint(g, x, 0, [255, 0, 0, 255]);
      t.commit();
    }
    h.undo();
    h.undo();
    const t = h.begin("autre");
    t.touch(g, { x: 9, y: 9, w: 1, h: 1 });
    paint(g, 9, 9, [0, 255, 0, 255]);
    t.commit();
    expect(h.canRedo).toBe(false);
    expect(h.length).toBe(2);
  });

  it("limite de 100 pas et budget mémoire : les plus anciennes entrées sont évincées", () => {
    const g = new TileGrid(1024, 1024);
    const h = new RasterHistory(100);
    for (let i = 0; i < 130; i++) {
      const t = h.begin("g");
      t.touch(g, { x: 0, y: 0, w: 1, h: 1 });
      paint(g, 0, 0, [i % 250, 1, 1, 255]);
      t.commit();
    }
    expect(h.length).toBe(100);
    const tiny = new RasterHistory(100, 2 * 512 * 512 * 4 * 2); // budget : ~2 entrées d'une tuile
    for (let i = 0; i < 10; i++) {
      const t = tiny.begin("g");
      t.touch(g, { x: 0, y: 0, w: 1, h: 1 });
      paint(g, 0, 0, [(i * 7) % 250, 2, 2, 255]);
      t.commit();
    }
    expect(tiny.length).toBeLessThan(10);
    expect(tiny.length).toBeGreaterThanOrEqual(1);
    expect(tiny.memoryBytes).toBeLessThanOrEqual(2 * 512 * 512 * 4 * 2 + 512 * 512 * 4 * 2);
  });

  it("commandes structurelles, goto et notification de la zone à recomposer", () => {
    const g = new TileGrid(1024, 1024);
    const h = new RasterHistory();
    const areas: unknown[] = [];
    h.onChange((a) => areas.push(a));
    let layers = 1;
    h.pushCommand(
      "Nouveau calque",
      () => (layers--, undefined),
      () => (layers++, undefined),
    );
    const t = h.begin("Trait");
    t.touch(g, { x: 5, y: 5, w: 1, h: 1 });
    paint(g, 5, 5, [1, 1, 1, 255]);
    t.commit();
    h.goto(0);
    expect(layers).toBe(0);
    expect(g.getPixel(5, 5)).toEqual([0, 0, 0, 0]);
    expect(areas.at(-1)).toBeUndefined(); // une commande sans zone ⇒ tout recomposer
    h.goto(2);
    expect(layers).toBe(1);
    expect(g.getPixel(5, 5)).toEqual([1, 1, 1, 255]);
    expect(h.list().map((e) => e.applied)).toEqual([true, true]);
  });
});

describe("document raster", () => {
  it("création, plafonds, estimation mémoire", () => {
    const d = createRasterDoc({ width: 3000, height: 2000, dpi: 300 });
    expect(d.layers).toHaveLength(1);
    expect(d.activeLayerId).toBe(d.layers[0]!.id);
    expect(estimateDocBytes(d)).toBe(3000 * 2000 * 4);
    expect(() => assertRasterSize(8000, 6000)).toThrow(RasterLimitError); // 48 Mpx
    expect(() => assertRasterSize(20000, 100)).toThrow(/côté/);
    expect(() => createRasterDoc({ width: 0, height: 10 })).toThrow(RasterLimitError);
  });

  it("16 calques maximum, mémoire bornée : message clair, jamais de plantage", () => {
    const d = createRasterDoc({ width: 100, height: 100 });
    for (let i = 1; i < RASTER_LIMITS.maxLayers; i++) d.layers.push(newRasterLayer(`C${i}`));
    expect(() => assertCanAddLayer(d)).toThrow(/16 calques/);
    const big = createRasterDoc({ width: 6000, height: 6000 }); // 36 Mpx = 144 Mo / calque
    for (let i = 0; i < 3; i++) big.layers.push(newRasterLayer("c"));
    expect(() => assertCanAddLayer(big)).toThrow(/Mémoire/);
  });

  it("validation : borne, normalise, ignore le non fiable", () => {
    const ok = validateRasterDoc({
      width: 100.4,
      height: 50,
      dpi: 99999,
      layers: [
        {
          id: "a",
          name: "Fond",
          kind: "raster",
          opacity: 7,
          blendMode: "bizarre",
          assetId: "f".repeat(64),
          maskAssetId: "../etc/passwd",
        },
        {
          id: "a",
          name: "Doublon",
          kind: "adjustment",
          adjustment: { type: "curves", values: { points: [0, 0, 255, 255], channel: "rgb", evil: {} } },
        },
        { id: "z", kind: "adjustment", adjustment: { type: "inconnu", values: {} } },
      ],
      activeLayerId: "absent",
    });
    expect(ok.width).toBe(100);
    expect(ok.dpi).toBe(1200);
    expect(ok.layers).toHaveLength(2); // le réglage inconnu est écarté
    expect(ok.layers[0]!.opacity).toBe(1);
    expect(ok.layers[0]!.blendMode).toBe("normal");
    expect(ok.layers[0]!.assetId).toBe("f".repeat(64));
    expect(ok.layers[0]!.maskAssetId).toBeUndefined();
    expect(ok.layers[1]!.id).not.toBe("a"); // id dédoublonné
    expect(ok.layers[1]!.adjustment!.values).toEqual({ points: [0, 0, 255, 255], channel: "rgb" });
    expect(ok.layers.some((l) => l.id === ok.activeLayerId)).toBe(true);
    expect(() => validateRasterDoc(null)).toThrow(RasterDocError);
    expect(() => validateRasterDoc({ width: 10, height: 10, layers: [] })).toThrow(/aucun calque/);
    expect(() => validateRasterDoc({ width: 99999, height: 10, layers: [{ id: "a" }] })).toThrow(/Retouche illisible/);
  });

  it("enveloppe VisualDoc : les assets du raster ne sont PAS purgés, l'OCR est indexé", () => {
    const d = createRasterDoc({ width: 10, height: 10 });
    d.layers[0]!.assetId = "a".repeat(64);
    d.layers.push({
      ...newAdjustmentLayer({ type: "exposure", values: { ev: 0.5 } }, "Expo"),
      maskAssetId: "b".repeat(64),
    });
    d.ocr = { text: "Facture 2026-042", lang: "fra", at: "2026-01-01T00:00:00Z" };
    const v = toVisualDoc(d, []);
    expect(v.mode).toBe("retouch");
    expect(rasterAssetIds(d)).toEqual(["a".repeat(64), "b".repeat(64)]);
    expect([...usedAssetIds(v)].sort()).toEqual(["a".repeat(64), "b".repeat(64)]);
    expect(visualText(v, (h) => h)).toContain("Facture 2026-042");
    const noOcr = { ...d, ocr: undefined };
    expect(visualText(toVisualDoc(noOcr, []), (h) => h)).not.toContain("Facture");
  });
});
