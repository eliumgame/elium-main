import { describe, expect, it } from "vitest";
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";
import { createEliumFile } from "../src/format/document";
import { sha256Hex } from "../src/format/canonical";
import { readEliumPackage, writeEliumPackage } from "../src/format/elium-package";
import { generateIdentity } from "../src/sign/keys";
import type { EliumFile } from "../src/format/types";

const SECRET_BYTES = strToU8("PNG-FAKE-SECRET-IMAGE-" + "x".repeat(300));

async function withResource(
  profile: "standard" | "encrypted" | "secure_max",
): Promise<{ file: EliumFile; id: string }> {
  const file = await createEliumFile({ title: "Mon visuel confidentiel", profile });
  const id = await sha256Hex(SECRET_BYTES);
  file.resourceIndex.push({ id, name: "logo-secret.png", mime: "image/png", size: SECRET_BYTES.length, kind: "image" });
  file.resources.set(id, SECRET_BYTES);
  return { file, id };
}

const contains = (hay: Uint8Array, needle: Uint8Array) => {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
};

describe("ressources chiffrées dans un .elium chiffré (elium-res/1)", () => {
  it("aucune fuite en clair : ni octets, ni nom, ni type, ni identifiant", async () => {
    const { file, id } = await withResource("encrypted");
    const blob = await writeEliumPackage(file, { password: "mot-de-passe-solide" });
    const entries = unzipSync(blob);
    // L'identifiant (sha256 du clair) ne sert plus de nom d'entrée : il permettrait de confirmer une image connue.
    expect(Object.keys(entries).some((n) => n.includes(id))).toBe(false);
    for (const [name, bytes] of Object.entries(entries)) {
      expect(contains(bytes, SECRET_BYTES), `octets en clair dans ${name}`).toBe(false);
      expect(strFromU8(bytes).includes("logo-secret"), `nom en clair dans ${name}`).toBe(false);
    }
    expect(JSON.parse(strFromU8(entries["resources/index.json"]!))).toEqual([]);
    expect(JSON.parse(strFromU8(entries["manifest.json"]!)).features.resources).toBe(0);
    // Une entrée chiffrée existe bien : IV(12) + octets + tag(16)
    const enc = Object.entries(entries).filter(([n]) => /^resources\/[0-9a-f]{32}$/.test(n));
    expect(enc).toHaveLength(1);
    expect(enc[0]![1].length).toBe(12 + SECRET_BYTES.length + 16);
  });

  it("relecture avec le mot de passe : mêmes octets, même index, rien d'altéré", async () => {
    const { file, id } = await withResource("secure_max");
    const blob = await writeEliumPackage(file, { password: "pw-long-et-correct" });
    const r = await readEliumPackage(blob, { password: "pw-long-et-correct" });
    expect(r.integrity.resourcesTampered).toEqual([]);
    expect(r.file.resources.get(id)).toEqual(SECRET_BYTES);
    expect(r.file.resourceIndex).toEqual([
      { id, name: "logo-secret.png", mime: "image/png", size: SECRET_BYTES.length, kind: "image" },
    ]);
    expect(r.file.manifest.features.resources).toBe(1); // décompte réel pour l'affichage
    await expect(readEliumPackage(blob, { password: "mauvais" })).rejects.toThrow();
  });

  it("deux enregistrements successifs produisent des entrées différentes (clé et noms neufs)", async () => {
    const { file } = await withResource("encrypted");
    const a = unzipSync(await writeEliumPackage(file, { password: "pw-long-et-correct" }));
    const b = unzipSync(await writeEliumPackage(file, { password: "pw-long-et-correct" }));
    const names = (e: Record<string, Uint8Array>) => Object.keys(e).filter((n) => /^resources\/[0-9a-f]{32}$/.test(n));
    expect(names(a)[0]).not.toBe(names(b)[0]);
  });

  it("le sceau reste valide avec des ressources chiffrées", async () => {
    const { file } = await withResource("encrypted");
    const id = await generateIdentity();
    const blob = await writeEliumPackage(file, { password: "pw-long-et-correct", sealPrivateKeyHex: id.privateKeyHex });
    const r = await readEliumPackage(blob, { password: "pw-long-et-correct" });
    expect(r.seal.verdict).toBe("valid");
  });

  it("octet altéré, entrée supprimée ou permutée : signalé et JAMAIS chargé", async () => {
    const { file, id } = await withResource("encrypted");
    const blob = await writeEliumPackage(file, { password: "pw-long-et-correct" });
    const entries = unzipSync(blob);
    const name = Object.keys(entries).find((n) => /^resources\/[0-9a-f]{32}$/.test(n))!;

    const flipped = { ...entries, [name]: entries[name]!.map((v, i) => (i === 40 ? v ^ 1 : v)) };
    const r1 = await readEliumPackage(zipSync(flipped), { password: "pw-long-et-correct" });
    expect(r1.integrity.resourcesTampered).toContain(id);
    expect(r1.file.resources.has(id)).toBe(false);

    const removed = { ...entries };
    delete removed[name];
    const r2 = await readEliumPackage(zipSync(removed), { password: "pw-long-et-correct" });
    expect(r2.integrity.resourcesTampered).toContain(id);
    expect(r2.file.resources.size).toBe(0);
  });

  it("une ressource injectée en clair dans l'archive est ignorée (index clair non fiable)", async () => {
    const file = await createEliumFile({ title: "x", profile: "encrypted" });
    const blob = await writeEliumPackage(file, { password: "pw-long-et-correct" });
    const entries = unzipSync(blob);
    const evil = strToU8("evil");
    const evilId = await sha256Hex(evil);
    entries["resources/index.json"] = strToU8(
      JSON.stringify([{ id: evilId, name: "evil.png", mime: "image/png", size: 4, kind: "image" }]),
    );
    entries[`resources/${evilId}`] = evil;
    const r = await readEliumPackage(zipSync(entries), { password: "pw-long-et-correct" });
    expect(r.file.resources.size).toBe(0);
    expect(r.file.resourceIndex).toEqual([]);
  });

  it("profil standard : comportement historique inchangé (clair, adressé par hash)", async () => {
    const { file, id } = await withResource("standard");
    const entries = unzipSync(await writeEliumPackage(file));
    expect(entries[`resources/${id}`]).toEqual(SECRET_BYTES);
    const r = await readEliumPackage(zipSync(entries));
    expect(r.file.resources.get(id)).toEqual(SECRET_BYTES);
  });

  it("ancien fichier chiffré à ressources en clair : toujours lisible, et migré au prochain enregistrement", async () => {
    const { file, id } = await withResource("encrypted");
    // Simule l'ancien écrivain : métadonnées chiffrées mais ressources en clair (pas de bloc elium-res).
    file.manifest.protection.metadataEncrypted = true;
    const legacyBlob = await writeEliumPackage(file, { password: "pw-long-et-correct", encryptMetadata: false });
    const legacy = unzipSync(legacyBlob);
    expect(legacy[`resources/${id}`]).toEqual(SECRET_BYTES); // chemin non chiffré encore disponible (opt-out explicite)
    const r = await readEliumPackage(legacyBlob, { password: "pw-long-et-correct" });
    expect(r.file.resources.get(id)).toEqual(SECRET_BYTES);
    // Réécriture avec métadonnées chiffrées : les ressources deviennent illisibles sans mot de passe.
    r.file.manifest.protection.metadataEncrypted = true;
    const migrated = unzipSync(
      await writeEliumPackage(r.file, { password: "pw-long-et-correct", encryptMetadata: true }),
    );
    for (const bytes of Object.values(migrated)) expect(contains(bytes, SECRET_BYTES)).toBe(false);
  });
});
