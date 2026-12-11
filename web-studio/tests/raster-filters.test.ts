import { describe, it, expect } from "vitest";
import { directionalBlur, gaussianBlur, boxRadiiForSigma } from "../src/visual/raster/filters/blur";
import { sharpen, unsharpMask } from "../src/visual/raster/filters/sharpen";
import { addNoise, denoise, mulberry32 } from "../src/visual/raster/filters/noise";
import { pixelate, vignette } from "../src/visual/raster/filters/stylize";
import { JobAborted, createPixmap, getPixel, type Pixmap } from "../src/visual/raster/engine/pixmap";

const sumChannel = (p: Pixmap, c: number) => {
  let s = 0;
  for (let i = c; i < p.data.length; i += 4) s += p.data[i]!;
  return s;
};

/** Mire : fond noir opaque, ligne blanche verticale de 1 px en x = lx. */
function lineMire(w: number, h: number, lx: number): Pixmap {
  const p = createPixmap(w, h, [0, 0, 0, 255]);
  for (let y = 0; y < h; y++) {
    const i = (y * w + lx) * 4;
    p.data[i] = p.data[i + 1] = p.data[i + 2] = 255;
  }
  return p;
}

describe("flou gaussien", () => {
  it("image uniforme inchangée (opaque et semi-transparente)", () => {
    const a = createPixmap(31, 17, [120, 80, 200, 255]);
    expect(Array.from(gaussianBlur(a, { radius: 4 }).data)).toEqual(Array.from(a.data));
    const b = createPixmap(31, 17, [120, 80, 200, 128]);
    const out = gaussianBlur(b, { radius: 4 });
    for (let i = 0; i < out.data.length; i += 4) {
      expect(Math.abs(out.data[i]! - 120)).toBeLessThanOrEqual(1);
      expect(Math.abs(out.data[i + 1]! - 80)).toBeLessThanOrEqual(1);
      expect(Math.abs(out.data[i + 2]! - 200)).toBeLessThanOrEqual(1);
      expect(Math.abs(out.data[i + 3]! - 128)).toBeLessThanOrEqual(1);
    }
  });

  it("rayon nul ou minuscule : copie de l'original (nouveau pixmap)", () => {
    const a = lineMire(16, 8, 8);
    const out = gaussianBlur(a, { radius: 0 });
    expect(out).not.toBe(a);
    expect(Array.from(out.data)).toEqual(Array.from(a.data));
  });

  it("mire : somme des intensités conservée à ±1 %, pic abaissé, symétrie", () => {
    const m = lineMire(64, 40, 32);
    const out = gaussianBlur(m, { radius: 3 });
    const before = sumChannel(m, 0);
    const after = sumChannel(out, 0);
    expect(Math.abs(after - before) / before).toBeLessThan(0.01);
    const row = 20;
    const peak = getPixel(out, 32, row)[0];
    expect(peak).toBeLessThan(255 / 2);
    expect(peak).toBeGreaterThan(20);
    for (let k = 1; k <= 12; k++) {
      expect(getPixel(out, 32 + k, row)[0]).toBe(getPixel(out, 32 - k, row)[0]);
    }
    // profil décroissant à partir du pic
    for (let k = 0; k < 10; k++)
      expect(getPixel(out, 32 + k, row)[0]).toBeGreaterThanOrEqual(getPixel(out, 33 + k, row)[0]);
    // l'alpha reste opaque, les canaux restent égaux
    expect(getPixel(out, 30, row)[3]).toBe(255);
    expect(getPixel(out, 30, row)[0]).toBe(getPixel(out, 30, row)[2]);
  });

  it("le profil approche un gaussien (écart-type ≈ rayon)", () => {
    const m = lineMire(101, 5, 50);
    const sigma = 5;
    const out = gaussianBlur(m, { radius: sigma });
    const row = 2;
    const total = sumChannel(out, 0) / 255 / 5;
    let m2 = 0;
    for (let x = 0; x < 101; x++) m2 += ((x - 50) ** 2 * getPixel(out, x, row)[0]) / 255;
    const std = Math.sqrt(m2 / total);
    expect(std).toBeGreaterThan(sigma * 0.9);
    expect(std).toBeLessThan(sigma * 1.1);
    expect(boxRadiiForSigma(sigma).every((r) => r >= 1)).toBe(true);
  });

  it("flou prémultiplié : la couleur n'est pas assombrie par les pixels transparents", () => {
    // moitié gauche transparente (0,0,0,0), moitié droite blanche opaque
    const p = createPixmap(40, 10);
    for (let y = 0; y < 10; y++) for (let x = 20; x < 40; x++) p.data.set([255, 255, 255, 255], (y * 40 + x) * 4);
    const out = gaussianBlur(p, { radius: 3 });
    for (let x = 15; x < 25; x++) {
      const px = getPixel(out, x, 5);
      if (px[3] > 10) expect(px[0]).toBeGreaterThanOrEqual(253);
    }
    const mid = getPixel(out, 20, 5);
    expect(mid[3]).toBeGreaterThan(100);
    expect(mid[3]).toBeLessThan(155);
  });

  it("coût indépendant du rayon (pas quadratique)", () => {
    const p = createPixmap(1200, 800, [30, 60, 90, 255]);
    for (let i = 0; i < p.data.length; i += 4) p.data[i] = (i >> 3) & 255;
    const t0 = performance.now();
    gaussianBlur(p, { radius: 2 });
    const small = performance.now() - t0;
    const t1 = performance.now();
    gaussianBlur(p, { radius: 120 });
    const large = performance.now() - t1;
    expect(large).toBeLessThan(small * 4 + 400);
  });

  it("annulation et progression", () => {
    const p = createPixmap(20, 20, [1, 2, 3, 255]);
    expect(() => gaussianBlur(p, { radius: 3 }, { signal: { aborted: true } })).toThrow(JobAborted);
    const seen: number[] = [];
    gaussianBlur(p, { radius: 3 }, { progress: (f) => seen.push(f) });
    expect(seen[seen.length - 1]).toBe(1);
  });
});

