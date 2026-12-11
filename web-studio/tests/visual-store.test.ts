// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unzipSync, zipSync, strToU8 } from "fflate";
import {
  clearRecovery,
  copyVisual,
  gcAssets,
  getAsset,
  getThumb,
  hasAsset,
  loadVisual,
  putAsset,
  putThumb,
  readRecovery,
  reencryptVisuals,
  removeVisuals,
  saveVisual,
  visualStore,
  writeRecovery,
} from "../src/visual/visual-store";
import { addAsset, addNodes } from "../src/visual/model/ops";
import { createVisualDoc, newImage, newText, type VisualDoc } from "../src/visual/model/doc";
import { hashBytes, type AssetRef } from "../src/visual/model/assets";
import { collectAssets, createAssetLoader, exportVisualFile, restoreAssets } from "../src/visual/format/resources";
import { isVisualFile, visualFromEliumFile, visualToEliumFile } from "../src/visual/format/eliumVisual";
import { readEliumPackage, writeEliumPackage } from "../src/format/elium-package";
import { createContentApis, createContentIO, sniffEliumKind } from "../src/workspace/content";
import { eliumBytesText, extractItemText } from "../src/workspace/search/extract";
import { itemFileName, orphanItems } from "../src/workspace/drive-sync";
import type { WorkItem } from "../src/workspace/types";
import type { VaultSecret } from "../src/crypto/local-vault";
import { generateIdentity } from "../src/sign/keys";

const SECRET: VaultSecret = { password: "coffre-local-solide-1" };
/** jsdom et Node n'ont pas le même Uint8Array : on compare les valeurs, pas les prototypes. */
const bytesOf = (b: Uint8Array | undefined) => (b ? Array.from(b) : undefined);
const PIXELS = strToU8("IMG-PIXELS-" + "p".repeat(500));

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

async function makeVisual(id: string, secret?: VaultSecret): Promise<{ doc: VisualDoc; asset: AssetRef }> {
  const hash = await hashBytes(PIXELS);
  const asset: AssetRef = {
    id: hash,
    name: "logo-confidentiel.png",
    mime: "image/png",
    size: PIXELS.length,
    width: 40,
    height: 40,
    kind: "image",
  };
  let doc = createVisualDoc({ presetId: "a4-landscape" });
  doc = addAsset(doc, asset);
  const pid = doc.pages[0]!.id;
  doc = addNodes(doc, pid, [
    newImage(asset, 10, 10, 100, 100),
    newText(0, 0, 300, 60, "<p>Attestation de réussite — Mme Dupont</p>"),
  ]);
  await putAsset(id, hash, PIXELS, secret);
  await saveVisual(id, doc, secret);
  return { doc, asset };
}

