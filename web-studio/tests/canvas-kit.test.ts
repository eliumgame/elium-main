// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  alignRects,
  distributeRects,
  pointInRotatedRect,
  resizeRect,
  rotatedBounds,
  rotationFromPointer,
  unionRect,
  PERCENT_BOUNDS,
} from "../src/canvas-kit/geometry";
import { snapRect } from "../src/canvas-kit/snap";
import { cloneNodes, marqueeHits, selectionAfterClick, unitIds } from "../src/canvas-kit/selection";
import { SHAPE_KINDS, shapePrimitive } from "../src/canvas-kit/shapes";
import { richHtmlToText, sanitizeRichHtml } from "../src/canvas-kit/sanitize";

const n = (id: string, x: number, y: number, w: number, h: number, groupId?: string) => ({ id, x, y, w, h, groupId });

describe("canvas-kit/geometry", () => {
  it("union de rectangles", () => {
    expect(unionRect([])).toBeUndefined();
    expect(unionRect([n("a", 0, 0, 10, 10), n("b", 20, 5, 10, 10)])).toEqual({ x: 0, y: 0, w: 30, h: 15 });
  });

  it("boîte englobante d'un rectangle pivoté à 90° échange largeur et hauteur", () => {
    const b = rotatedBounds({ x: 0, y: 0, w: 100, h: 20 }, 90);
    expect(Math.round(b.w)).toBe(20);
    expect(Math.round(b.h)).toBe(100);
    expect(Math.round(b.x + b.w / 2)).toBe(50);
  });

  it("rotation aimantée à 15° et ramenée dans −180…180", () => {
    // pointeur à droite du centre → 90°
    expect(rotationFromPointer(0, 0, 10, 0, true)).toBe(90);
    // 1° d'écart aimanté sur 90
    expect(rotationFromPointer(0, 0, 100, -1.7, true)).toBe(90);
    // pointeur sous le centre → 180 (jamais 540)
    expect(Math.abs(rotationFromPointer(0, 0, 0, 10, true))).toBe(180);
    // libre : pas d'aimantation
    expect(rotationFromPointer(0, 0, 100, -10, false)).not.toBe(90);
  });

  it("redimensionnement : poignée d'angle proportionnelle (Maj) conserve le rapport", () => {
    const o = { x: 10, y: 10, w: 40, h: 20 };
    const r = resizeRect(o, "se", 20, 0, true, { ...PERCENT_BOUNDS, maxX: 1000, maxY: 1000 });
    expect(r.w).toBe(60);
    expect(r.h).toBe(30);
    expect(r.x).toBe(10);
  });

  it("redimensionnement : poignée nord-ouest ancre l'angle opposé et respecte la taille minimale", () => {
    const o = { x: 10, y: 10, w: 40, h: 20 };
    const r = resizeRect(o, "nw", 100, 100, false);
    expect(r.x + r.w).toBe(50);
    expect(r.y + r.h).toBe(30);
    expect(r.w).toBe(PERCENT_BOUNDS.minSize);
  });

  it("alignement sur la sélection et sur la page", () => {
    const rs = [n("a", 0, 0, 10, 10), n("b", 50, 20, 20, 10)];
    expect(alignRects(rs, "right").map((p) => p.x)).toEqual([60, 50]);
    expect(alignRects(rs, "centerY").map((p) => p.y)).toEqual([10, 10]);
    expect(alignRects(rs, "left", { x: 5, y: 0, w: 100, h: 100 }).map((p) => p.x)).toEqual([5, 5]);
  });

  it("répartition à écarts égaux, extrémités fixes", () => {
    const rs = [n("a", 0, 0, 10, 10), n("b", 15, 0, 10, 10), n("c", 90, 0, 10, 10)];
    const out = distributeRects(rs, "x");
    expect(out[0]!.x).toBe(0);
    expect(out[2]!.x).toBe(90);
    expect(out[1]!.x).toBe(45); // écart (100-30)/2 = 35 → 10+35
    expect(distributeRects(rs.slice(0, 2), "x")).toEqual([
      { x: 0, y: 0 },
      { x: 15, y: 0 },
    ]);
  });

  it("test de clic dans un rectangle pivoté", () => {
    const r = { x: 0, y: 0, w: 100, h: 10 };
    // pivoté de 90° autour de (50,5) : devient vertical
    expect(pointInRotatedRect(50, 40, r, 90)).toBe(true);
    expect(pointInRotatedRect(90, 5, r, 90)).toBe(false);
  });
});

