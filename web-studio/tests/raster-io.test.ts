import { describe, expect, it } from "vitest";
import { createPixmap } from "../src/visual/raster/engine/pixmap";
import { RasterSession } from "../src/visual/raster/engine/session";
import { decodePng, encodePng, isPng, pngInfo } from "../src/visual/raster/io/png";
import {
  describeMetadata,
  exifSegmentUpright,
  inspectMetadata,
  insertExif,
  jpegHasMetadata,
} from "../src/visual/raster/io/metadata";
import { orientPixmap, sniffMime } from "../src/visual/raster/io/open";
import { SnapshotCache, loadSession, snapshotSession } from "../src/visual/raster/io/persist";
import {
  flattenOnColor,
  parseHex,
  planExport,
  renderExportPixels,
  exportRaster,
  DEFAULT_EXPORT,
} from "../src/visual/raster/io/export";
import { selectRect } from "../src/visual/raster/model/selection";
import { rasterOf, rasterAssetIds } from "../src/visual/raster/model/doc";
import { usedAssetIds } from "../src/visual/model/doc";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];

/** Petit JPEG factice : SOI + APP1 EXIF (orientation 6, marque, modèle, date, pointeur GPS) + EOI. */
function fakeJpeg(orientation = 6): Uint8Array {
  const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
  const make = [...ascii("ACME"), 0];
  const model = [...ascii("Cam1"), 0];
  const date = [...ascii("2024:05:01 10:00:00"), 0];
  // TIFF little-endian, IFD0 à l'offset 8, 5 entrées
  const entries = 5;
  const ifdLen = 2 + entries * 12 + 4;
  const dataStart = 8 + ifdLen;
  const e = (tag: number, type: number, count: number, val: number) => [
    tag & 255,
    tag >> 8,
    type,
    0,
    count & 255,
    0,
    0,
    0,
    val & 255,
    (val >> 8) & 255,
    (val >> 16) & 255,
    (val >> 24) & 255,
  ];
  let off = dataStart;
  const mOff = off;
  off += make.length;
  const moOff = off;
  off += model.length;
  const dOff = off;
  off += date.length;
  const tiff = [
    0x49,
    0x49,
    42,
    0,
    8,
    0,
    0,
    0,
    entries,
    0,
    ...e(0x010f, 2, make.length, mOff),
    ...e(0x0110, 2, model.length, moOff),
    ...e(0x0112, 3, 1, orientation),
    ...e(0x0132, 2, date.length, dOff),
    ...e(0x8825, 4, 1, 0),
    0,
    0,
    0,
    0,
    ...make,
    ...model,
    ...date,
  ];
  const payload = [...ascii("Exif"), 0, 0, ...tiff];
  const len = payload.length + 2;
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...payload, 0xff, 0xd9]);
}

describe("codec PNG", () => {
  it("aller-retour exact, alpha compris (pixels transparents non prémultipliés)", async () => {
    const p = createPixmap(37, 11);
    for (let i = 0; i < p.data.length; i += 4) {
      p.data[i] = (i * 7) & 255;
      p.data[i + 1] = (i * 3) & 255;
      p.data[i + 2] = (i * 11) & 255;
      p.data[i + 3] = i % 8 === 0 ? 0 : (i * 5) & 255;
    }
    const bytes = await encodePng(p, { dpi: 300 });
    expect(isPng(bytes)).toBe(true);
    expect(pngInfo(bytes)).toEqual({ width: 37, height: 11 });
    const back = await decodePng(bytes);
    expect(Array.from(back.data)).toEqual(Array.from(p.data));
  });
  it("refuse un fichier tronqué, corrompu ou trop grand", async () => {
    const bytes = await encodePng(createPixmap(8, 8, [1, 2, 3, 255]));
    await expect(decodePng(bytes.subarray(0, 40))).rejects.toThrow();
    const bad = bytes.slice();
    bad[bad.length - 20] ^= 0xff;
    await expect(decodePng(bad).then((p) => p.data.length)).rejects.toThrow();
    await expect(decodePng(bytes, 10)).rejects.toThrow(/grand/);
    await expect(decodePng(Uint8Array.from([1, 2, 3]))).rejects.toThrow();
  });
});

