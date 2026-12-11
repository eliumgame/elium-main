import { describe, it, expect } from "vitest";
import {
  SRGB_TO_LINEAR,
  buildCurveLut,
  hslToRgb,
  linearToSrgb,
  linearToSrgb8,
  luminance,
  relativeLuminance,
  rgbToHsl,
  srgbToLinear,
  whiteBalanceGains,
} from "../src/visual/raster/engine/color";
import { mulberry32 } from "../src/visual/raster/filters/noise";

describe("color : sRGB ↔ linéaire", () => {
  it("bornes et valeur médiane connues", () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(255)).toBeCloseTo(1, 6);
    expect(srgbToLinear(128)).toBeCloseTo(0.2158605, 5);
    expect(SRGB_TO_LINEAR.length).toBe(256);
  });

  it("aller-retour exact sur les 256 niveaux", () => {
    for (let i = 0; i < 256; i++) expect(linearToSrgb8(srgbToLinear(i))).toBe(i);
  });

  it("linearToSrgb borne et est monotone", () => {
    expect(linearToSrgb(-1)).toBe(0);
    expect(linearToSrgb(2)).toBeCloseTo(255, 6);
    expect(linearToSrgb(0.5)).toBeCloseTo(187.516, 2);
  });
});

describe("color : HSL", () => {
  it("couleurs primaires", () => {
    expect(rgbToHsl(255, 0, 0)).toEqual([0, 1, 0.5]);
    const g = rgbToHsl(0, 255, 0);
    expect(g[0]).toBeCloseTo(120, 6);
    const b = rgbToHsl(0, 0, 255);
    expect(b[0]).toBeCloseTo(240, 6);
    const gray = rgbToHsl(128, 128, 128);
    expect(gray[1]).toBe(0);
    expect(gray[2]).toBeCloseTo(128 / 255, 6);
  });

  it("aller-retour RGB → HSL → RGB sur des couleurs aléatoires", () => {
    const rnd = mulberry32(7);
    for (let k = 0; k < 500; k++) {
      const r = Math.floor(rnd() * 256);
      const g = Math.floor(rnd() * 256);
      const b = Math.floor(rnd() * 256);
      const [h, s, l] = rgbToHsl(r, g, b);
      const [r2, g2, b2] = hslToRgb(h, s, l);
      expect(Math.abs(r2 - r)).toBeLessThan(0.01);
      expect(Math.abs(g2 - g)).toBeLessThan(0.01);
      expect(Math.abs(b2 - b)).toBeLessThan(0.01);
    }
  });

  it("teinte négative ou > 360 ramenée dans le cercle", () => {
    const [r, g, b] = hslToRgb(-120, 1, 0.5);
    expect([Math.round(r), Math.round(g), Math.round(b)]).toEqual([0, 0, 255]);
    const [r2, g2, b2] = hslToRgb(480, 1, 0.5);
    expect([Math.round(r2), Math.round(g2), Math.round(b2)]).toEqual([0, 255, 0]);
  });
});

describe("color : luminance", () => {
  it("Rec.709", () => {
    expect(luminance(255, 255, 255)).toBeCloseTo(255, 6);
    expect(luminance(255, 0, 0)).toBeCloseTo(0.2126 * 255, 6);
    expect(luminance(0, 255, 0)).toBeCloseTo(0.7152 * 255, 6);
    expect(relativeLuminance(255, 255, 255)).toBeCloseTo(1, 6);
    expect(relativeLuminance(0, 0, 0)).toBe(0);
  });
});

describe("color : LUT de courbes", () => {
  it("identité avec deux points alignés ou moins de deux points", () => {
    const lut = buildCurveLut([
      [0, 0],
      [255, 255],
    ]);
    for (let i = 0; i < 256; i++) expect(lut[i]).toBe(i);
    const lut2 = buildCurveLut([[10, 200]]);
    for (let i = 0; i < 256; i++) expect(lut2[i]).toBe(i);
  });

  it("passe par les points de contrôle et reste constante au-delà", () => {
    const lut = buildCurveLut([
      [50, 20],
      [128, 160],
      [200, 230],
    ]);
    expect(lut[50]).toBe(20);
    expect(lut[128]).toBe(160);
    expect(lut[200]).toBe(230);
    expect(lut[0]).toBe(20);
    expect(lut[255]).toBe(230);
  });

  it("monotone, sans dépassement, avec des points qui forceraient un overshoot", () => {
    const lut = buildCurveLut([
      [0, 0],
      [64, 200],
      [128, 210],
      [255, 255],
    ]);
    for (let i = 1; i < 256; i++) expect(lut[i]!).toBeGreaterThanOrEqual(lut[i - 1]!);
    for (let i = 0; i < 256; i++) {
      expect(lut[i]!).toBeGreaterThanOrEqual(0);
      expect(lut[i]!).toBeLessThanOrEqual(255);
    }
    expect(lut[100]!).toBeLessThanOrEqual(210);
    expect(lut[100]!).toBeGreaterThanOrEqual(200);
  });

  it("points désordonnés, abscisses dupliquées et inversion", () => {
    const lut = buildCurveLut([
      [255, 0],
      [0, 255],
    ]);
    for (let i = 0; i < 256; i++) expect(Math.abs(lut[i]! - (255 - i))).toBeLessThanOrEqual(1);
    const dup = buildCurveLut([
      [0, 0],
      [100, 50],
      [100, 120],
      [255, 255],
    ]);
    expect(dup[100]).toBe(120);
  });
});

describe("color : balance des blancs", () => {
  it("(0, 0) donne des gains unitaires", () => {
    const [r, g, b] = whiteBalanceGains(0, 0);
    expect(r).toBeCloseTo(1, 9);
    expect(g).toBeCloseTo(1, 9);
    expect(b).toBeCloseTo(1, 9);
  });

  it("chaud : plus de rouge que de bleu ; froid : l'inverse ; luminance conservée", () => {
    const [r, g, b] = whiteBalanceGains(60, 0);
    expect(r).toBeGreaterThan(1);
    expect(b).toBeLessThan(1);
    expect(0.2126 * r + 0.7152 * g + 0.0722 * b).toBeCloseTo(1, 9);
    const [rc, , bc] = whiteBalanceGains(-60, 0);
    expect(rc).toBeLessThan(1);
    expect(bc).toBeGreaterThan(1);
  });

  it("teinte positive : vert réduit (magenta)", () => {
    const [r, g, b] = whiteBalanceGains(0, 50);
    expect(g).toBeLessThan(r);
    expect(g).toBeLessThan(b);
  });
});
