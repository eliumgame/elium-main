import { describe, it, expect } from "vitest";
import { BLEND_MODES, blendPixel, compositeOver, type BlendMode } from "../src/visual/raster/engine/blend";
import { createPixmap, getPixel, type Pixmap } from "../src/visual/raster/engine/pixmap";
import { mulberry32 } from "../src/visual/raster/filters/noise";

type RGBA = [number, number, number, number];
const close = (a: number[], b: number[], tol = 1) => {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) expect(Math.abs(a[i]! - b[i]!)).toBeLessThanOrEqual(tol);
};

describe("blendPixel : modes sur des fonds et sources opaques", () => {
  const bd: RGBA = [200, 100, 50, 255];
  const sc: RGBA = [100, 200, 255, 255];

  it("normal : la source remplace le fond", () => {
    close(blendPixel(bd, sc, "normal", 1), [100, 200, 255, 255]);
  });

  it("multiply = cb·cs", () => {
    // 200·100/255 = 78,4 ; 100·200/255 = 78,4 ; 50·255/255 = 50
    close(blendPixel(bd, sc, "multiply", 1), [78, 78, 50, 255]);
  });

  it("screen = cb + cs − cb·cs", () => {
    // 200+100−78,4 = 221,6 ; 100+200−78,4 = 221,6 ; 50+255−50 = 255
    close(blendPixel(bd, sc, "screen", 1), [222, 222, 255, 255]);
  });

  it("overlay : multiply sous 50 % du fond, screen au-dessus", () => {
    // fond 100 (< 128) + source 200 → 2·100·200/255 = 156,9
    close(blendPixel([100, 100, 100, 255], [200, 200, 200, 255], "overlay", 1), [157, 157, 157, 255]);
    // fond 200 (> 128) + source 100 → 255 − 2·55·155/255 = 188,1
    close(blendPixel([200, 200, 200, 255], [100, 100, 100, 255], "overlay", 1), [188, 188, 188, 255]);
  });

  it("darken et lighten", () => {
    close(blendPixel(bd, sc, "darken", 1), [100, 100, 50, 255]);
    close(blendPixel(bd, sc, "lighten", 1), [200, 200, 255, 255]);
  });

  it("soft-light (formule W3C)", () => {
    // fond 128 (0,502), source blanche : cb + (2cs−1)(√cb − cb) = √cb = 0,7085 → 180,7
    close(blendPixel([128, 128, 128, 255], [255, 255, 255, 255], "soft-light", 1), [181, 181, 181, 255]);
    // source noire : cb − cb(1−cb) = cb² = 0,252 → 64,3
    close(blendPixel([128, 128, 128, 255], [0, 0, 0, 255], "soft-light", 1), [64, 64, 64, 255]);
    // source grise 50 % : inchangé
    close(blendPixel([77, 77, 77, 255], [128, 128, 128, 255], "soft-light", 1), [77, 77, 77, 255], 1);
  });

  it("opacité 50 % d'un rouge opaque sur fond blanc", () => {
    const r = blendPixel([255, 255, 255, 255], [255, 0, 0, 255], "normal", 0.5);
    close(r, [255, 127.5, 127.5, 255]);
  });

  it("opacité 0 : le fond ne change pas ; fond et source transparents : résultat transparent", () => {
    close(blendPixel(bd, sc, "multiply", 0), bd);
    expect(blendPixel([9, 9, 9, 0], [1, 2, 3, 0], "normal", 1)).toEqual([0, 0, 0, 0]);
  });
});

describe("blendPixel : alphas différents de 1", () => {
  it("normal, source et fond à 50 % d'alpha", () => {
    // as = ab = 128/255 ; αr = as + ab(1−as) = 0,752 → 191,75
    // R = as·1 / αr = 0,6675 → 170,2 ; B = (1−as)·ab·1 / αr = 0,3325 → 84,8
    const r = blendPixel([0, 0, 255, 128], [255, 0, 0, 128], "normal", 1);
    close(r, [170, 0, 85, 192]);
  });

  it("multiply, source et fond à 50 % d'alpha", () => {
    // R : numérateur = 0,0980 + 0,0775 + 0,1961 = 0,3716 ; /0,752 = 0,4942 → 126,0
    // G : cb=0,3922 cs=0,7843 B=0,3076 → (0,49804·0,50196·0,7843 + 0,25196·0,3076 + 0,49804·0,50196·0,3922)/0,752 → 0,4942 → 126,0
    // B : cb=0,1961 cs=1 B=0,1961 → (0,2500·1 + 0,25197·0,1961 + 0,2500·0,1961)/0,752 → 0,4634 → 118,2
    const r = blendPixel([200, 100, 50, 128], [100, 200, 255, 128], "multiply", 1);
    close(r, [126, 126, 118, 192]);
  });

  it("source opaque sur fond semi-transparent : le fond n'influe pas sur la couleur en normal", () => {
    close(blendPixel([10, 20, 30, 64], [200, 50, 100, 255], "normal", 1), [200, 50, 100, 255]);
  });

  it("multiply sur fond totalement transparent : la source reste intacte", () => {
    close(blendPixel([0, 0, 0, 0], [200, 50, 100, 255], "multiply", 1), [200, 50, 100, 255]);
  });
});

