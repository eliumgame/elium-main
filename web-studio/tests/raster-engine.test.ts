import { describe, expect, it } from "vitest";
import { createPixmap } from "../src/visual/raster/engine/pixmap";
import { RasterSession } from "../src/visual/raster/engine/session";
import { BrushStroke, cloneSource, samplePixel, spotHeal } from "../src/visual/raster/tools/brush";
import { bucketFill, drawShape, fillSelection, gradientFill } from "../src/visual/raster/tools/fill";
import { cropCanvas, flip, resizeCanvas, resizeImage, rotate90 } from "../src/visual/raster/tools/geometry";
import { redact } from "../src/visual/raster/tools/redact";
import { selectEllipse, selectRect } from "../src/visual/raster/model/selection";
import { RasterLimitError } from "../src/visual/raster/model/doc";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const near = (a: number[], b: number[], tol = 2) => a.every((v, i) => Math.abs(v - b[i]!) <= tol);
const px = (s: RasterSession, x: number, y: number) => s.compose({ x, y, w: 1, h: 1 }).data.slice(0, 4);

const doc = (w = 64, h = 64) => RasterSession.create({ width: w, height: h, background: WHITE });

describe("composition", () => {
  it("remplissage rouge sur le fond blanc : pixel attendu", () => {
    const s = doc();
    const top = s.addLayer("Rouge");
    s.gridOf(top.id).writeRect({ x: 10, y: 10, w: 5, h: 5 }, createPixmap(5, 5, [255, 0, 0, 255]));
    expect(Array.from(px(s, 12, 12))).toEqual([255, 0, 0, 255]);
    expect(Array.from(px(s, 20, 20))).toEqual([255, 255, 255, 255]);
  });

  it("opacité 50 % et mode multiplier", () => {
    const s = doc();
    const top = s.addLayer("Rouge");
    s.gridOf(top.id).writeRect({ x: 0, y: 0, w: 64, h: 64 }, createPixmap(64, 64, [255, 0, 0, 255]));
    s.updateLayer(top.id, { opacity: 0.5 });
    expect(near(Array.from(px(s, 3, 3)), [255, 128, 128, 255])).toBe(true);
    s.updateLayer(top.id, { opacity: 1, blendMode: "multiply" });
    expect(near(Array.from(px(s, 3, 3)), [255, 0, 0, 255])).toBe(true);
  });

  it("masque : noir = caché, blanc = visible, désactivable ; déplacement du calque (offset)", () => {
    const s = doc();
    const top = s.addLayer("Rouge");
    s.gridOf(top.id).writeRect({ x: 0, y: 0, w: 64, h: 64 }, createPixmap(64, 64, [255, 0, 0, 255]));
    const m = s.addMask(top.id)!;
    m.writeRect({ x: 0, y: 0, w: 32, h: 64 }, createPixmap(32, 64, [0, 0, 0, 255]));
    expect(Array.from(px(s, 10, 10))).toEqual([255, 255, 255, 255]); // caché
    expect(Array.from(px(s, 50, 10))).toEqual([255, 0, 0, 255]); // visible
    s.updateLayer(top.id, { maskEnabled: false });
    expect(Array.from(px(s, 10, 10))).toEqual([255, 0, 0, 255]); // masque ignoré
    s.updateLayer(top.id, { maskEnabled: true, offset: { x: 20, y: 0 } });
    expect(Array.from(px(s, 40, 10))).toEqual([255, 255, 255, 255]); // masque (non décalé) cache x<32 ; calque décalé
  });

  it("calque de réglage : s'applique en dessous, se masque, se retire sans toucher aux pixels", () => {
    const s = doc();
    const adj = s.addAdjustment({ type: "threshold", values: { level: 128 } });
    // blanc → reste blanc ; on peint du gris moyen foncé dessous
    s.gridOf(s.doc.layers[0]!.id).writeRect({ x: 0, y: 0, w: 10, h: 10 }, createPixmap(10, 10, [60, 60, 60, 255]));
    expect(Array.from(px(s, 5, 5))).toEqual([0, 0, 0, 255]); // seuil : 60 < 128 → noir
    s.updateLayer(adj.id, { visible: false });
    expect(Array.from(px(s, 5, 5))).toEqual([60, 60, 60, 255]); // pixels intacts
    s.updateLayer(adj.id, { visible: true, opacity: 0.5 });
    expect(near(Array.from(px(s, 5, 5)), [30, 30, 30, 255])).toBe(true);
  });

  it("détourage au calque inférieur : l'effet ne dépasse pas la forme du calque du dessous", () => {
    const s = doc();
    const shape = s.addLayer("Forme");
    s.gridOf(shape.id).writeRect({ x: 0, y: 0, w: 20, h: 20 }, createPixmap(20, 20, [100, 100, 100, 255]));
    const over = s.addLayer("Teinte");
    s.gridOf(over.id).writeRect({ x: 0, y: 0, w: 64, h: 64 }, createPixmap(64, 64, [255, 0, 0, 255]));
    s.updateLayer(over.id, { clipped: true });
    expect(Array.from(px(s, 5, 5))).toEqual([255, 0, 0, 255]); // dans la forme
    expect(Array.from(px(s, 40, 40))).toEqual([255, 255, 255, 255]); // hors forme : fond seul
  });
});

