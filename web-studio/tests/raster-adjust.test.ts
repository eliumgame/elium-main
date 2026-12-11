import { describe, it, expect } from "vitest";
import {
  applyAdjustment,
  brightness,
  contrast,
  curves,
  exposure,
  hsl,
  levels,
  posterize,
  saturation,
  threshold,
  whiteBalance,
} from "../src/visual/raster/filters/adjust";
import { JobAborted, createPixmap, getPixel, type Pixmap } from "../src/visual/raster/engine/pixmap";
import { srgbToLinear } from "../src/visual/raster/engine/color";

/** Dégradé 256×1 : le pixel x vaut (x, x, x, 255). */
function ramp(): Pixmap {
  const p = createPixmap(256, 1);
  for (let x = 0; x < 256; x++) {
    p.data[x * 4] = x;
    p.data[x * 4 + 1] = x;
    p.data[x * 4 + 2] = x;
    p.data[x * 4 + 3] = 255;
  }
  return p;
}
const px = (p: Pixmap, x: number) => getPixel(p, x, 0);
const near = (a: number, b: number, tol = 1) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tol);

describe("réglages : exposition", () => {
  it("+1 EV double les valeurs linéaires", () => {
    const out = exposure(ramp(), { ev: 1 });
    for (const x of [40, 50, 80, 100, 120]) {
      const lin = srgbToLinear(px(out, x)[0]);
      const expected = 2 * srgbToLinear(x);
      // tolérance de quantification 8 bits
      expect(Math.abs(lin - expected) / expected).toBeLessThan(0.04);
    }
    expect(px(out, 200)[0]).toBe(255); // saturé
  });

  it("-1 EV divise par deux la lumière linéaire ; 0 EV = identité", () => {
    const out = exposure(ramp(), { ev: -1 });
    for (const x of [100, 180, 255]) {
      const lin = srgbToLinear(px(out, x)[0]);
      expect(Math.abs(lin - srgbToLinear(x) / 2) / (srgbToLinear(x) / 2)).toBeLessThan(0.03);
    }
    const id = exposure(ramp(), { ev: 0 });
    expect(Array.from(id.data)).toEqual(Array.from(ramp().data));
  });

  it("ne modifie pas la source, conserve l'alpha et renvoie un nouveau pixmap", () => {
    const src = createPixmap(2, 1, [100, 100, 100, 77]);
    const copy = Array.from(src.data);
    const out = exposure(src, { ev: 1 });
    expect(out).not.toBe(src);
    expect(Array.from(src.data)).toEqual(copy);
    expect(getPixel(out, 0, 0)[3]).toBe(77);
  });
});

describe("réglages : luminosité et contraste", () => {
  it("luminosité +50 ajoute ~127 niveaux, avec bornage", () => {
    const out = brightness(ramp(), { value: 50 });
    near(px(out, 100)[0], 228, 1);
    expect(px(out, 200)[0]).toBe(255);
    const dark = brightness(ramp(), { value: -50 });
    expect(px(dark, 100)[0]).toBe(0);
    near(px(dark, 200)[0], 72, 1);
  });

  it("contraste : 128 est fixe, +100 écarte, -100 resserre", () => {
    const up = contrast(ramp(), { value: 100 });
    near(px(up, 128)[0], 128, 1);
    expect(px(up, 200)[0]).toBe(255);
    expect(px(up, 50)[0]).toBe(0);
    const down = contrast(ramp(), { value: -100 });
    near(px(down, 128)[0], 128, 1);
    expect(px(down, 255)[0]).toBeLessThan(180);
    expect(px(down, 0)[0]).toBeGreaterThan(80);
    expect(Array.from(contrast(ramp(), { value: 0 }).data)).toEqual(Array.from(ramp().data));
  });
});

describe("réglages : niveaux", () => {
  it("noir 50 / blanc 200 sur un dégradé", () => {
    const out = levels(ramp(), { inBlack: 50, inWhite: 200, gamma: 1, outBlack: 0, outWhite: 255 });
    expect(px(out, 20)[0]).toBe(0);
    expect(px(out, 50)[0]).toBe(0);
    near(px(out, 125)[0], 127.5, 1);
    expect(px(out, 200)[0]).toBe(255);
    expect(px(out, 230)[0]).toBe(255);
    near(px(out, 87)[0], ((87 - 50) / 150) * 255, 1);
  });

  it("gamma > 1 éclaircit les tons moyens ; sortie réduite", () => {
    const g = levels(ramp(), { inBlack: 0, inWhite: 255, gamma: 2, outBlack: 0, outWhite: 255 });
    near(px(g, 128)[0], 255 * Math.sqrt(128 / 255), 1);
    const o = levels(ramp(), { inBlack: 0, inWhite: 255, gamma: 1, outBlack: 40, outWhite: 200 });
    expect(px(o, 0)[0]).toBe(40);
    expect(px(o, 255)[0]).toBe(200);
  });

  it("limité à un canal", () => {
    const src = createPixmap(1, 1, [100, 100, 100, 255]);
    const out = levels(src, { inBlack: 0, inWhite: 100, gamma: 1, outBlack: 0, outWhite: 255, channel: "r" });
    expect(getPixel(out, 0, 0)).toEqual([255, 100, 100, 255]);
  });
});

