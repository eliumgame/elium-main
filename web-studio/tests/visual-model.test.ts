// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  artboardPx,
  mmToPx,
  pdfPageSizePt,
  pxToMm,
  rasterSize,
  ARTBOARD_PRESETS,
  clampArtboardSize,
} from "../src/visual/model/units";
import {
  createVisualDoc,
  newEllipse,
  newImage,
  newRect,
  newShape,
  newText,
  usedAssetIds,
  validateVisualDoc,
  visualText,
  VisualDocError,
} from "../src/visual/model/doc";
import {
  addNodes,
  addPage,
  alignNodes,
  distributeNodes,
  duplicateNodes,
  duplicatePage,
  flipNodes,
  groupNodes,
  matchSize,
  moveNodes,
  movePage,
  nodesOf,
  patchNodes,
  removeNodes,
  removePage,
  reorderNodes,
  scaleNodes,
  ungroupNodes,
  refreshGroups,
} from "../src/visual/model/ops";
import { AssetLimitError, assertAssetAllowed, DEFAULT_LIMITS, type AssetRef } from "../src/visual/model/assets";
import { richHtmlToText } from "../src/canvas-kit/sanitize";

const asset = (id: string, size = 1000, w = 100, h = 100): AssetRef => ({
  id,
  name: "a.png",
  mime: "image/png",
  size,
  width: w,
  height: h,
  kind: "image",
});
const H = (c: string) => c.repeat(64);

describe("units", () => {
  it("conversions mm ↔ px à 96 dpi", () => {
    expect(Math.round(mmToPx(25.4))).toBe(96);
    expect(pxToMm(96)).toBeCloseTo(25.4, 6);
  });
  it("taille de page en px pour un A4", () => {
    const a4 = ARTBOARD_PRESETS.find((p) => p.id === "a4-portrait")!;
    const px = artboardPx(a4);
    expect(Math.round(px.w)).toBe(794);
    expect(Math.round(px.h)).toBe(1123);
  });
  it("export raster : badge 85×55 mm à 300 dpi = 1004×650 ; px × échelle", () => {
    const badge = ARTBOARD_PRESETS.find((p) => p.id === "badge")!;
    expect(rasterSize(badge)).toEqual({ w: 1004, h: 650 });
    expect(rasterSize(badge, 2)).toEqual({ w: 2008, h: 1299 });
    const story = ARTBOARD_PRESETS.find((p) => p.id === "story-1080")!;
    expect(rasterSize(story, 2)).toEqual({ w: 2160, h: 3840 });
  });
  it("fonds perdus : l'export les ajoute des deux côtés", () => {
    const a4 = ARTBOARD_PRESETS.find((p) => p.id === "a4-portrait")!; // 3 mm
    const withBleed = rasterSize(a4, 1, true);
    expect(withBleed.w).toBe(Math.round(((210 + 6) / 25.4) * 300));
    const pt = pdfPageSizePt(a4, true);
    expect(pt.w).toBeCloseTo(((210 + 6) / 25.4) * 72, 3);
  });
  it("les dimensions sont bornées", () => {
    expect(clampArtboardSize(1, "px")).toBe(16);
    expect(clampArtboardSize(1e9, "mm")).toBe(2000);
    expect(clampArtboardSize(NaN, "px")).toBe(16);
  });
});

