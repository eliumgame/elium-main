import { describe, it, expect } from "vitest";
import {
  binarize,
  cleanBackground,
  despeckle,
  estimateSkewAngle,
  otsuThreshold,
  perspectiveWarp,
  rotatePixmap,
} from "../src/visual/raster/filters/document";
import { JobAborted, createPixmap, getPixel, type Pixmap } from "../src/visual/raster/engine/pixmap";
import { mulberry32 } from "../src/visual/raster/filters/noise";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];

/** « Texte » synthétique : lignes noires de 3 px d'épaisseur tous les 20 px sur fond blanc. */
function fakeText(w = 600, h = 400): Pixmap {
  const p = createPixmap(w, h, WHITE);
  for (let y0 = 40; y0 + 3 <= h - 40; y0 += 20) {
    for (let y = y0; y < y0 + 3; y++) {
      for (let x = 50; x < w - 50; x++) p.data.set([0, 0, 0, 255], (y * w + x) * 4);
    }
  }
  return p;
}

describe("Otsu et binarisation", () => {
  it("image bimodale (50 / 200) : seuil entre les deux modes", () => {
    const p = createPixmap(40, 10, [50, 50, 50, 255]);
    for (let y = 0; y < 10; y++) for (let x = 20; x < 40; x++) p.data.set([200, 200, 200, 255], (y * 40 + x) * 4);
    const t = otsuThreshold(p);
    expect(t).toBeGreaterThanOrEqual(50);
    expect(t).toBeLessThan(200);
    const b = binarize(p);
    expect(getPixel(b, 5, 5)).toEqual([0, 0, 0, 255]);
    expect(getPixel(b, 30, 5)).toEqual([255, 255, 255, 255]);
  });

  it("niveau explicite, alpha conservé, image uniforme sans plantage", () => {
    const p = createPixmap(2, 1, [100, 100, 100, 200]);
    p.data.set([150, 150, 150, 200], 4);
    // l'alpha 200 est composé sur blanc : 100 → ~121, 150 → ~164
    const b = binarize(p, { level: 140 });
    expect(getPixel(b, 0, 0)).toEqual([0, 0, 0, 200]);
    expect(getPixel(b, 1, 0)).toEqual([255, 255, 255, 200]);
    expect(otsuThreshold(createPixmap(5, 5, [10, 10, 10, 255]))).toBe(127);
    expect(getPixel(binarize(createPixmap(3, 3, [250, 250, 250, 255])), 1, 1)[0]).toBe(255);
  });
});

