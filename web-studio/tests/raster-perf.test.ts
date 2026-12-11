/**
 * Benchmark reproductible du moteur Retouche (Node, sans GPU, sans worker) : les chiffres sont écrits dans la sortie
 * (« [perf-raster] ») et consignés dans la documentation. Les seuils sont volontairement larges (CI lente) : ils
 * attrapent une régression d'un ordre de grandeur, pas une variation de quelques pour cent.
 *
 * Lancer : `npx vitest run raster-perf`.
 */
import { describe, expect, it } from "vitest";
import { createPixmap } from "../src/visual/raster/engine/pixmap";
import { RasterSession } from "../src/visual/raster/engine/session";
import { BrushStroke } from "../src/visual/raster/tools/brush";
import { encodePng, decodePng } from "../src/visual/raster/io/png";
import { exportRaster } from "../src/visual/raster/io/export";
import { SnapshotCache, snapshotSession } from "../src/visual/raster/io/persist";
import { TILE } from "../src/visual/raster/model/tiles";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const ms = (t0: number) => Math.round(performance.now() - t0);
const log = (s: string) => console.log(`[perf-raster] ${s}`);

/** Image « photo » synthétique (bruit déterministe) : incompressible comme une vraie photo, contrairement à un aplat. */
function photo(w: number, h: number) {
  const p = createPixmap(w, h);
  let x = 123456789;
  for (let i = 0; i < p.data.length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    p.data[i] = x & 255;
    p.data[i + 1] = (x >>> 8) & 255;
    p.data[i + 2] = (x >>> 16) & 255;
    p.data[i + 3] = 255;
  }
  return p;
}

describe("performances du moteur Retouche", () => {
  it("photo 24 Mpx : découpage en tuiles, composition d'une fenêtre, composition complète", () => {
    const w = 6000;
    const h = 4000;
    const src = photo(w, h);
    let t0 = performance.now();
    const s = RasterSession.fromPixmap(src);
    const tiling = ms(t0);
    t0 = performance.now();
    const view = s.compose({ x: 0, y: 0, w: 1920, h: 1080 }); // une fenêtre d'écran à 100 %
    const window1080 = ms(t0);
    t0 = performance.now();
    const all = s.composeAll();
    const full = ms(t0);
    expect(view.width).toBe(1920);
    expect(all.width).toBe(w);
    log(
      `24 Mpx — mise en tuiles ${tiling} ms, fenêtre 1920×1080 ${window1080} ms, composition complète ${full} ms (${Math.ceil(w / TILE) * Math.ceil(h / TILE)} tuiles)`,
    );
    expect(window1080, "composition d'une fenêtre d'écran").toBeLessThan(250);
    expect(tiling + full).toBeLessThan(15_000);
  }, 60_000);

  it("pinceau : une zone de 2 000 × 2 000, un trait de ≈ 4 000 px de long, taille 60", () => {
    // Meilleur de 3 passes : la suite de tests tourne en parallèle, une passe isolée peut être parasitée par la charge.
    let best = Infinity;
    let worstOfBest = 0;
    for (let pass = 0; pass < 3; pass++) {
      const s = RasterSession.create({ width: 2000, height: 2000, background: WHITE });
      const id = s.doc.layers[0]!.id;
      const stroke = new BrushStroke(s, id, { size: 60, hardness: 0.5, color: [20, 20, 200] });
      const t0 = performance.now();
      let worst = 0;
      stroke.begin(100, 100);
      for (let i = 1; i <= 200; i++) {
        const t1 = performance.now();
        stroke.move(100 + (i % 2 ? i * 9 : (200 - i) * 9), 100 + i * 9);
        worst = Math.max(worst, performance.now() - t1);
      }
      stroke.end();
      const perMove = (performance.now() - t0) / 200;
      if (perMove < best) {
        best = perMove;
        worstOfBest = worst;
      }
    }
    log(
      `pinceau — 200 déplacements : ${best.toFixed(2)} ms/déplacement (pire ${worstOfBest.toFixed(1)} ms) → ${(1000 / Math.max(best, 0.001)).toFixed(0)} déplacements/s`,
    );
    expect(best, "au moins 60 mises à jour par seconde (≤ 16 ms)").toBeLessThan(16);
  });

  it("codec PNG : 4 Mpx de bruit (pire cas), encodage puis décodage", async () => {
    const p = photo(2000, 2000);
    let t0 = performance.now();
    const png = await encodePng(p);
    const enc = ms(t0);
    t0 = performance.now();
    const back = await decodePng(png);
    const dec = ms(t0);
    expect(back.width).toBe(2000);
    log(`PNG 4 Mpx (bruit) — encodage ${enc} ms (${(png.length / 1e6).toFixed(1)} Mo), décodage ${dec} ms`);
    expect(enc + dec).toBeLessThan(20_000);
  }, 60_000);

  it("export PNG 24 Mpx et instantané de sauvegarde (fonds blancs : cas courant d'un scan)", async () => {
    const s = RasterSession.create({ width: 6000, height: 4000, background: WHITE });
    let t0 = performance.now();
    const res = await exportRaster(s, { format: "png" });
    const exp = ms(t0);
    expect(res.width).toBe(6000);
    t0 = performance.now();
    const store = new Map<string, Uint8Array>();
    await snapshotSession(s, new SnapshotCache(), async (h, b) => void store.set(h, b));
    const snap = ms(t0);
    log(`24 Mpx (aplat) — export PNG ${exp} ms, instantané de sauvegarde ${snap} ms`);
    expect(exp).toBeLessThan(15_000);
  }, 90_000);

  it("16 calques de 4 Mpx : composition complète et mémoire estimée", () => {
    const s = RasterSession.create({ width: 2000, height: 2000, background: WHITE });
    for (let i = 1; i < 16; i++) {
      const l = s.addLayer(`Calque ${i}`);
      s.gridOf(l.id).writeRect(
        { x: i * 40, y: i * 40, w: 1200, h: 1200 },
        createPixmap(1200, 1200, [i * 15, 80, 200 - i * 10, 160]),
      );
    }
    expect(s.doc.layers.length).toBe(16);
    const t0 = performance.now();
    const out = s.composeAll();
    const t = ms(t0);
    expect(out.width).toBe(2000);
    const bytes = s.memoryBytes();
    log(
      `16 calques 2000×2000 — composition complète ${t} ms, mémoire des tuiles ≈ ${(bytes / 1048576).toFixed(0)} Mio`,
    );
    expect(t).toBeLessThan(10_000);
    expect(bytes, "16 calques de 4 Mpx tiennent sous le plafond de 512 Mio").toBeLessThan(512 * 1048576);
  }, 60_000);
});