describe("compositeOver", () => {
  it("rouge opaque à 100 % sur fond blanc", () => {
    const dst = createPixmap(4, 4, [255, 255, 255, 255]);
    const src = createPixmap(4, 4, [255, 0, 0, 255]);
    compositeOver(dst, src, { dx: 0, dy: 0, opacity: 1, mode: "normal" });
    close(getPixel(dst, 2, 2), [255, 0, 0, 255], 0);
  });

  it("opacité 50 % : (255, 127/128, 127/128)", () => {
    const dst = createPixmap(4, 4, [255, 255, 255, 255]);
    const src = createPixmap(4, 4, [255, 0, 0, 255]);
    compositeOver(dst, src, { dx: 0, dy: 0, opacity: 0.5, mode: "normal" });
    for (const [x, y] of [
      [0, 0],
      [3, 3],
      [1, 2],
    ] as const) {
      const p = getPixel(dst, x, y);
      expect(p[0]).toBe(255);
      expect([127, 128]).toContain(p[1]);
      expect([127, 128]).toContain(p[2]);
      expect(p[3]).toBe(255);
    }
  });

  it("masque à 0 : aucun changement ; masque à 255 : composition complète ; masque à 128 : environ la moitié", () => {
    const white: RGBA = [255, 255, 255, 255];
    const src = createPixmap(3, 3, [255, 0, 0, 255]);
    const d0 = createPixmap(3, 3, white);
    compositeOver(d0, src, { dx: 0, dy: 0, opacity: 1, mode: "normal", mask: createPixmap(3, 3, [0, 0, 0, 255]) });
    expect(Array.from(d0.data)).toEqual(Array.from(createPixmap(3, 3, white).data));
    const d1 = createPixmap(3, 3, white);
    compositeOver(d1, src, { dx: 0, dy: 0, opacity: 1, mode: "normal", mask: createPixmap(3, 3, [255, 9, 9, 255]) });
    close(getPixel(d1, 1, 1), [255, 0, 0, 255], 0);
    const d2 = createPixmap(3, 3, white);
    compositeOver(d2, src, { dx: 0, dy: 0, opacity: 1, mode: "normal", mask: createPixmap(3, 3, [128, 0, 0, 255]) });
    close(getPixel(d2, 1, 1), [255, 127, 127, 255], 1);
  });

  it("masque de taille différente : erreur claire", () => {
    const dst = createPixmap(3, 3);
    const src = createPixmap(3, 3, [1, 1, 1, 255]);
    expect(() =>
      compositeOver(dst, src, { dx: 0, dy: 0, opacity: 1, mode: "normal", mask: createPixmap(2, 2) }),
    ).toThrow(/masque/i);
  });

  it("décalage et clipping aux bords", () => {
    const dst = createPixmap(3, 3, [0, 0, 0, 255]);
    const src = createPixmap(2, 2, [255, 255, 255, 255]);
    compositeOver(dst, src, { dx: -1, dy: -1, opacity: 1, mode: "normal" });
    expect(getPixel(dst, 0, 0)).toEqual([255, 255, 255, 255]);
    expect(getPixel(dst, 1, 0)).toEqual([0, 0, 0, 255]);
    expect(getPixel(dst, 0, 1)).toEqual([0, 0, 0, 255]);
    const dst2 = createPixmap(3, 3, [0, 0, 0, 255]);
    compositeOver(dst2, src, { dx: 2, dy: 2, opacity: 1, mode: "normal" });
    expect(getPixel(dst2, 2, 2)).toEqual([255, 255, 255, 255]);
    expect(getPixel(dst2, 1, 2)).toEqual([0, 0, 0, 255]);
    // entièrement hors du fond : sans effet ni erreur
    compositeOver(dst2, src, { dx: 50, dy: 50, opacity: 1, mode: "normal" });
  });

  it("region limite l'écriture", () => {
    const dst = createPixmap(4, 4, [0, 0, 0, 255]);
    const src = createPixmap(4, 4, [255, 255, 255, 255]);
    compositeOver(dst, src, { dx: 0, dy: 0, opacity: 1, mode: "normal", region: { x: 1, y: 1, w: 2, h: 2 } });
    let white = 0;
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) if (getPixel(dst, x, y)[0] === 255) white++;
    expect(white).toBe(4);
    expect(getPixel(dst, 1, 1)[0]).toBe(255);
    expect(getPixel(dst, 0, 0)[0]).toBe(0);
    expect(getPixel(dst, 3, 3)[0]).toBe(0);
  });

  it("source transparente : pas de changement ; fond transparent : la source (avec son opacité) est posée", () => {
    const dst = createPixmap(2, 2, [10, 20, 30, 255]);
    compositeOver(dst, createPixmap(2, 2, [255, 0, 0, 0]), { dx: 0, dy: 0, opacity: 1, mode: "multiply" });
    expect(getPixel(dst, 0, 0)).toEqual([10, 20, 30, 255]);
    const empty = createPixmap(2, 2);
    compositeOver(empty, createPixmap(2, 2, [200, 100, 50, 255]), { dx: 0, dy: 0, opacity: 0.5, mode: "multiply" });
    close(getPixel(empty, 1, 1), [200, 100, 50, 128]);
  });

  it("concorde avec blendPixel pour tous les modes, alphas aléatoires", () => {
    const rnd = mulberry32(42);
    const rand = (): Pixmap => {
      const p = createPixmap(8, 8);
      for (let i = 0; i < p.data.length; i++) p.data[i] = Math.floor(rnd() * 256);
      return p;
    };
    for (const mode of BLEND_MODES as BlendMode[]) {
      const dst = rand();
      const src = rand();
      const expected: RGBA[] = [];
      for (let y = 0; y < 8; y++)
        for (let x = 0; x < 8; x++) expected.push(blendPixel(getPixel(dst, x, y), getPixel(src, x, y), mode, 0.7));
      compositeOver(dst, src, { dx: 0, dy: 0, opacity: 0.7, mode });
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) close(getPixel(dst, x, y), expected[y * 8 + x]!, 1);
    }
  });
});