describe("calques et historique", () => {
  it("ajouter, dupliquer, supprimer, réordonner : chacun annulable en un pas", () => {
    const s = doc();
    const a = s.addLayer("A");
    expect(s.doc.layers).toHaveLength(2);
    s.duplicateLayer(a.id);
    expect(s.doc.layers).toHaveLength(3);
    s.moveLayer(a.id, 0);
    expect(s.doc.layers[0]!.id).toBe(a.id);
    s.deleteLayer(a.id);
    expect(s.doc.layers).toHaveLength(2);
    for (let i = 0; i < 4; i++) s.history.undo();
    expect(s.doc.layers).toHaveLength(1);
    for (let i = 0; i < 4; i++) s.history.redo();
    expect(s.doc.layers).toHaveLength(2);
    expect(s.deleteLayer(s.doc.layers[0]!.id) && s.deleteLayer(s.doc.layers[0]!.id)).toBe(false); // jamais le dernier
  });

  it("16 calques maximum : erreur explicite, pas de plantage", () => {
    const s = doc(32, 32);
    for (let i = 1; i < 16; i++) s.addLayer();
    expect(() => s.addLayer()).toThrow(RasterLimitError);
  });

  it("fusion vers le bas = pixels fusionnés, annulable d'un seul pas", () => {
    const s = doc();
    const top = s.addLayer("Rouge");
    s.gridOf(top.id).writeRect({ x: 0, y: 0, w: 10, h: 10 }, createPixmap(10, 10, [255, 0, 0, 255]));
    const bg = s.doc.layers[0]!.id;
    s.history.clear();
    s.mergeDown(top.id);
    expect(s.doc.layers).toHaveLength(1);
    expect(s.gridOf(bg).getPixel(3, 3)).toEqual([255, 0, 0, 255]);
    expect(s.history.length).toBe(1);
    s.history.undo();
    expect(s.doc.layers).toHaveLength(2);
    expect(s.gridOf(bg).getPixel(3, 3)).toEqual([255, 255, 255, 255]);
  });

  it("aplatir : image identique, un seul calque, annulable", () => {
    const s = doc();
    const top = s.addLayer("Bleu");
    s.gridOf(top.id).writeRect({ x: 5, y: 5, w: 4, h: 4 }, createPixmap(4, 4, [0, 0, 255, 255]));
    const before = s.composeAll();
    s.flatten();
    expect(s.doc.layers).toHaveLength(1);
    expect(Array.from(s.composeAll().data)).toEqual(Array.from(before.data));
    s.history.undo();
    expect(s.doc.layers).toHaveLength(2);
  });

  it("masque depuis la sélection, puis appliqué aux pixels", () => {
    const s = doc();
    const top = s.addLayer("Rouge");
    s.gridOf(top.id).writeRect({ x: 0, y: 0, w: 64, h: 64 }, createPixmap(64, 64, [255, 0, 0, 255]));
    s.setSelection(selectRect(64, 64, { x: 0, y: 0, w: 32, h: 64 }));
    s.addMask(top.id, true);
    expect(Array.from(px(s, 50, 5))).toEqual([255, 255, 255, 255]);
    s.applyMask(top.id);
    expect(s.masks.has(top.id)).toBe(false);
    expect(s.gridOf(top.id).getPixel(50, 5)[3]).toBe(0);
    expect(s.gridOf(top.id).getPixel(5, 5)).toEqual([255, 0, 0, 255]);
  });
});