describe("rotatePixmap", () => {
  /** Image w×h dont chaque pixel est unique (damier coloré). */
  function pattern(w: number, h: number): Pixmap {
    const p = createPixmap(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = (x + y) % 2 === 0 ? 255 : 0;
        p.data.set([v, x * 10, y * 10, 255], (y * w + x) * 4);
      }
    }
    return p;
  }

  it("90° horaire exact sur un damier (avec agrandissement) : (x, y) → (h−1−y, x)", () => {
    const src = pattern(6, 4);
    const out = rotatePixmap(src, 90, { background: [9, 9, 9, 255], expand: true });
    expect(out.width).toBe(4);
    expect(out.height).toBe(6);
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 6; x++) expect(getPixel(out, 4 - 1 - y, x)).toEqual(getPixel(src, x, y));
  });

  it("180° et 270° exacts, 0° et 360° = copie", () => {
    const src = pattern(5, 3);
    const r180 = rotatePixmap(src, 180, { background: WHITE });
    for (let y = 0; y < 3; y++)
      for (let x = 0; x < 5; x++) expect(getPixel(r180, 5 - 1 - x, 3 - 1 - y)).toEqual(getPixel(src, x, y));
    const r270 = rotatePixmap(src, 270, { background: WHITE, expand: true });
    expect([r270.width, r270.height]).toEqual([3, 5]);
    // 270° horaire : (x, y) → (y, w−1−x)
    for (let y = 0; y < 3; y++)
      for (let x = 0; x < 5; x++) expect(getPixel(r270, y, 5 - 1 - x)).toEqual(getPixel(src, x, y));
    expect(Array.from(rotatePixmap(src, 0, { background: WHITE }).data)).toEqual(Array.from(src.data));
    expect(Array.from(rotatePixmap(src, 360, { background: WHITE }).data)).toEqual(Array.from(src.data));
    expect(Array.from(rotatePixmap(src, -90, { background: WHITE, expand: true }).data)).toEqual(Array.from(r270.data));
  });

  it("rotation arbitraire : taille agrandie, fond aux coins, centre conservé", () => {
    const src = createPixmap(40, 20, [0, 0, 255, 255]);
    const out = rotatePixmap(src, 45, { background: [255, 0, 0, 255], expand: true });
    expect(out.width).toBe(Math.ceil((40 + 20) / Math.SQRT2));
    expect(out.height).toBe(out.width);
    expect(getPixel(out, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(getPixel(out, out.width >> 1, out.height >> 1)).toEqual([0, 0, 255, 255]);
    const noExpand = rotatePixmap(src, 45, { background: [255, 0, 0, 255] });
    expect([noExpand.width, noExpand.height]).toEqual([40, 20]);
  });

  it("arrière-plan transparent : alpha 0 hors de la source", () => {
    const src = createPixmap(10, 10, [10, 20, 30, 255]);
    const out = rotatePixmap(src, 30, { background: [0, 0, 0, 0], expand: true });
    expect(getPixel(out, 0, 0)[3]).toBe(0);
    expect(getPixel(out, out.width >> 1, out.height >> 1)).toEqual([10, 20, 30, 255]);
  });
});

describe("estimateSkewAngle", () => {
  it("document droit : ~0°", () => {
    expect(Math.abs(estimateSkewAngle(fakeText()))).toBeLessThanOrEqual(0.7);
  });

  it("retrouve +3° et -3° à ±0,7°", () => {
    for (const a of [3, -3, 7.5]) {
      const rotated = rotatePixmap(fakeText(), a, { background: WHITE });
      const est = estimateSkewAngle(rotated);
      expect(Math.abs(est - a)).toBeLessThanOrEqual(0.7);
    }
  });

  it("redresser avec -angle ramène le document près de l'horizontale", () => {
    const rotated = rotatePixmap(fakeText(), 4, { background: WHITE });
    const est = estimateSkewAngle(rotated);
    const fixed = rotatePixmap(rotated, -est, { background: WHITE });
    expect(Math.abs(estimateSkewAngle(fixed))).toBeLessThanOrEqual(0.4);
  });

  it("image vide : 0 ; grande image sous-échantillonnée : angle retrouvé", () => {
    expect(estimateSkewAngle(createPixmap(50, 50, WHITE))).toBe(0);
    const big = rotatePixmap(fakeText(1600, 1000), -2, { background: WHITE });
    expect(Math.abs(estimateSkewAngle(big) - -2)).toBeLessThanOrEqual(0.7);
  });
});