describe("réglages : courbes", () => {
  it("courbe identité = image identique", () => {
    const out = curves(ramp(), {
      points: [
        [0, 0],
        [255, 255],
      ],
    });
    expect(Array.from(out.data)).toEqual(Array.from(ramp().data));
    const out3 = curves(ramp(), {
      points: [
        [0, 0],
        [128, 128],
        [255, 255],
      ],
    });
    for (let x = 0; x < 256; x++) near(px(out3, x)[0], x, 1);
  });

  it("inversion et courbe par canal", () => {
    const inv = curves(ramp(), {
      points: [
        [0, 255],
        [255, 0],
      ],
    });
    for (let x = 0; x < 256; x += 17) near(px(inv, x)[0], 255 - x, 1);
    const src = createPixmap(1, 1, [100, 100, 100, 255]);
    const out = curves(src, {
      points: [
        [0, 255],
        [255, 0],
      ],
      channel: "b",
    });
    expect(getPixel(out, 0, 0)).toEqual([100, 100, 155, 255]);
  });
});

describe("réglages : HSL, saturation, balance des blancs", () => {
  it("teinte +180 : rouge → cyan ; réglage nul = identité", () => {
    const src = createPixmap(1, 1, [255, 0, 0, 255]);
    const out = hsl(src, { hue: 180, saturation: 0, lightness: 0 });
    const p = getPixel(out, 0, 0);
    near(p[0], 0);
    near(p[1], 255);
    near(p[2], 255);
    expect(Array.from(hsl(src, { hue: 0, saturation: 0, lightness: 0 }).data)).toEqual(Array.from(src.data));
  });

  it("saturation HSL -100 = gris, luminosité +100 = blanc, -100 = noir", () => {
    const src = createPixmap(1, 1, [200, 100, 50, 255]);
    const g = getPixel(hsl(src, { hue: 0, saturation: -100, lightness: 0 }), 0, 0);
    expect(g[0]).toBe(g[1]);
    expect(g[1]).toBe(g[2]);
    expect(getPixel(hsl(src, { hue: 0, saturation: 0, lightness: 100 }), 0, 0)).toEqual([255, 255, 255, 255]);
    expect(getPixel(hsl(src, { hue: 0, saturation: 0, lightness: -100 }), 0, 0)).toEqual([0, 0, 0, 255]);
  });

  it("saturation -100 : tous les canaux valent la luminance Rec.709", () => {
    const src = createPixmap(1, 1, [200, 100, 50, 200]);
    // 0,2126·200 + 0,7152·100 + 0,0722·50 = 117,65
    const p = getPixel(saturation(src, { value: -100 }), 0, 0);
    expect(p).toEqual([118, 118, 118, 200]);
    // +0 inchangé, gris inchangé quelle que soit la valeur
    expect(getPixel(saturation(src, { value: 0 }), 0, 0)).toEqual([200, 100, 50, 200]);
    const gray = createPixmap(1, 1, [90, 90, 90, 255]);
    expect(getPixel(saturation(gray, { value: 100 }), 0, 0)).toEqual([90, 90, 90, 255]);
  });

  it("balance des blancs : neutre ≈ identité, chaud = plus de rouge", () => {
    const out0 = whiteBalance(ramp(), { temperature: 0, tint: 0 });
    for (let x = 0; x < 256; x += 5) near(px(out0, x)[0], x, 1);
    const warm = getPixel(whiteBalance(createPixmap(1, 1, [128, 128, 128, 255]), { temperature: 50, tint: 0 }), 0, 0);
    expect(warm[0]).toBeGreaterThan(128);
    expect(warm[2]).toBeLessThan(128);
  });
});