describe("pinceau, gomme, clonage, correcteur", () => {
  it("un trait = UNE entrée d'historique ; annuler/refaire exacts", () => {
    const s = doc(128, 128);
    const id = s.addLayer("Peinture").id;
    s.history.clear();
    const b = new BrushStroke(s, id, { size: 10, hardness: 1, color: [255, 0, 0], opacity: 1, flow: 1, spacing: 0.1 });
    b.begin(10, 64);
    for (let x = 12; x <= 100; x += 4) b.move(x, 64);
    b.end();
    expect(s.history.length).toBe(1);
    expect(s.gridOf(id).getPixel(50, 64)).toEqual([255, 0, 0, 255]);
    expect(s.gridOf(id).getPixel(50, 40)[3]).toBe(0);
    s.history.undo();
    expect(s.gridOf(id).contentBounds()).toBeNull();
    s.history.redo();
    expect(s.gridOf(id).getPixel(50, 64)).toEqual([255, 0, 0, 255]);
  });

  it("dureté : le bord d'un pinceau doux est translucide, le cœur est plein", () => {
    const s = doc(64, 64);
    const id = s.addLayer().id;
    const b = new BrushStroke(s, id, { size: 40, hardness: 0, color: [0, 0, 0], opacity: 1, flow: 1 });
    b.begin(32, 32);
    b.end();
    const center = s.gridOf(id).getPixel(32, 32)[3];
    const mid = s.gridOf(id).getPixel(32 + 12, 32)[3];
    const edge = s.gridOf(id).getPixel(32 + 19, 32)[3];
    expect(center).toBeGreaterThan(250);
    expect(mid).toBeGreaterThan(edge);
    expect(mid).toBeLessThan(250);
    expect(s.gridOf(id).getPixel(32 + 22, 32)[3]).toBe(0);
  });

  it("l'opacité plafonne le trait entier (pas de cumul en repassant)", () => {
    const s = doc(64, 64);
    const id = s.addLayer().id;
    const b = new BrushStroke(s, id, { size: 20, hardness: 1, color: [0, 0, 0], opacity: 0.4, flow: 1, spacing: 0.05 });
    b.begin(32, 32);
    for (let i = 0; i < 30; i++) b.move(32 + (i % 2), 32);
    b.end();
    expect(Math.abs(s.gridOf(id).getPixel(32, 32)[3] - 102)).toBeLessThanOrEqual(2); // 0,4 × 255
  });

  it("la sélection limite la peinture", () => {
    const s = doc(64, 64);
    const id = s.addLayer().id;
    s.setSelection(selectRect(64, 64, { x: 0, y: 0, w: 32, h: 64 }));
    const b = new BrushStroke(s, id, { size: 30, hardness: 1, color: [255, 0, 0] });
    b.begin(32, 32);
    b.end();
    expect(s.gridOf(id).getPixel(28, 32)[3]).toBe(255);
    expect(s.gridOf(id).getPixel(36, 32)[3]).toBe(0);
  });

  it("gomme et peinture sur le masque", () => {
    const s = doc(64, 64);
    const id = s.doc.layers[0]!.id; // fond blanc opaque
    const e = new BrushStroke(s, id, { size: 20, hardness: 1, mode: "erase" });
    e.begin(32, 32);
    e.end();
    expect(s.gridOf(id).getPixel(32, 32)[3]).toBe(0);
    expect(s.gridOf(id).getPixel(2, 2)[3]).toBe(255);
    s.addMask(id);
    const m = new BrushStroke(s, id, { size: 20, hardness: 1, target: "mask", maskValue: 0 });
    m.begin(10, 10);
    m.end();
    expect(s.masks.get(id)!.getPixel(10, 10)[0]).toBe(0);
    expect(s.masks.get(id)!.getPixel(50, 50)[0]).toBe(255);
    expect(() => new BrushStroke(s, s.addLayer().id, { target: "mask" })).toThrow(/masque/);
  });

  it("tampon de clonage : copie la zone source (Alt+clic) ; correcteur : fond la moyenne", () => {
    const s = doc(100, 100);
    const id = s.doc.layers[0]!.id;
    s.gridOf(id).writeRect({ x: 10, y: 10, w: 10, h: 10 }, createPixmap(10, 10, [0, 128, 0, 255]));
    const off = { x: 10 - 60, y: 10 - 60 }; // source (10,10) ↔ destination (60,60)
    const c = new BrushStroke(
      s,
      id,
      { size: 8, hardness: 1, color: [0, 0, 0] },
      { source: cloneSource(s, id, off, false) },
    );
    c.begin(65, 65);
    c.end();
    expect(s.gridOf(id).getPixel(65, 65)).toEqual([0, 128, 0, 255]);
    expect(s.gridOf(id).getPixel(80, 80)).toEqual([255, 255, 255, 255]);
    // correcteur ponctuel : un point noir sur fond gris uni disparaît
    const t = doc(60, 60);
    const tid = t.doc.layers[0]!.id;
    t.gridOf(tid).writeRect({ x: 0, y: 0, w: 60, h: 60 }, createPixmap(60, 60, [120, 120, 120, 255]));
    t.gridOf(tid).writeRect({ x: 29, y: 29, w: 3, h: 3 }, createPixmap(3, 3, [0, 0, 0, 255]));
    spotHeal(t, tid, 30, 30, 6);
    expect(near(t.gridOf(tid).getPixel(30, 30), [120, 120, 120, 255], 3)).toBe(true);
  });

  it("pipette : calque actif ou image composée", () => {
    const s = doc();
    const top = s.addLayer("Rouge");
    s.gridOf(top.id).writeRect({ x: 0, y: 0, w: 4, h: 4 }, createPixmap(4, 4, [255, 0, 0, 255]));
    s.updateLayer(top.id, { opacity: 0.5 });
    expect(samplePixel(s, 1, 1, false)).toEqual([255, 0, 0, 255]);
    expect(near(samplePixel(s, 1, 1, true), [255, 128, 128, 255])).toBe(true);
    expect(samplePixel(s, -5, 1, true)).toEqual([0, 0, 0, 0]);
  });
});