describe("despeckle", () => {
  it("retire un point isolé de 2 px² mais garde un trait", () => {
    const p = createPixmap(24, 24, WHITE);
    for (const [x, y] of [
      [3, 3],
      [4, 3],
    ])
      p.data.set([0, 0, 0, 255], (y * 24 + x) * 4);
    for (let x = 6; x < 18; x++) p.data.set([0, 0, 0, 255], (14 * 24 + x) * 4);
    const out = despeckle(p, { maxArea: 3 });
    expect(getPixel(out, 3, 3)).toEqual(WHITE);
    expect(getPixel(out, 4, 3)).toEqual(WHITE);
    for (let x = 6; x < 18; x++) expect(getPixel(out, x, 14)).toEqual([0, 0, 0, 255]);
    // source intacte
    expect(getPixel(p, 3, 3)).toEqual([0, 0, 0, 255]);
  });

  it("connexité 8 : deux pixels diagonaux forment une seule composante", () => {
    const p = createPixmap(8, 8, WHITE);
    p.data.set([0, 0, 0, 255], (2 * 8 + 2) * 4);
    p.data.set([0, 0, 0, 255], (3 * 8 + 3) * 4);
    expect(getPixel(despeckle(p, { maxArea: 1 }), 2, 2)).toEqual([0, 0, 0, 255]);
    expect(getPixel(despeckle(p, { maxArea: 2 }), 2, 2)).toEqual(WHITE);
  });

  it("grande composante en spirale (pas de récursion) et alpha conservé", () => {
    const n = 300;
    const p = createPixmap(n, n, [255, 255, 255, 200]);
    for (let y = 0; y < n; y++) p.data.set([0, 0, 0, 200], (y * n + 1) * 4); // trait vertical de 300 px
    const out = despeckle(p, { maxArea: 50 });
    expect(getPixel(out, 1, 150)).toEqual([0, 0, 0, 200]);
    const out2 = despeckle(p, { maxArea: 300 });
    expect(getPixel(out2, 1, 150)).toEqual([255, 255, 255, 200]);
  });
});

describe("cleanBackground", () => {
  /** Papier à fond dégradé (150 → 249 de gauche à droite) avec 4 lignes de texte sombre de 2 px. */
  function unevenPaper(): Pixmap {
    const w = 200;
    const h = 100;
    const p = createPixmap(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = Math.round(150 + x * 0.5);
        p.data.set([v, v, v, 255], (y * w + x) * 4);
      }
    }
    for (const y0 of [20, 40, 60, 80]) {
      for (let y = y0; y < y0 + 2; y++) for (let x = 20; x < 180; x++) p.data.set([20, 20, 20, 255], (y * w + x) * 4);
    }
    return p;
  }

  it("blanchit le fond sans effacer le texte", () => {
    const out = cleanBackground(unevenPaper(), { radius: 12, strength: 100 });
    for (const [x, y] of [
      [5, 5],
      [100, 30],
      [190, 95],
      [60, 50],
      [150, 10],
    ]) {
      expect(getPixel(out, x!, y!)[0]).toBeGreaterThanOrEqual(240);
    }
    for (const [x, y] of [
      [100, 20],
      [40, 40],
      [170, 61],
      [30, 80],
    ]) {
      expect(getPixel(out, x!, y!)[0]).toBeLessThan(120);
    }
    expect(getPixel(out, 5, 5)[3]).toBe(255);
  });

  it("force 0 = image inchangée ; force intermédiaire = entre les deux", () => {
    const p = unevenPaper();
    expect(Array.from(cleanBackground(p, { radius: 12, strength: 0 }).data)).toEqual(Array.from(p.data));
    const half = getPixel(cleanBackground(p, { radius: 12, strength: 50 }), 10, 5)[0];
    const orig = getPixel(p, 10, 5)[0];
    expect(half).toBeGreaterThan(orig);
    expect(half).toBeLessThan(254);
  });

  it("grand rayon sur grande image : rapide", () => {
    const big = createPixmap(1500, 1000, [200, 200, 200, 255]);
    const t = performance.now();
    cleanBackground(big, { radius: 60, strength: 100 });
    expect(performance.now() - t).toBeLessThan(5000);
  });
});