describe("flou directionnel", () => {
  it("image uniforme inchangée", () => {
    const a = createPixmap(20, 20, [10, 200, 30, 255]);
    const out = directionalBlur(a, { angle: 37, distance: 9 });
    for (let i = 0; i < out.data.length; i++) expect(Math.abs(out.data[i]! - a.data[i]!)).toBeLessThanOrEqual(1);
  });

  it("horizontal : une ligne verticale s'étale en x, somme conservée, symétrique", () => {
    const m = lineMire(61, 11, 30);
    const out = directionalBlur(m, { angle: 0, distance: 10 });
    const row = 5;
    expect(getPixel(out, 30, row)[0]).toBeLessThan(150);
    expect(getPixel(out, 26, row)[0]).toBeGreaterThan(0);
    expect(getPixel(out, 34, row)[0]).toBeGreaterThan(0);
    expect(getPixel(out, 20, row)[0]).toBe(0);
    for (let k = 1; k <= 8; k++)
      expect(Math.abs(getPixel(out, 30 + k, row)[0] - getPixel(out, 30 - k, row)[0])).toBeLessThanOrEqual(1);
    expect(Math.abs(sumChannel(out, 0) - sumChannel(m, 0)) / sumChannel(m, 0)).toBeLessThan(0.02);
  });

  it("vertical sur une ligne verticale : sans effet visible", () => {
    const m = lineMire(21, 40, 10);
    const out = directionalBlur(m, { angle: 90, distance: 8 });
    expect(getPixel(out, 10, 20)[0]).toBeGreaterThanOrEqual(254);
    expect(getPixel(out, 9, 20)[0]).toBeLessThanOrEqual(1);
  });

  it("annulation", () => {
    expect(() => directionalBlur(createPixmap(8, 8), { angle: 0, distance: 5 }, { signal: { aborted: true } })).toThrow(
      JobAborted,
    );
  });
});