describe("remplissages, formes, géométrie", () => {
  it("pot de peinture : tolérance et contiguïté ; dégradé linéaire ; remplir la sélection", () => {
    const s = doc(64, 64);
    const id = s.doc.layers[0]!.id;
    s.gridOf(id).writeRect({ x: 32, y: 0, w: 1, h: 64 }, createPixmap(1, 64, [0, 0, 0, 255]));
    bucketFill(s, id, 5, 5, [255, 0, 0], { tolerance: 0, contiguous: true, opacity: 1 });
    expect(s.gridOf(id).getPixel(5, 5)).toEqual([255, 0, 0, 255]);
    expect(s.gridOf(id).getPixel(50, 5)).toEqual([255, 255, 255, 255]); // de l'autre côté du mur
    gradientFill(s, id, {
      type: "linear",
      from: { x: 0, y: 0 },
      to: { x: 64, y: 0 },
      color1: [0, 0, 0],
      color2: [255, 255, 255],
    });
    expect(s.gridOf(id).getPixel(1, 10)[0]).toBeLessThan(10);
    expect(s.gridOf(id).getPixel(62, 10)[0]).toBeGreaterThan(245);
    s.setSelection(selectEllipse(64, 64, { x: 16, y: 16, w: 32, h: 32 }));
    fillSelection(s, id, [0, 0, 255]);
    expect(s.gridOf(id).getPixel(32, 32)).toEqual([0, 0, 255, 255]);
    expect(s.gridOf(id).getPixel(17, 17)[2]).not.toBe(0); // coin hors du disque : inchangé
    s.history.undo();
    expect(s.gridOf(id).getPixel(32, 32)).not.toEqual([0, 0, 255, 255]);
  });

  it("formes d'annotation : encadré creux, flèche, surlignage translucide", () => {
    const s = doc(100, 100);
    const id = s.addLayer("Annot").id;
    drawShape(s, id, { kind: "rect", from: { x: 20, y: 20 }, to: { x: 80, y: 60 }, color: [255, 0, 0], stroke: 4 });
    expect(s.gridOf(id).getPixel(50, 20)[3]).toBe(255); // arête supérieure
    expect(s.gridOf(id).getPixel(50, 40)[3]).toBe(0); // intérieur creux
    drawShape(s, id, { kind: "arrow", from: { x: 10, y: 90 }, to: { x: 90, y: 90 }, color: [0, 0, 255], stroke: 3 });
    expect(s.gridOf(id).getPixel(50, 90)[3]).toBeGreaterThan(200);
    drawShape(s, id, {
      kind: "highlight",
      from: { x: 20, y: 70 },
      to: { x: 60, y: 80 },
      color: [255, 255, 0],
      stroke: 1,
    });
    const hl = s.gridOf(id).getPixel(40, 75);
    expect(hl[3]).toBeGreaterThan(70);
    expect(hl[3]).toBeLessThan(110);
  });

  it("recadrer, taille de l'image, canevas, rotation, retournement : annulables", () => {
    const s = doc(100, 50);
    const id = s.doc.layers[0]!.id;
    s.gridOf(id).writeRect({ x: 0, y: 0, w: 10, h: 10 }, createPixmap(10, 10, [255, 0, 0, 255]));
    cropCanvas(s, { x: 0, y: 0, w: 40, h: 40 });
    expect([s.doc.width, s.doc.height]).toEqual([40, 40]);
    expect(s.gridOf(id).getPixel(5, 5)).toEqual([255, 0, 0, 255]);
    rotate90(s, true);
    expect(s.gridOf(id).getPixel(40 - 1 - 5, 5)).toEqual([255, 0, 0, 255]); // coin haut-gauche → haut-droite
    flip(s, "horizontal");
    expect(s.gridOf(id).getPixel(5, 5)).toEqual([255, 0, 0, 255]);
    resizeImage(s, 20, 20);
    expect([s.doc.width, s.doc.height]).toEqual([20, 20]);
    expect(near(s.gridOf(id).getPixel(2, 2), [255, 0, 0, 255], 2)).toBe(true);
    resizeCanvas(s, 30, 30, { x: 0, y: 0 });
    expect(s.doc.width).toBe(30);
    for (let i = 0; i < 5; i++) s.history.undo();
    expect([s.doc.width, s.doc.height]).toEqual([100, 50]);
    expect(s.gridOf(id).getPixel(5, 5)).toEqual([255, 0, 0, 255]);
  });
});