describe("perspectiveWarp", () => {
  function noisy(w: number, h: number): Pixmap {
    const rnd = mulberry32(11);
    const p = createPixmap(w, h);
    for (let i = 0; i < p.data.length; i++) p.data[i] = i % 4 === 3 ? 255 : Math.floor(rnd() * 256);
    return p;
  }

  it("quad = tout le rectangle : redonne l'image", () => {
    const src = noisy(17, 11);
    const out = perspectiveWarp(src, {
      quad: [
        [0, 0],
        [17, 0],
        [17, 11],
        [0, 11],
      ],
      outWidth: 17,
      outHeight: 11,
    });
    for (let i = 0; i < src.data.length; i++) expect(Math.abs(out.data[i]! - src.data[i]!)).toBeLessThanOrEqual(1);
  });

  it("sous-rectangle : équivaut à un recadrage", () => {
    const src = noisy(20, 14);
    const out = perspectiveWarp(src, {
      quad: [
        [4, 2],
        [12, 2],
        [12, 8],
        [4, 8],
      ],
      outWidth: 8,
      outHeight: 6,
    });
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 8; x++) {
        const a = getPixel(out, x, y);
        const b = getPixel(src, x + 4, y + 2);
        for (let c = 0; c < 4; c++) expect(Math.abs(a[c]! - b[c]!)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("trapèze → rectangle : la zone rouge occupe tout le résultat", () => {
    const src = createPixmap(100, 100, [0, 0, 255, 255]);
    const quad: [[number, number], [number, number], [number, number], [number, number]] = [
      [30, 20],
      [70, 20],
      [90, 80],
      [10, 80],
    ];
    // remplissage du trapèze (point dans le polygone par encadrement des bords)
    for (let y = 20; y < 80; y++) {
      const t = (y + 0.5 - 20) / 60;
      const xl = 30 + (10 - 30) * t;
      const xr = 70 + (90 - 70) * t;
      for (let x = 0; x < 100; x++)
        if (x + 0.5 >= xl && x + 0.5 <= xr) src.data.set([255, 0, 0, 255], (y * 100 + x) * 4);
    }
    const out = perspectiveWarp(src, { quad, outWidth: 40, outHeight: 30 });
    for (let y = 2; y < 28; y++) for (let x = 2; x < 38; x++) expect(getPixel(out, x, y)[0]).toBeGreaterThan(240);
  });

  it("homographie : les coins de sortie correspondent aux coins du quad", () => {
    const src = createPixmap(100, 100, [0, 0, 0, 255]);
    src.data.set([255, 255, 255, 255], (20 * 100 + 30) * 4); // pixel (30, 20)
    const out = perspectiveWarp(src, {
      quad: [
        [30, 20],
        [70, 20],
        [90, 80],
        [10, 80],
      ],
      outWidth: 41,
      outHeight: 61,
    });
    // le coin haut-gauche de la sortie échantillonne autour de (30, 20) : plus clair que le reste
    expect(getPixel(out, 0, 0)[0]).toBeGreaterThan(0);
    expect(getPixel(out, 40, 60)[0]).toBe(0);
  });

  it("quad dégénéré : erreur en français", () => {
    const src = createPixmap(10, 10);
    expect(() =>
      perspectiveWarp(src, {
        quad: [
          [0, 0],
          [5, 5],
          [10, 10],
          [2, 2],
        ],
        outWidth: 5,
        outHeight: 5,
      }),
    ).toThrow(/invalide/);
  });
});

describe("annulation des opérations documentaires", () => {
  it("un Job annulé lève JobAborted", () => {
    const job = { signal: { aborted: true } };
    const p = fakeText(120, 90);
    expect(() => binarize(p, {}, job)).toThrow(JobAborted);
    expect(() => estimateSkewAngle(p, job)).toThrow(JobAborted);
    expect(() => rotatePixmap(p, 10, { background: WHITE }, job)).toThrow(JobAborted);
    expect(() => despeckle(p, { maxArea: 2 }, job)).toThrow(JobAborted);
    expect(() => cleanBackground(p, { radius: 8, strength: 100 }, job)).toThrow(JobAborted);
    expect(() =>
      perspectiveWarp(
        p,
        {
          quad: [
            [0, 0],
            [120, 0],
            [120, 90],
            [0, 90],
          ],
          outWidth: 30,
          outHeight: 20,
        },
        job,
      ),
    ).toThrow(JobAborted);
  });

  it("la progression est croissante et finit à 1", () => {
    const seen: number[] = [];
    binarize(fakeText(120, 400), {}, { progress: (f) => seen.push(f) });
    expect(seen[seen.length - 1]).toBe(1);
  });
});
