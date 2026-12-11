import { describe, expect, it } from "vitest";
import { unzipSync, zipSync } from "fflate";
import { createPixmap } from "../src/visual/raster/engine/pixmap";
import { RasterSession } from "../src/visual/raster/engine/session";
import { DisplayCache } from "../src/visual/raster/engine/display";
import { SnapshotCache, loadSession, snapshotSession } from "../src/visual/raster/io/persist";
import { rasterAssetIds, rasterOf } from "../src/visual/raster/model/doc";
import { redact } from "../src/visual/raster/tools/redact";
import { isVisualFile, visualFromEliumFile, visualToEliumFile } from "../src/visual/format/eliumVisual";
import { readEliumPackage, writeEliumPackage } from "../src/format/elium-package";
import { sniffEliumKind } from "../src/workspace/content";
import { generateIdentity } from "../src/sign/keys";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const PWD = "pw-elium-solide-3";

/** Document de test : fond blanc, calque rouge avec masque, calque de réglage. */
function build() {
  const s = RasterSession.create({ width: 64, height: 48, background: WHITE });
  const top = s.addLayer("Rouge");
  s.gridOf(top.id).writeRect({ x: 8, y: 8, w: 24, h: 24 }, createPixmap(24, 24, [200, 10, 10, 255]));
  const m = s.addMask(top.id)!;
  m.writeRect({ x: 0, y: 0, w: 20, h: 48 }, createPixmap(20, 48, [0, 0, 0, 255]));
  s.addAdjustment({ type: "exposure", values: { ev: 0.5 } });
  return s;
}

async function snapshot(s: RasterSession) {
  const store = new Map<string, Uint8Array>();
  const doc = await snapshotSession(s, new SnapshotCache(), async (h, b) => void store.set(h, b));
  return { doc, store };
}

describe("Retouche dans un .elium chiffré, scellé, corrompu", () => {
  it("chiffré : aucun octet de pixel en clair, sceau valide, calques/masques/réglages retrouvés à l'identique", async () => {
    const s = build();
    const { doc, store } = await snapshot(s);
    const file = await visualToEliumFile(doc, "Retouche test", store);
    const encrypted = {
      ...file,
      manifest: {
        ...file.manifest,
        profile: "encrypted" as const,
        protection: { ...file.manifest.protection, encrypted: true, locked: false, metadataEncrypted: true },
      },
    };
    const id = await generateIdentity();
    const bytes = await writeEliumPackage(encrypted, { password: PWD, sealPrivateKeyHex: id.privateKeyHex });

    // Aucune ressource PNG en clair : ni signature PNG ni nom de calque lisible dans aucune entrée du zip.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    for (const [name, b] of Object.entries(unzipSync(bytes))) {
      expect(Buffer.from(b).includes(png), `signature PNG en clair dans ${name}`).toBe(false);
      expect(Buffer.from(b).toString("latin1"), name).not.toContain("Rouge");
    }

    const r = await readEliumPackage(bytes, { password: PWD });
    expect(r.seal.verdict).toBe("valid");
    expect(isVisualFile(r.file)).toBe(true);
    const opened = visualFromEliumFile(r.file, r.integrity.resourcesTampered);
    expect(opened.missing).toEqual([]);
    expect(opened.doc.mode).toBe("retouch");
    const { session, missing } = await loadSession(opened.doc, async (h) => opened.assets.get(h));
    expect(missing).toEqual([]);
    expect(Array.from(session.composeAll().data)).toEqual(Array.from(s.composeAll().data));
    expect(session.doc.layers.map((l) => [l.name, l.kind])).toEqual(s.doc.layers.map((l) => [l.name, l.kind]));
    expect(await sniffEliumKind(bytes)).toBeTypeOf("string");
  });

  it("corrompu : un calque altéré est signalé et jamais chargé ; les autres calques restent ouverts", async () => {
    const s = build();
    const { doc, store } = await snapshot(s);
    const file = await visualToEliumFile(doc, "x", store);
    const entries = unzipSync(await writeEliumPackage(file));
    const victim = rasterOf(doc)!.layers.find((l) => l.name === "Rouge")!.assetId!;
    const resName = Object.keys(entries).find((n) => n === `resources/${victim}`)!;
    expect(resName).toBeDefined();
    entries[resName] = entries[resName]!.map((v, i) => (i === 40 ? v ^ 0xff : v));
    const r = await readEliumPackage(zipSync(entries));
    expect(r.integrity.resourcesTampered).toContain(victim);
    const opened = visualFromEliumFile(r.file, r.integrity.resourcesTampered);
    expect(opened.missing).toEqual([victim]);
    const { session, missing } = await loadSession(opened.doc, async (h) => opened.assets.get(h));
    expect(missing).toEqual(["Rouge"]); // loadSession signale les calques par leur nom
    expect(session.doc.layers.length).toBe(s.doc.layers.length); // le document s'ouvre quand même
  });

  it("caviardage : le noir est dans les pixels, l'original n'est plus dans aucun asset enregistré", async () => {
    const s = build();
    const before = await snapshot(s);
    const oldRed = rasterOf(before.doc)!.layers.find((l) => l.name === "Rouge")!.assetId!;
    redact(s, { x: 8, y: 8, w: 24, h: 24 }, true);
    const after = await snapshot(s);
    const px = s.composeAll();
    const i = (16 * 64 + 16) * 4;
    expect([px.data[i], px.data[i + 1], px.data[i + 2], px.data[i + 3]]).toEqual([0, 0, 0, 255]);
    const ids = rasterAssetIds(rasterOf(after.doc)!);
    expect([...ids]).not.toContain(oldRed);
  });
});

describe("cache d'affichage", () => {
  // Environnement Node : pas d'ImageData.
  (globalThis as { ImageData?: unknown }).ImageData ??= class {
    constructor(
      public data: Uint8ClampedArray,
      public width: number,
      public height: number,
    ) {}
  };
  const fakeCanvas = (w: number, h: number) => ({
    canvas: { width: w, height: h } as unknown as HTMLCanvasElement,
    ctx: {
      putImageData() {},
      clearRect() {},
      drawImage() {},
      createImageData: (a: number, b: number) => ({ data: new Uint8ClampedArray(a * b * 4), width: a, height: b }),
    } as unknown as CanvasRenderingContext2D,
  });

  it("une tuile est calculée une fois, recalculée seulement après modification, et le budget est respecté", () => {
    const s = RasterSession.create({ width: 1100, height: 600, background: WHITE });
    let made = 0;
    const cache = new DisplayCache(s, (w, h) => (made++, fakeCanvas(w, h)), 2 * 512 * 512 * 4);
    const a = cache.tile(0, 0);
    expect(a).not.toBeNull();
    const first = made;
    cache.tile(0, 0);
    expect(made).toBe(first); // servie depuis le cache
    for (let tx = 0; tx < 3; tx++) for (let ty = 0; ty < 2; ty++) cache.tile(tx, ty);
    cache.trim();
    expect(cache.bytes).toBeLessThanOrEqual(2 * 512 * 512 * 4); // éviction LRU sous le budget
    cache.dispose();
  });
});