describe("réglages : seuil et postérisation", () => {
  it("seuil net sur la luminance", () => {
    const out = threshold(ramp(), { level: 128 });
    expect(px(out, 127)).toEqual([0, 0, 0, 255]);
    expect(px(out, 128)).toEqual([255, 255, 255, 255]);
    expect(px(out, 0)[0]).toBe(0);
    expect(px(out, 255)[0]).toBe(255);
  });

  it("seuil doux : transition progressive autour du niveau", () => {
    const out = threshold(ramp(), { level: 128, softness: 40 });
    expect(px(out, 80)[0]).toBe(0);
    expect(px(out, 180)[0]).toBe(255);
    near(px(out, 128)[0], 128, 2);
    expect(px(out, 140)[0]).toBeGreaterThan(px(out, 120)[0]);
  });

  it("postérisation à 2 niveaux : 0 ou 255", () => {
    const out = posterize(ramp(), { levels: 2 });
    for (let x = 0; x < 256; x++) expect(px(out, x)[0]).toBe(x < 128 ? 0 : 255);
  });

  it("postérisation à 4 niveaux : 0, 85, 170, 255", () => {
    const out = posterize(ramp(), { levels: 4 });
    const seen = new Set<number>();
    for (let x = 0; x < 256; x++) seen.add(px(out, x)[0]);
    expect(Array.from(seen).sort((a, b) => a - b)).toEqual([0, 85, 170, 255]);
  });
});

describe("applyAdjustment", () => {
  it("aiguille vers les bonnes fonctions", () => {
    const direct = brightness(ramp(), { value: 30 });
    const viaApi = applyAdjustment(ramp(), { type: "brightness", values: { value: 30 } });
    expect(Array.from(viaApi.data)).toEqual(Array.from(direct.data));
    const curveId = applyAdjustment(ramp(), { type: "curves", values: { points: [0, 0, 255, 255] } });
    expect(Array.from(curveId.data)).toEqual(Array.from(ramp().data));
    const lv = applyAdjustment(ramp(), { type: "levels", values: { inBlack: 50, inWhite: 200, channel: "rgb" } });
    expect(px(lv, 50)[0]).toBe(0);
    expect(px(lv, 200)[0]).toBe(255);
  });

  it("traite chaque type connu sans erreur et conserve la taille", () => {
    const src = createPixmap(12, 9);
    for (let i = 0; i < src.data.length; i++) src.data[i] = (i * 37) & 255;
    const types: Array<[string, Record<string, number | number[] | string>]> = [
      ["brightness", { value: 10 }],
      ["contrast", { value: 10 }],
      ["exposure", { ev: 0.5 }],
      ["levels", { inBlack: 10, inWhite: 240, gamma: 1.2, outBlack: 0, outWhite: 255 }],
      ["curves", { points: [0, 0, 100, 140, 255, 255], channel: "g" }],
      ["hsl", { hue: 30, saturation: 10, lightness: 5 }],
      ["saturation", { value: 20 }],
      ["white-balance", { temperature: 20, tint: -10 }],
      ["sharpen", { amount: 80 }],
      ["sharpen", { amount: 80, radius: 2, threshold: 3 }],
      ["blur", { radius: 2 }],
      ["blur", { angle: 30, distance: 4 }],
      ["noise", { amount: 10, monochrome: 1, seed: 3 }],
      ["noise", { strength: 50 }],
      ["threshold", { level: 100 }],
      ["posterize", { levels: 5 }],
    ];
    for (const [type, values] of types) {
      const out = applyAdjustment(src, { type, values });
      expect(out.width).toBe(12);
      expect(out.height).toBe(9);
    }
  });

  it("type inconnu : erreur en français", () => {
    expect(() => applyAdjustment(ramp(), { type: "sepia", values: {} })).toThrow(/inconnu/);
  });
});

describe("réglages : annulation et progression", () => {
  it("un Job annulé lève JobAborted", () => {
    const job = { signal: { aborted: true } };
    const src = createPixmap(4, 4, [1, 2, 3, 255]);
    expect(() => exposure(src, { ev: 1 }, job)).toThrow(JobAborted);
    expect(() => hsl(src, { hue: 10, saturation: 0, lightness: 0 }, job)).toThrow(JobAborted);
    expect(() => threshold(src, { level: 5 }, job)).toThrow(JobAborted);
    expect(() => applyAdjustment(src, { type: "contrast", values: { value: 5 } }, job)).toThrow(JobAborted);
  });

  it("la progression se termine à 1", () => {
    const seen: number[] = [];
    exposure(createPixmap(8, 200, [5, 5, 5, 255]), { ev: 1 }, { progress: (f) => seen.push(f) });
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[seen.length - 1]).toBe(1);
    for (const f of seen) {
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThanOrEqual(1);
    }
  });
});