describe("canvas-kit/snap", () => {
  it("aimante le centre de l'objet sur le centre de la page et renvoie le guide", () => {
    const r = snapRect(
      { x: 46, y: 10, w: 10, h: 10 },
      { threshold: 2, frame: { x: 0, y: 0, w: 100, h: 100 } },
    );
    expect(r.x).toBe(45); // centre 50
    expect(r.guides).toContainEqual({ x: 50 });
  });

  it("aimante sur le bord d'un autre objet", () => {
    const r = snapRect({ x: 29, y: 0, w: 10, h: 10 }, { threshold: 3, others: [n("o", 0, 100, 30, 10)] });
    expect(r.x).toBe(30);
  });

  it("hors seuil : position inchangée ; la grille ne s'applique que sans guide", () => {
    expect(snapRect({ x: 33, y: 7, w: 5, h: 5 }, { threshold: 1 })).toMatchObject({ x: 33, y: 7, guides: [] });
    expect(snapRect({ x: 33, y: 7, w: 5, h: 5 }, { threshold: 1, grid: 10 })).toMatchObject({ x: 30, y: 10 });
  });
});

describe("canvas-kit/selection", () => {
  const nodes = [n("a", 0, 0, 10, 10, "g"), n("b", 20, 0, 10, 10, "g"), n("c", 50, 50, 10, 10)];
  it("un groupe se sélectionne d'un bloc", () => {
    expect(unitIds(nodes, "a").sort()).toEqual(["a", "b"]);
    expect(selectionAfterClick(nodes, [], "c", false)).toEqual(["c"]);
    expect(selectionAfterClick(nodes, ["c"], "a", true).sort()).toEqual(["a", "b", "c"]);
    expect(selectionAfterClick(nodes, ["a", "b", "c"], "a", true)).toEqual(["c"]);
  });
  it("rectangle de sélection tracé vers le haut/gauche", () => {
    expect(marqueeHits(nodes, { x: 35, y: 35, w: -40, h: -40 })).toEqual(["a", "b"]);
    expect(marqueeHits(nodes, { x: 65, y: 65, w: -20, h: -20 })).toEqual(["c"]);
  });
  it("clonage : ids neufs, groupes distincts de l'original", () => {
    let i = 0;
    const out = cloneNodes(nodes, () => `n${++i}`, 5, 5);
    expect(new Set(out.map((o) => o.id)).size).toBe(3);
    expect(out[0]!.groupId).toBe(out[1]!.groupId);
    expect(out[0]!.groupId).not.toBe("g");
    expect(out[0]!.x).toBe(5);
  });
});

describe("canvas-kit/shapes + sanitize", () => {
  it("les 13 formes ont une primitive SVG", () => {
    expect(SHAPE_KINDS).toHaveLength(13);
    for (const k of SHAPE_KINDS) expect(shapePrimitive(k).tag).toBeTruthy();
    expect(shapePrimitive("roundRect", 80)).toMatchObject({ tag: "rect", rx: 50 });
    expect(shapePrimitive("star").tag).toBe("polygon");
  });

  it("le HTML riche est assaini (script, handlers, formulaires) et réduit en texte", () => {
    const dirty = '<p onclick="x()">Bonjour <b>monde</b><script>alert(1)</script><img src=x onerror=alert(1)><form></form></p>';
    const clean = sanitizeRichHtml(dirty);
    expect(clean).not.toMatch(/script|onclick|onerror|<img|<form/i);
    expect(richHtmlToText(clean)).toBe("Bonjour monde");
  });
});