describe("document", () => {
  it("création A4 paysage : une page, 4 styles de texte, pas de base64", () => {
    const d = createVisualDoc({ presetId: "a4-landscape" });
    expect(d.artboard).toMatchObject({ width: 297, height: 210, unit: "mm", dpi: 300 });
    expect(d.pages).toHaveLength(1);
    expect(d.textStyles?.map((s) => s.id)).toEqual(["title", "subtitle", "body", "caption"]);
    expect(JSON.stringify(d)).not.toMatch(/data:image/);
  });

  it("validation : normalise, assainit le texte, rejette l'inexploitable", () => {
    const d = createVisualDoc({ presetId: "square-1080" });
    const raw = JSON.parse(JSON.stringify(d));
    raw.pages[0].layers = [
      { type: "text", id: "t1", html: '<p onclick="x()">ok<script>alert(1)</script></p>', x: 5, y: 5, w: 100, h: 40 },
      { type: "inconnu", id: "z" },
      { type: "rect", id: "t1", x: "pas un nombre", w: -5, h: 0 }, // id dupliqué + valeurs invalides
    ];
    const v = validateVisualDoc(raw);
    const layers = v.pages[0]!.layers;
    expect(layers).toHaveLength(2);
    expect(layers[0]!.type === "text" && layers[0]!.html).not.toMatch(/script|onclick/);
    expect(new Set(layers.map((n) => n.id)).size).toBe(2);
    expect(layers[1]!.w).toBeGreaterThanOrEqual(1);
    expect(() => validateVisualDoc(null)).toThrow(VisualDocError);
    expect(() => validateVisualDoc({ version: 2 })).toThrow(/Version/);
    expect(() => validateVisualDoc({ ...raw, pages: [] })).toThrow(/page/);
  });

  it("ids d'assets : seuls des sha256 sont conservés ; usedAssetIds et texte plein", () => {
    let d = createVisualDoc({ presetId: "square-1080" });
    const a = asset(H("a"));
    d = { ...d, assets: [a] };
    d = addNodes(d, d.pages[0]!.id, [
      newImage(a, 0, 0, 10, 10),
      newText(0, 0, 100, 40, "<p>Bonjour <b>le monde</b></p>"),
    ]);
    expect([...usedAssetIds(d)]).toEqual([H("a")]);
    expect(visualText(d, richHtmlToText)).toContain("Bonjour le monde");
    const raw = JSON.parse(JSON.stringify(d));
    raw.assets.push({ id: "../../evil", name: "x" });
    expect(validateVisualDoc(raw).assets).toHaveLength(1);
  });
});

describe("opérations sur les calques", () => {
  const setup = () => {
    let d = createVisualDoc({ presetId: "square-1080" });
    const pid = d.pages[0]!.id;
    const a = newRect(0, 0, 100, 100);
    const b = newEllipse(200, 0, 100, 100);
    const c = newShape("star", 400, 0, 100, 100);
    d = addNodes(d, pid, [a, b, c]);
    return { d, pid, a, b, c };
  };

  it("empilement : devant, derrière, avancer, reculer", () => {
    const { d, pid, a, b, c } = setup();
    const order = (x: typeof d) => nodesOf(x, pid).map((n) => n.id);
    expect(order(reorderNodes(d, pid, [a.id], "front"))).toEqual([b.id, c.id, a.id]);
    expect(order(reorderNodes(d, pid, [c.id], "back"))).toEqual([c.id, a.id, b.id]);
    expect(order(reorderNodes(d, pid, [a.id], "forward"))).toEqual([b.id, a.id, c.id]);
    expect(order(reorderNodes(d, pid, [c.id], "backward"))).toEqual([a.id, c.id, b.id]);
    expect(reorderNodes(d, pid, [c.id], "forward")).toBe(d); // déjà au sommet : même objet (aucun pas d'historique)
  });

  it("groupe : se déplace d'un bloc, se dégroupe, boîte englobante recalculée", () => {
    const { d, pid, a, b, c } = setup();
    const g = groupNodes(d, pid, [a.id, b.id]);
    expect(g.groupId).toBeTruthy();
    const moved = refreshGroups(moveNodes(g.doc, pid, [a.id], 50, 10), pid);
    const byId = new Map(nodesOf(moved, pid).map((n) => [n.id, n]));
    expect(byId.get(a.id)!.x).toBe(50);
    expect(byId.get(b.id)!.x).toBe(250); // tiré avec son groupe
    expect(byId.get(c.id)!.x).toBe(400); // hors groupe : immobile
    expect(byId.get(g.groupId!)).toMatchObject({ x: 50, y: 10, w: 300, h: 100 });
    const ung = ungroupNodes(moved, pid, [g.groupId!]);
    expect(nodesOf(ung, pid).some((n) => n.type === "group" || n.groupId)).toBe(false);
  });

  it("supprimer un groupe supprime ses membres ; vider un groupe supprime le groupe", () => {
    const { d, pid, a, b, c } = setup();
    const g = groupNodes(d, pid, [a.id, b.id]);
    expect(nodesOf(removeNodes(g.doc, pid, [g.groupId!]), pid).map((n) => n.id)).toEqual([c.id]);
    const one = removeNodes(g.doc, pid, [a.id, b.id]);
    expect(nodesOf(one, pid).map((n) => n.id)).toEqual([c.id]);
  });

  it("duplication : ids neufs, groupe dupliqué distinct, décalage appliqué", () => {
    const { d, pid, a, b } = setup();
    const g = groupNodes(d, pid, [a.id, b.id]);
    const dup = duplicateNodes(g.doc, pid, [a.id], 30, 30);
    expect(dup.ids).toHaveLength(2);
    const layers = nodesOf(dup.doc, pid);
    const copies = layers.filter((n) => dup.ids.includes(n.id));
    expect(copies[0]!.groupId).toBeTruthy();
    expect(copies[0]!.groupId).toBe(copies[1]!.groupId);
    expect(copies[0]!.groupId).not.toBe(g.groupId);
    expect(copies[0]!.x).toBe(30);
    expect(layers.filter((n) => n.type === "group")).toHaveLength(2);
  });

  it("alignement, répartition, même taille, miroir, mise à l'échelle", () => {
    const { d, pid, a, b, c } = setup();
    const right = alignNodes(d, pid, [a.id, b.id, c.id], "right");
    expect(nodesOf(right, pid).map((n) => n.x + n.w)).toEqual([500, 500, 500]);
    const even = distributeNodes(patchNodes(d, pid, { [b.id]: { x: 120 } }), pid, [a.id, b.id, c.id], "x");
    expect(nodesOf(even, pid).map((n) => n.x)).toEqual([0, 200, 400]);
    const sized = matchSize(patchNodes(d, pid, { [b.id]: { w: 50 } }), pid, [a.id, b.id], "w");
    expect(nodesOf(sized, pid)[1]!.w).toBe(100);
    const flipped = nodesOf(flipNodes(d, pid, [a.id, b.id, c.id], "x"), pid);
    expect(flipped.map((n) => n.x)).toEqual([400, 200, 0]);
    expect(flipped.every((n) => n.flipX)).toBe(true);
    const scaled = nodesOf(
      scaleNodes(d, pid, [a.id, b.id, c.id], { x: 0, y: 0, w: 500, h: 100 }, { x: 0, y: 0, w: 1000, h: 200 }),
      pid,
    );
    expect(scaled[2]).toMatchObject({ x: 800, w: 200, h: 200 });
  });

  it("calques verrouillés : ni déplacés ni alignés", () => {
    const { d, pid, a } = setup();
    const locked = patchNodes(d, pid, { [a.id]: { locked: true } });
    expect(nodesOf(moveNodes(locked, pid, [a.id], 99, 99), pid)[0]!.x).toBe(0);
    expect(alignNodes(locked, pid, [a.id], "right")).toBe(locked);
  });

  it("un patch sans effet renvoie le même document (pas de pas d'historique inutile)", () => {
    const { d, pid, a } = setup();
    expect(patchNodes(d, pid, { [a.id]: { x: 0 } })).toBe(d);
    expect(patchNodes(d, pid, { [a.id]: { x: 1 } })).not.toBe(d);
  });
});