describe("netteté", () => {
  /** Arête verticale : 100 à gauche, 160 à droite. */
  const edge = () => {
    const p = createPixmap(32, 8, [100, 100, 100, 255]);
    for (let y = 0; y < 8; y++) for (let x = 16; x < 32; x++) p.data.set([160, 160, 160, 255], (y * 32 + x) * 4);
    return p;
  };

  it("masque flou : le contraste local augmente de part et d'autre de l'arête", () => {
    const out = unsharpMask(edge(), { amount: 100, radius: 2, threshold: 0 });
    expect(getPixel(out, 15, 4)[0]).toBeLessThan(100);
    expect(getPixel(out, 16, 4)[0]).toBeGreaterThan(160);
    // loin de l'arête : inchangé
    expect(getPixel(out, 2, 4)[0]).toBe(100);
    expect(getPixel(out, 29, 4)[0]).toBe(160);
    expect(getPixel(out, 15, 4)[3]).toBe(255);
  });

  it("seuil élevé : aucune modification ; image uniforme inchangée", () => {
    const e = edge();
    const out = unsharpMask(e, { amount: 200, radius: 2, threshold: 200 });
    expect(Array.from(out.data)).toEqual(Array.from(e.data));
    const u = createPixmap(10, 10, [77, 88, 99, 255]);
    expect(Array.from(unsharpMask(u, { amount: 300, radius: 3, threshold: 0 }).data)).toEqual(Array.from(u.data));
  });

  it("sharpen = netteté de rayon 1", () => {
    const e = edge();
    const a = sharpen(e, { amount: 150 });
    const b = unsharpMask(e, { amount: 150, radius: 1, threshold: 0 });
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
    expect(getPixel(a, 15, 4)[0]).toBeLessThan(100);
  });
});