describe("caviardage irréversible", () => {
  it("le noir est dans les PIXELS de tous les calques, même sous un masque ; l'historique et l'OCR sont purgés", () => {
    const s = doc(64, 64);
    const top = s.addLayer("Texte");
    s.gridOf(top.id).writeRect({ x: 0, y: 0, w: 64, h: 64 }, createPixmap(64, 64, [10, 20, 30, 255]));
    s.addMask(top.id);
    s.doc = { ...s.doc, ocr: { text: "IBAN FR76 3000 6000", lang: "fra", at: "2026-01-01" } };
    const res = redact(s, { x: 10, y: 10, w: 20, h: 8 });
    expect(res.layers).toBe(2);
    expect(res.ocrCleared).toBe(true);
    expect(s.doc.ocr).toBeUndefined();
    for (const l of s.doc.layers) expect(s.gridOf(l.id).getPixel(15, 12)).toEqual([0, 0, 0, 255]);
    expect(Array.from(px(s, 15, 12))).toEqual([0, 0, 0, 255]);
    expect(Array.from(px(s, 40, 40))).toEqual([10, 20, 30, 255]);
    expect(s.history.length).toBe(0);
    expect(s.history.undo()).toBe(false);
    // masqué ou non, désactiver le masque ne révèle rien
    s.updateLayer(top.id, { maskEnabled: false });
    expect(Array.from(px(s, 15, 12))).toEqual([0, 0, 0, 255]);
  });

  it("caviarder la sélection courante", () => {
    const s = doc(64, 64);
    s.setSelection(selectEllipse(64, 64, { x: 20, y: 20, w: 20, h: 20 }));
    redact(s);
    expect(s.gridOf(s.doc.layers[0]!.id).getPixel(30, 30)).toEqual([0, 0, 0, 255]);
    expect(s.gridOf(s.doc.layers[0]!.id).getPixel(2, 2)).toEqual([255, 255, 255, 255]);
  });
});
