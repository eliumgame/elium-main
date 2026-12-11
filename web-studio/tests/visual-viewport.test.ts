import { describe, expect, it } from "vitest";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampZoom,
  fitView,
  handleCursor,
  resizeNodeRect,
  rulerStep,
  screenToPage,
  selectionBounds,
  zoomAt,
} from "../src/visual/design/viewport";

describe("viewport — zoom et déplacement de la vue", () => {
  it("le zoom est borné", () => {
    expect(clampZoom(0.0001)).toBe(MIN_ZOOM);
    expect(clampZoom(100)).toBe(MAX_ZOOM);
    expect(clampZoom(1.5)).toBe(1.5);
  });

  it("« ajuster » centre la page et la fait tenir avec une marge", () => {
    const v = fitView({ w: 1000, h: 600 }, { w: 1123, h: 794 }, 48);
    expect(v.zoom).toBeCloseTo((600 - 96) / 794, 5);
    expect(v.x + (1123 * v.zoom) / 2).toBeCloseTo(500, 5);
    expect(v.y + (794 * v.zoom) / 2).toBeCloseTo(300, 5);
  });

  it("zoomer autour du pointeur : le point de la page sous le curseur ne bouge pas", () => {
    const v0 = { zoom: 1, x: 120, y: 80 };
    const at = { x: 400, y: 300 };
    const before = screenToPage(v0, at.x, at.y);
    for (const v1 of [zoomAt(v0, 2, at), zoomAt(v0, 0.25, at, true), zoomAt(v0, 1.1, at)]) {
      const after = screenToPage(v1, at.x, at.y);
      expect(after.x).toBeCloseTo(before.x, 6);
      expect(after.y).toBeCloseTo(before.y, 6);
    }
  });
});

describe("viewport — boîtes et poignées", () => {
  it("boîte englobante d'une sélection pivotée", () => {
    const b = selectionBounds([
      { x: 0, y: 0, w: 100, h: 50 },
      { x: 200, y: 100, w: 100, h: 100, rotation: 45 },
    ])!;
    expect(b.x).toBeCloseTo(0, 5);
    expect(b.y).toBeCloseTo(0, 5);
    expect(b.x + b.w).toBeGreaterThan(300); // le carré pivoté dépasse de son rectangle d'origine
  });

  it("redimensionner un nœud non pivoté par la poignée sud-est", () => {
    const r = resizeNodeRect({ x: 10, y: 10, w: 100, h: 50 }, 0, "se", 20, 10, false);
    expect(r).toEqual({ x: 10, y: 10, w: 120, h: 60 });
  });

  it("nœud pivoté : le point opposé à la poignée reste fixe dans la page", () => {
    const start = { x: 100, y: 100, w: 200, h: 100 };
    const rot = 30;
    const rad = (rot * Math.PI) / 180;
    // coin nord-ouest de départ (opposé de la poignée se) dans la page
    const corner = (r: typeof start) => {
      const cx = r.x + r.w / 2;
      const cy = r.y + r.h / 2;
      const dx = -r.w / 2;
      const dy = -r.h / 2;
      return { x: cx + dx * Math.cos(rad) - dy * Math.sin(rad), y: cy + dx * Math.sin(rad) + dy * Math.cos(rad) };
    };
    const next = resizeNodeRect(start, rot, "se", 40, 25, false);
    const a = corner(start);
    const b = corner(next);
    expect(b.x).toBeCloseTo(a.x, 1);
    expect(b.y).toBeCloseTo(a.y, 1);
    expect(next.w).not.toBe(start.w);
  });

  it("Maj conserve les proportions et la taille minimale est respectée", () => {
    const r = resizeNodeRect({ x: 0, y: 0, w: 200, h: 100 }, 0, "se", 100, 0, true);
    expect(r.w / r.h).toBeCloseTo(2, 2);
    const tiny = resizeNodeRect({ x: 0, y: 0, w: 50, h: 50 }, 0, "se", -500, -500, false, 4);
    expect(tiny.w).toBeGreaterThanOrEqual(4);
    expect(tiny.h).toBeGreaterThanOrEqual(4);
  });

  it("le curseur d'une poignée suit la rotation du nœud", () => {
    expect(handleCursor("n", 0)).toBe("ns-resize");
    expect(handleCursor("n", 90)).toBe("ew-resize");
    expect(handleCursor("se", 90)).toBe("nesw-resize");
  });
});

describe("viewport — graduations des règles", () => {
  it("le pas est « lisible » (1, 2, 5 × 10ⁿ) et s'adapte au zoom", () => {
    for (const z of [0.1, 0.5, 1, 2, 8]) {
      const step = rulerStep(z, 1);
      const mant = step / Math.pow(10, Math.floor(Math.log10(step)));
      expect([1, 2, 5, 10]).toContain(Math.round(mant * 1000) / 1000);
      expect(step * z).toBeGreaterThanOrEqual(60 - 1e-9);
    }
    expect(rulerStep(0.1, 1)).toBeGreaterThan(rulerStep(2, 1));
  });
});