async function rawRecord(db: string, store: string, key: string): Promise<Record<string, unknown> | undefined> {
  const conn = await new Promise<IDBDatabase>((res, rej) => {
    const r = indexedDB.open(db);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  try {
    return await new Promise((res, rej) => {
      const tx = conn.transaction(store);
      const req = tx.objectStore(store).get(key);
      tx.oncomplete = () => res(req.result);
      tx.onerror = () => rej(tx.error);
    });
  } finally {
    conn.close();
  }
}

describe("store des visuels : aller-retour et chiffrement au repos", () => {
  it("sans coffre : relecture identique, images dédupliquées", async () => {
    const { doc, asset } = await makeVisual("v1");
    expect(await loadVisual("v1")).toEqual(doc);
    expect(bytesOf(await getAsset("v1", asset.id))).toEqual(bytesOf(PIXELS));
    await putAsset("v1", asset.id, PIXELS); // même hash = même clé : pas de doublon
    expect(await hasAsset("v1", asset.id)).toBe(true);
  });

  it("avec le coffre : ni texte, ni titre de calque, ni octets en clair dans IndexedDB", async () => {
    const { asset } = await makeVisual("v2", SECRET);
    const rec = await rawRecord("elium-visuals", "visuals", "v2");
    expect(rec!.vaultProtected).toBe(true);
    expect(JSON.stringify(rec)).not.toMatch(/Dupont|Attestation/);
    const a = await rawRecord("elium-visuals", "assets", `v2:${asset.id}`);
    expect(a!.vaultProtected).toBe(true);
    expect(a!.bytes).toBeUndefined();
    const flat = JSON.stringify(Array.from((a!.sealed as { ct: Uint8Array }).ct));
    expect(flat).not.toContain(JSON.stringify(Array.from(PIXELS.slice(0, 12))).slice(1, -1));
    expect(bytesOf(await getAsset("v2", asset.id, SECRET))).toEqual(bytesOf(PIXELS));
    expect((await loadVisual("v2", SECRET))!.pages[0]!.layers).toHaveLength(2);
  });

  it("coffre fermé ou mot de passe faux : erreur explicite, JAMAIS « vide » (sinon écrasement)", async () => {
    const { asset } = await makeVisual("v3", SECRET);
    await expect(loadVisual("v3")).rejects.toThrow(/chiffré/);
    await expect(loadVisual("v3", { password: "mauvais" })).rejects.toThrow();
    await expect(getAsset("v3", asset.id)).rejects.toThrow(/chiffré/);
    await expect(readRecovery("v3", undefined)).resolves.toBeUndefined(); // rien écrit
    await writeRecovery("v3", createVisualDoc(), SECRET);
    await expect(readRecovery("v3", undefined)).rejects.toThrow(/chiffré/);
    expect(await loadVisual("inexistant")).toBeUndefined(); // seul « n'existe pas » rend undefined
  });

  it("ramasse-miettes : un asset qui n'est plus utilisé est purgé, un asset utilisé reste", async () => {
    const { doc, asset } = await makeVisual("v4");
    const other = await hashBytes(strToU8("autre"));
    await putAsset("v4", other, strToU8("autre"));
    expect(await gcAssets("v4", doc)).toBe(1);
    expect(await hasAsset("v4", other)).toBe(false);
    expect(await hasAsset("v4", asset.id)).toBe(true);
  });

  it("copie, suppression (corbeille → vidage) : document, images, reprise et vignette suivent", async () => {
    const { asset } = await makeVisual("v5", SECRET);
    await putThumb("v5", strToU8("WEBP"), "image/webp", SECRET);
    await copyVisual("v5", "v5-copie");
    expect(bytesOf(await getAsset("v5-copie", asset.id, SECRET))).toEqual(bytesOf(PIXELS));
    expect((await getThumb("v5-copie", SECRET))!.mime).toBe("image/webp");
    await writeRecovery("v5", createVisualDoc(), SECRET);
    await removeVisuals(["v5"]);
    expect(await visualStore.load("v5", SECRET)).toBeUndefined();
    expect(await hasAsset("v5", asset.id)).toBe(false);
    expect(await getThumb("v5", SECRET)).toBeUndefined();
    expect(await hasAsset("v5-copie", asset.id)).toBe(true); // la copie est indépendante
  });

  it("changement de mot de passe du coffre : tout reste lisible avec le nouveau secret", async () => {
    const { asset, doc } = await makeVisual("v6", SECRET);
    const next: VaultSecret = { password: "nouveau-coffre-solide-2" };
    await reencryptVisuals(SECRET, next);
    expect(await loadVisual("v6", next)).toEqual(doc);
    expect(bytesOf(await getAsset("v6", asset.id, next))).toEqual(bytesOf(PIXELS));
    await expect(loadVisual("v6", SECRET)).rejects.toThrow();
  });
});

describe("reprise après incident", () => {
  it("propose la copie seulement si elle est plus récente que la dernière sauvegarde, et l'efface à l'enregistrement", async () => {
    const { doc } = await makeVisual("r1");
    const saved = (await visualStore.info("r1"))!.updatedAt!;
    const edited = addNodes(doc, doc.pages[0]!.id, [newText(0, 0, 10, 10, "<p>non enregistré</p>")]);
    await writeRecovery("r1", edited, undefined, new Date(Date.parse(saved) - 5000).toISOString());
    expect(await readRecovery("r1", saved)).toBeUndefined(); // plus ancienne : ignorée
    await writeRecovery("r1", edited, undefined, new Date(Date.parse(saved) + 5000).toISOString());
    const r = await readRecovery("r1", saved);
    expect(r!.doc.pages[0]!.layers).toHaveLength(3);
    await saveVisual("r1", edited); // « Restaurer » puis enregistrer
    expect(await readRecovery("r1", undefined)).toBeUndefined();
    await writeRecovery("r1", edited);
    await clearRecovery("r1"); // « Ignorer »
    expect(await readRecovery("r1", undefined)).toBeUndefined();
  });

  it("une copie de reprise illisible est ignorée, le document enregistré reste la référence", async () => {
    await makeVisual("r2");
    await writeRecovery("r2", { version: 99 } as unknown as VisualDoc);
    expect(await readRecovery("r2", "2000-01-01T00:00:00Z")).toBeUndefined();
    expect(await loadVisual("r2")).toBeDefined();
  });
});

describe("format .elium : eliumVisual + ressources", () => {
  it("un .elium chiffré contenant un visuel : aucune fuite en clair, sceau valide, relecture exacte", async () => {
    const { doc } = await makeVisual("e1");
    const { file } = await exportVisualFile("e1", doc, "Mon attestation");
    const profile = {
      ...file,
      manifest: {
        ...file.manifest,
        profile: "encrypted" as const,
        protection: { ...file.manifest.protection, encrypted: true, locked: false, metadataEncrypted: true },
      },
    };
    const id = await generateIdentity();
    const bytes = await writeEliumPackage(profile, {
      password: "pw-elium-solide-3",
      sealPrivateKeyHex: id.privateKeyHex,
    });
    for (const [name, b] of Object.entries(unzipSync(bytes))) {
      expect(Buffer.from(b).includes(Buffer.from(PIXELS)), `fuite d'octets dans ${name}`).toBe(false);
      expect(Buffer.from(b).toString("latin1")).not.toMatch(/Dupont|logo-confidentiel/);
    }
    const r = await readEliumPackage(bytes, { password: "pw-elium-solide-3" });
    expect(r.seal.verdict).toBe("valid");
    expect(isVisualFile(r.file)).toBe(true);
    const opened = visualFromEliumFile(r.file, r.integrity.resourcesTampered);
    expect(opened.missing).toEqual([]);
    expect(opened.doc).toEqual(doc);
    expect(bytesOf(opened.assets.get(doc.assets[0]!.id))).toEqual(bytesOf(PIXELS));
    expect(await sniffEliumKind(await writeEliumPackage(await visualToEliumFile(doc, "t", opened.assets)))).toBe(
      "visual",
    );
  });

  it("un .elium corrompu : image altérée signalée (jamais chargée), JSON cassé = erreur claire", async () => {
    const { doc } = await makeVisual("e2");
    const { file } = await exportVisualFile("e2", doc, "x");
    const entries = unzipSync(await writeEliumPackage(file));
    const resName = Object.keys(entries).find((n) => /^resources\/[0-9a-f]{64}$/.test(n))!;
    entries[resName] = entries[resName]!.map((v, i) => (i === 3 ? v ^ 0xff : v));
    const r = await readEliumPackage(zipSync(entries));
    expect(r.integrity.resourcesTampered).toContain(doc.assets[0]!.id);
    const opened = visualFromEliumFile(r.file, r.integrity.resourcesTampered);
    expect(opened.missing).toEqual([doc.assets[0]!.id]);
    expect(opened.assets.size).toBe(0);

    const broken = {
      ...file,
      document: {
        ...file.document,
        doc: { type: "doc", content: [{ type: "eliumVisual", attrs: { data: "{pas du json" } }] },
      },
    };
    expect(() => visualFromEliumFile(broken as typeof file)).toThrow(/illisible/);
    const wrong = { ...file, document: { ...file.document, doc: { type: "doc", content: [{ type: "paragraph" }] } } };
    expect(() => visualFromEliumFile(wrong as typeof file)).toThrow(/pas de visuel/);
  });

  it("restauration : les images d'un .elium reviennent dans le magasin d'un AUTRE visuel", async () => {
    const { doc, asset } = await makeVisual("e3");
    const { file } = await exportVisualFile("e3", doc, "x");
    const r = await readEliumPackage(await writeEliumPackage(file));
    const out = await restoreAssets("e3-bis", r.file, [], SECRET);
    expect(out.missing).toEqual([]);
    expect(bytesOf(await getAsset("e3-bis", asset.id, SECRET))).toEqual(bytesOf(PIXELS));
    const { bytes, missing } = await collectAssets("e3-bis", out.doc, SECRET);
    expect(missing).toEqual([]);
    expect(bytesOf(bytes.get(asset.id))).toEqual(bytesOf(PIXELS));
  });
});

describe("espace de travail : sauvegarde, restauration, Drive, corbeille, recherche", () => {
  const item = (id: string, title = "Attestation"): WorkItem => ({
    id,
    kind: "visual",
    contentStore: "visuals",
    title,
    size: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    modifiedAt: "2026-12-01T10:00:00.000Z",
    folderId: null,
    tags: [],
    starred: false,
    vaultProtected: false,
  });

  it("ContentIO : lire un visuel donne un .elium standard avec ses images ; l'écrire ailleurs le recrée", async () => {
    const io = createContentIO(() => undefined).visuals;
    const { doc, asset } = await makeVisual("w1");
    const bytes = (await io.read(item("w1")))!;
    expect(await sniffEliumKind(bytes)).toBe("visual");
    // Restauration sur « une autre session » : nouvelle base IndexedDB.
    vi.stubGlobal("indexedDB", new IDBFactory());
    expect(await io.read(item("w1"))).toBeUndefined();
    await io.write(item("w1"), bytes);
    expect(await loadVisual("w1")).toEqual(doc);
    expect(bytesOf(await getAsset("w1", asset.id))).toEqual(bytesOf(PIXELS));
  });

  it("restauration d'un .elium dont l'image est altérée : le visuel revient, l'image manquante est signalée plus tard (pas de crash)", async () => {
    const io = createContentIO(() => undefined).visuals;
    const { doc } = await makeVisual("w2");
    const bytes = (await io.read(item("w2")))!;
    const entries = unzipSync(bytes);
    const resName = Object.keys(entries).find((n) => /^resources\/[0-9a-f]{64}$/.test(n))!;
    entries[resName] = strToU8("corrompu");
    vi.stubGlobal("indexedDB", new IDBFactory());
    await io.write(item("w2"), zipSync(entries));
    expect(await loadVisual("w2")).toEqual(doc);
    expect(await hasAsset("w2", doc.assets[0]!.id)).toBe(false);
  });

  it("Drive : le fichier s'appelle « Titre [id].visuel.elium » et un orphelin se reconstruit depuis ce nom", () => {
    const name = itemFileName(item("abc-9", "Affiche A3"));
    expect(name).toBe("Affiche A3 [abc-9].visuel.elium");
    const out = orphanItems(
      [{ id: "n1", name, modifiedAt: "2026-12-02T00:00:00Z" }],
      { deleted: [] } as never,
      new Set(),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "abc-9", kind: "visual", contentStore: "visuals", title: "Affiche A3" });
    // une pierre tombale empêche la résurrection d'un visuel supprimé
    expect(
      orphanItems([{ id: "n1", name, modifiedAt: "2026-12-02T00:00:00Z" }], { deleted: ["abc-9"] } as never, new Set()),
    ).toEqual([]);
  });

  it("corbeille → suppression définitive : les octets des images disparaissent aussi", async () => {
    const { asset } = await makeVisual("w3");
    const api = createContentApis().visuals;
    expect(await api.keys()).toContain("w3");
    await api.remove(["w3"]);
    expect(await api.keys()).not.toContain("w3");
    expect(await hasAsset("w3", asset.id)).toBe(false);
  });

  it("recherche : texte des calques texte et textes alternatifs, OCR seulement s'il a été lancé", async () => {
    const { doc } = await makeVisual("w4");
    const text = await extractItemText(item("w4"), undefined);
    expect(text).toContain("Attestation de réussite — Mme Dupont");
    const ocr = { ...doc, raster: { ocrText: "Facture numéro 4242" } };
    await saveVisual("w4", ocr);
    expect(await extractItemText(item("w4"), undefined)).toContain("Facture numéro 4242");
    const { file } = await exportVisualFile("w4", ocr, "x");
    expect(await eliumBytesText(await writeEliumPackage(file))).toContain("Dupont"); // visuel dans un .elium de la bibliothèque
  });

  it("chargeur paresseux : cache LRU borné, URL révoquées, asset absent = undefined", async () => {
    const revoked: string[] = [];
    const reads: string[] = [];
    const loader = createAssetLoader(
      "v",
      () => undefined,
      2,
      async (_v, h) => (h === "missing" ? undefined : (reads.push(h), strToU8(h))),
      (_b, m) => `blob:${m}:${reads.length}`,
      (u) => void revoked.push(u),
    );
    const [a, b] = await Promise.all([loader.url("a", "image/png"), loader.url("a", "image/png")]);
    expect(a).toBe(b);
    expect(reads).toEqual(["a"]); // lecture dédupliquée
    await loader.url("b", "image/png");
    await loader.url("c", "image/png"); // éjecte « a » (la plus ancienne)
    expect(revoked).toHaveLength(1);
    expect(await loader.url("missing", "image/png")).toBeUndefined();
    loader.dispose();
    expect(revoked).toHaveLength(3);
  });
});