describe("métadonnées", () => {
  it("lit appareil, date, GPS et orientation ; les décrit en clair", () => {
    const m = inspectMetadata(fakeJpeg(6));
    expect(m).toMatchObject({ hasExif: true, hasGps: true, make: "ACME", model: "Cam1", orientation: 6 });
    expect(m.date).toBe("2024:05:01 10:00:00");
    const lines = describeMetadata(m);
    expect(lines).toContain("Position GPS");
    expect(lines.some((l) => l.includes("ACME Cam1"))).toBe(true);
    expect(jpegHasMetadata(fakeJpeg())).toBe(true);
  });
  it("conserver : le segment est réinséré avec l'orientation remise à 1", () => {
    const seg = exifSegmentUpright(fakeJpeg(6))!;
    const jpeg = insertExif(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), seg);
    expect(inspectMetadata(jpeg).orientation).toBe(1);
    expect(inspectMetadata(jpeg).hasGps).toBe(true);
  });
  it("un JPEG sans EXIF ne révèle rien", () => {
    expect(inspectMetadata(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])).hasExif).toBe(false);
    expect(sniffMime(Uint8Array.from([0xff, 0xd8, 0xff]))).toBe("image/jpeg");
  });
});

describe("orientation EXIF appliquée aux pixels", () => {
  // image 3×2 : le pixel (0,0) est rouge
  const make = () => {
    const p = createPixmap(3, 2, [0, 0, 0, 255]);
    p.data.set([255, 0, 0, 255], 0);
    return p;
  };
  const at = (p: ReturnType<typeof make>, x: number, y: number) =>
    Array.from(p.data.slice((y * p.width + x) * 4, (y * p.width + x) * 4 + 3));
  it("6 = rotation 90° horaire, coin haut-gauche → haut-droite, dimensions échangées", () => {
    const o = orientPixmap(make(), 6);
    expect([o.width, o.height]).toEqual([2, 3]);
    expect(at(o, 1, 0)).toEqual([255, 0, 0]);
  });
  it("3 = 180°, 2 = miroir horizontal, 8 = 90° anti-horaire", () => {
    expect(at(orientPixmap(make(), 3), 2, 1)).toEqual([255, 0, 0]);
    expect(at(orientPixmap(make(), 2), 2, 0)).toEqual([255, 0, 0]);
    const o8 = orientPixmap(make(), 8);
    expect(at(o8, 0, 2)).toEqual([255, 0, 0]);
  });
});

describe("persistance dans un VisualDoc", () => {
  const build = () => {
    const s = RasterSession.create({ width: 40, height: 30, background: WHITE });
    const top = s.addLayer("Rouge");
    s.gridOf(top.id).writeRect({ x: 5, y: 5, w: 10, h: 10 }, createPixmap(10, 10, [255, 0, 0, 255]));
    const m = s.addMask(top.id)!;
    m.writeRect({ x: 0, y: 0, w: 20, h: 30 }, createPixmap(20, 30, [0, 0, 0, 255]));
    s.addAdjustment({ type: "threshold", values: { level: 100 } });
    return { s, top };
  };

  it("snapshot → JSON sans pixels, assets PNG par sha256, rechargement identique", async () => {
    const { s } = build();
    const store = new Map<string, Uint8Array>();
    const doc = await snapshotSession(s, new SnapshotCache(), async (h, b) => void store.set(h, b));
    expect(doc.mode).toBe("retouch");
    expect(JSON.stringify(doc)).not.toContain("data:image");
    const ids = usedAssetIds(doc);
    expect(ids.size).toBeGreaterThanOrEqual(3); // fond + rouge + masque
    for (const id of rasterAssetIds(rasterOf(doc)!)) expect(store.has(id)).toBe(true);
    const { session, missing } = await loadSession(doc, async (h) => store.get(h));
    expect(missing).toEqual([]);
    expect(Array.from(session.composeAll().data)).toEqual(Array.from(s.composeAll().data));
    expect(session.doc.layers.map((l) => l.name)).toEqual(s.doc.layers.map((l) => l.name));
  });

  it("n'encode que les calques modifiés", async () => {
    const { s, top } = build();
    const cache = new SnapshotCache();
    const puts: string[] = [];
    const put = async (h: string) => void puts.push(h);
    await snapshotSession(s, cache, put);
    const first = puts.length;
    await snapshotSession(s, cache, put);
    expect(puts.length).toBe(first); // rien ne change : aucun ré-encodage
    s.gridOf(top.id).writeRect({ x: 0, y: 0, w: 2, h: 2 }, createPixmap(2, 2, [0, 0, 255, 255]));
    await snapshotSession(s, cache, put);
    expect(puts.length).toBe(first + 1);
  });

  it("un asset manquant ou corrompu n'empêche pas l'ouverture : le calque est signalé", async () => {
    const { s } = build();
    const store = new Map<string, Uint8Array>();
    const doc = await snapshotSession(s, new SnapshotCache(), async (h, b) => void store.set(h, b));
    const lost = rasterOf(doc)!.layers[1]!.assetId!;
    store.delete(lost);
    const r = await loadSession(doc, async (h) => store.get(h));
    expect(r.missing).toContain("Rouge");
    expect(r.session.doc.layers).toHaveLength(3);
  });
});