describe("bruit", () => {
  const gray = () => createPixmap(100, 100, [128, 128, 128, 255]);

  it("déterministe : même graine = même résultat, graine différente = autre résultat", () => {
    const a = addNoise(gray(), { amount: 30, seed: 5 });
    const b = addNoise(gray(), { amount: 30, seed: 5 });
    const c = addNoise(gray(), { amount: 30, seed: 6 });
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
    expect(Array.from(a.data)).not.toEqual(Array.from(c.data));
  });

  it("moyenne ≈ inchangée, alpha conservé, amount 0 = identité", () => {
    const a = addNoise(gray(), { amount: 30, seed: 1 });
    for (let c = 0; c < 3; c++) {
      const mean = sumChannel(a, c) / (100 * 100);
      expect(Math.abs(mean - 128)).toBeLessThan(1);
    }
    expect(sumChannel(a, 3)).toBe(255 * 100 * 100);
    expect(Array.from(addNoise(gray(), { amount: 0 }).data)).toEqual(Array.from(gray().data));
  });

  it("l'amplitude croît avec amount ; monochrome = même bruit sur R, V, B", () => {
    const std = (p: Pixmap) => {
      const mean = sumChannel(p, 0) / 10000;
      let s = 0;
      for (let i = 0; i < p.data.length; i += 4) s += (p.data[i]! - mean) ** 2;
      return Math.sqrt(s / 10000);
    };
    expect(std(addNoise(gray(), { amount: 40, seed: 2 }))).toBeGreaterThan(
      std(addNoise(gray(), { amount: 10, seed: 2 })),
    );
    const m = addNoise(gray(), { amount: 40, seed: 2, monochrome: true });
    for (let i = 0; i < m.data.length; i += 4) {
      expect(m.data[i]).toBe(m.data[i + 1]);
      expect(m.data[i]).toBe(m.data[i + 2]);
    }
    const color = addNoise(gray(), { amount: 40, seed: 2, monochrome: false });
    let diff = 0;
    for (let i = 0; i < color.data.length; i += 4) if (color.data[i] !== color.data[i + 1]) diff++;
    expect(diff).toBeGreaterThan(1000);
  });

  it("mulberry32 : séquence reproductible dans [0, 1)", () => {
    const a = mulberry32(123);
    const b = mulberry32(123);
    for (let i = 0; i < 100; i++) {
      const v = a();
      expect(v).toBe(b());
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it("denoise : supprime un point isolé (force 100), à moitié (force 50), inchangé (force 0)", () => {
    const p = createPixmap(9, 9, [100, 100, 100, 255]);
    p.data.set([255, 255, 255, 255], (4 * 9 + 4) * 4);
    expect(getPixel(denoise(p, { strength: 100 }), 4, 4)).toEqual([100, 100, 100, 255]);
    const half = getPixel(denoise(p, { strength: 50 }), 4, 4)[0];
    expect(Math.abs(half - 177.5)).toBeLessThanOrEqual(1);
    expect(Array.from(denoise(p, { strength: 0 }).data)).toEqual(Array.from(p.data));
  });

  it("denoise : identique à une médiane 3×3 naïve (bords répliqués)", () => {
    const rnd = mulberry32(9);
    const p = createPixmap(13, 11);
    for (let i = 0; i < p.data.length; i++) p.data[i] = Math.floor(rnd() * 256);
    const out = denoise(p, { strength: 100 });
    for (let y = 0; y < 11; y++) {
      for (let x = 0; x < 13; x++) {
        for (let c = 0; c < 3; c++) {
          const vals: number[] = [];
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const xx = Math.min(12, Math.max(0, x + dx));
              const yy = Math.min(10, Math.max(0, y + dy));
              vals.push(p.data[(yy * 13 + xx) * 4 + c]!);
            }
          }
          vals.sort((a, b) => a - b);
          expect(out.data[(y * 13 + x) * 4 + c]).toBe(vals[4]);
        }
        expect(out.data[(y * 13 + x) * 4 + 3]).toBe(p.data[(y * 13 + x) * 4 + 3]);
      }
    }
  });

  it("annulation", () => {
    const job = { signal: { aborted: true } };
    expect(() => addNoise(createPixmap(4, 4), { amount: 10 }, job)).toThrow(JobAborted);
    expect(() => denoise(createPixmap(4, 4), { strength: 10 }, job)).toThrow(JobAborted);
  });
});

describe("stylisation", () => {
  it("pixelisation : blocs constants, valeur = moyenne, blocs de bord partiels", () => {
    const rnd = mulberry32(3);
    const p = createPixmap(10, 7);
    for (let i = 0; i < p.data.length; i += 4) {
      p.data[i] = Math.floor(rnd() * 256);
      p.data[i + 1] = Math.floor(rnd() * 256);
      p.data[i + 2] = Math.floor(rnd() * 256);
      p.data[i + 3] = 255;
    }
    const out = pixelate(p, { size: 4 });
    for (let by = 0; by < 7; by += 4) {
      for (let bx = 0; bx < 10; bx += 4) {
        const ref = getPixel(out, bx, by);
        let sum = 0;
        let n = 0;
        for (let y = by; y < Math.min(7, by + 4); y++) {
          for (let x = bx; x < Math.min(10, bx + 4); x++) {
            expect(getPixel(out, x, y)).toEqual(ref);
            sum += getPixel(p, x, y)[0];
            n++;
          }
        }
        expect(Math.abs(ref[0] - sum / n)).toBeLessThanOrEqual(1);
      }
    }
    expect(Array.from(pixelate(p, { size: 1 }).data)).toEqual(Array.from(p.data));
  });

  it("vignette : le coin est plus sombre que le centre, le centre est intact", () => {
    const w = createPixmap(100, 80, [255, 255, 255, 255]);
    const out = vignette(w, { amount: 80, size: 40, feather: 60 });
    expect(getPixel(out, 50, 40)[0]).toBe(255);
    expect(getPixel(out, 0, 0)[0]).toBeLessThan(getPixel(out, 50, 40)[0]);
    expect(getPixel(out, 0, 0)[0]).toBeLessThan(80);
    expect(getPixel(out, 0, 0)[3]).toBe(255);
    // monotone du centre vers le coin
    let prev = 256;
    for (let k = 0; k < 40; k++) {
      const v = getPixel(out, 50 + Math.round(k * 1.2), 40 + k)[0];
      expect(v).toBeLessThanOrEqual(prev);
      prev = v;
    }
  });

  it("vignette négative éclaircit les coins ; amount 0 = identité", () => {
    const b = createPixmap(60, 60, [0, 0, 0, 255]);
    const out = vignette(b, { amount: -80, size: 30, feather: 50 });
    expect(getPixel(out, 0, 0)[0]).toBeGreaterThan(getPixel(out, 30, 30)[0]);
    expect(Array.from(vignette(b, { amount: 0, size: 30, feather: 50 }).data)).toEqual(Array.from(b.data));
  });

  it("annulation", () => {
    const job = { signal: { aborted: true } };
    expect(() => pixelate(createPixmap(8, 8), { size: 2 }, job)).toThrow(JobAborted);
    expect(() => vignette(createPixmap(8, 8), { amount: 10, size: 10, feather: 10 }, job)).toThrow(JobAborted);
    expect(() => unsharpMask(createPixmap(8, 8), { amount: 10, radius: 1, threshold: 0 }, job)).toThrow(JobAborted);
  });
});