describe("pages", () => {
  it("ajout, duplication (ids neufs), réordonnancement, suppression (jamais la dernière)", () => {
    let d = createVisualDoc({ presetId: "square-1080" });
    const p1 = d.pages[0]!.id;
    d = addNodes(d, p1, [newRect(0, 0, 10, 10)]);
    const dup = duplicatePage(d, p1);
    expect(dup.doc.pages).toHaveLength(2);
    expect(dup.doc.pages[1]!.layers[0]!.id).not.toBe(d.pages[0]!.layers[0]!.id);
    const added = addPage(dup.doc, p1);
    expect(added.doc.pages[1]!.id).toBe(added.pageId);
    const moved = movePage(added.doc, added.pageId, 2);
    expect(moved.pages[2]!.id).toBe(added.pageId);
    let few = moved;
    for (const p of [...moved.pages]) few = removePage(few, p.id);
    expect(few.pages).toHaveLength(1);
  });
});

describe("limites d'assets", () => {
  it("40 Mpx par image, 100 assets, 256 Mio par projet ; une image déjà présente est gratuite", () => {
    expect(() => assertAssetAllowed([], { id: H("a"), size: 1, width: 8000, height: 6000 })).toThrow(AssetLimitError); // 48 Mpx
    expect(() => assertAssetAllowed([], { id: H("a"), size: 1, width: 7000, height: 5700 })).not.toThrow(); // 39,9 Mpx
    const full = Array.from({ length: DEFAULT_LIMITS.maxAssets }, (_, i) => asset(i.toString(16).padStart(64, "0")));
    expect(() => assertAssetAllowed(full, { id: H("f"), size: 1, width: 10, height: 10 })).toThrow(/100 images/);
    expect(() => assertAssetAllowed(full, { id: full[3]!.id, size: 1, width: 10, height: 10 })).not.toThrow();
    const heavy = [asset(H("b"), 250 * 1048576)];
    expect(() => assertAssetAllowed(heavy, { id: H("c"), size: 10 * 1048576, width: 10, height: 10 })).toThrow(/Mio/);
  });
});