describe("export", () => {
  it("dimensions : document, sélection, redimensionnement ; plafonds", () => {
    const s = RasterSession.create({ width: 200, height: 100, background: WHITE });
    expect(planExport(s, { area: "document" })).toMatchObject({ width: 200, height: 100 });
    expect(planExport(s, { area: "document", width: 100 })).toMatchObject({ width: 100, height: 50 });
    expect(() => planExport(s, { area: "selection" })).toThrow(/sélection/);
    s.setSelection(selectRect(200, 100, { x: 10, y: 10, w: 40, h: 20 }));
    expect(planExport(s, { area: "selection" })).toMatchObject({ width: 40, height: 20 });
    expect(() => planExport(s, { area: "document", width: 100000 })).toThrow();
  });
  it("sélection : hors sélection transparent ; calque seul ; aplatir sur un fond", () => {
    const s = RasterSession.create({ width: 20, height: 20, background: WHITE });
    s.setSelection(selectRect(20, 20, { x: 0, y: 0, w: 10, h: 10 }));
    const o = { ...DEFAULT_EXPORT, area: "selection" as const };
    const px = renderExportPixels(s, o, planExport(s, o));
    expect(px.width).toBe(10);
    expect(Array.from(px.data.slice(0, 4))).toEqual([255, 255, 255, 255]);
    const t = createPixmap(2, 1);
    t.data.set([10, 20, 30, 128], 0);
    flattenOnColor(t, parseHex("#ffffff"));
    expect(t.data[3]).toBe(255);
    expect(t.data[0]).toBeGreaterThan(120);
  });
  it("PNG : ré-encodé depuis la mémoire, sans métadonnées d'origine ; DPI écrit", async () => {
    const s = RasterSession.create({ width: 16, height: 16, background: [10, 20, 30, 255] });
    const meta = inspectMetadata(fakeJpeg());
    const r = await exportRaster(s, { format: "png", dpi: 300, sourceMeta: meta });
    expect(isPng(r.bytes)).toBe(true);
    expect(r.removed.length).toBeGreaterThan(0);
    expect(r.kept).toEqual([]);
    expect(r.mime).toBe("image/png");
    const back = await decodePng(r.bytes);
    expect(Array.from(back.data.slice(0, 4))).toEqual([10, 20, 30, 255]);
  });
  it("TIFF : lisible, mêmes dimensions", async () => {
    const s = RasterSession.create({ width: 12, height: 9, background: [200, 100, 50, 255] });
    const r = await exportRaster(s, { format: "tiff", dpi: 150 });
    expect([r.width, r.height]).toEqual([12, 9]);
    expect(sniffMime(r.bytes)).toBe("image/tiff");
  });
});
