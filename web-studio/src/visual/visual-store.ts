/**
 * Persistance locale des visuels (IndexedDB `elium-visuals`), chiffrée au repos par le coffre local —
 * même schéma que `slides/deck-store.ts`.
 *
 *  - `visuals`  : un document JSON (`VisualDoc`) par visuel ;
 *  - `assets`   : octets des images, dédupliqués par visuel (clé `<visualId>:<sha256>`) ;
 *  - `recovery` : copie de reprise après incident (écrite très souvent, jamais dans `drafts-store`
 *                 qui ne garde que `doc` et `page` et ferait perdre calques et images) ;
 *  - `thumbs`   : vignette 256 px WebP pour la bibliothèque et le Drive (sans décoder l'image complète).
 *
 * RÈGLE (cf. deck-store) : un enregistrement chiffré qu'on ne peut pas déchiffrer LÈVE une erreur
 * explicite. Jamais de « vide » silencieux : l'autosauvegarde écraserait le contenu chiffré par un
 * visuel vierge, perte définitive.
 */
import {
  decryptAtRest,
  encryptAtRest,
  hasVaultSecret,
  openSealedBytes,
  sealBytesAtRest,
  type SealedBytes,
  type VaultSecret,
} from "../crypto/local-vault";
import { VISUALS_SPEC } from "../format/db-specs";
import { idbKv } from "../workspace/kv";
import { createJsonStore, type JsonRecord } from "../workspace/record-store";
import type { AssetRef } from "./model/assets";
import { usedAssetIds, validateVisualDoc, type VisualDoc } from "./model/doc";

export const LOCKED = "Ce visuel est chiffré — mot de passe requis.";

/** Un visuel par élément de l'espace de travail ; `visual` = champ clair hors coffre. */
export const visualStore = createJsonStore<VisualDoc>(idbKv<JsonRecord>(VISUALS_SPEC, "visuals"), {
  field: "doc",
  lockedMessage: LOCKED,
});

// --- Assets -------------------------------------------------------------------------------------

interface AssetRecord {
  id: string; // `${visualId}:${sha256}`
  visualId: string;
  hash: string;
  vaultProtected: boolean;
  size: number;
  bytes?: Uint8Array; // clair — hors coffre
  sealed?: SealedBytes; // chiffré — avec le coffre
}

const assetKv = idbKv<AssetRecord>(VISUALS_SPEC, "assets");
export const assetKey = (visualId: string, hash: string) => `${visualId}:${hash}`;

export async function putAsset(visualId: string, hash: string, bytes: Uint8Array, secret?: VaultSecret): Promise<void> {
  const base = { id: assetKey(visualId, hash), visualId, hash, size: bytes.length };
  await assetKv.put(
    hasVaultSecret(secret)
      ? { ...base, vaultProtected: true, sealed: await sealBytesAtRest(bytes, secret) }
      : { ...base, vaultProtected: false, bytes },
  );
}

/** Octets d'un asset ; `undefined` s'il n'existe pas ; lève s'il est chiffré et que le coffre est fermé. */
export async function getAsset(visualId: string, hash: string, secret?: VaultSecret): Promise<Uint8Array | undefined> {
  const rec = await assetKv.get(assetKey(visualId, hash));
  if (!rec) return undefined;
  if (!rec.vaultProtected) return rec.bytes;
  if (!hasVaultSecret(secret) || !rec.sealed) throw new Error(LOCKED);
  return openSealedBytes(rec.sealed, secret);
}

export async function hasAsset(visualId: string, hash: string): Promise<boolean> {
  return (await assetKv.get(assetKey(visualId, hash))) !== undefined;
}

/** Hachés des assets stockés pour un visuel. */
export async function assetHashes(visualId: string): Promise<string[]> {
  const prefix = `${visualId}:`;
  return (await assetKv.keys()).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
}

/** Ramasse-miettes : retire les octets des assets que le document ne référence plus. */
export async function gcAssets(visualId: string, doc: VisualDoc): Promise<number> {
  const keep = usedAssetIds(doc);
  const rasterKeep = rasterAssetIds(doc);
  const drop = (await assetHashes(visualId)).filter((h) => !keep.has(h) && !rasterKeep.has(h));
  if (drop.length) await assetKv.deleteMany(drop.map((h) => assetKey(visualId, h)));
  return drop.length;
}

/** Assets référencés par un document raster (calques, masques) — gérés par le module Retouche. */
function rasterAssetIds(doc: VisualDoc): Set<string> {
  const ids = new Set<string>();
  const raster = doc.raster as { layers?: Array<{ assetId?: string; maskAssetId?: string }> } | undefined;
  for (const l of raster?.layers ?? []) {
    if (l.assetId) ids.add(l.assetId);
    if (l.maskAssetId) ids.add(l.maskAssetId);
  }
  return ids;
}

async function removeAllAssets(visualIds: string[]): Promise<void> {
  const out: string[] = [];
  for (const id of visualIds) for (const h of await assetHashes(id)) out.push(assetKey(id, h));
  if (out.length) await assetKv.deleteMany(out);
}

async function copyAssets(from: string, to: string): Promise<void> {
  for (const h of await assetHashes(from)) {
    const rec = await assetKv.get(assetKey(from, h));
    if (rec) await assetKv.put({ ...rec, id: assetKey(to, h), visualId: to });
  }
}

// --- Reprise après incident ---------------------------------------------------------------------

interface RecoveryRecord {
  id: string;
  at: string;
  vaultProtected: boolean;
  doc?: VisualDoc;
  enc?: string;
}

const recoveryKv = idbKv<RecoveryRecord>(VISUALS_SPEC, "recovery");

/** Écrit la copie de reprise (appelée toutes les ~800 ms pendant l'édition). */
export async function writeRecovery(id: string, doc: VisualDoc, secret?: VaultSecret, at = new Date().toISOString()) {
  await recoveryKv.put(
    hasVaultSecret(secret)
      ? { id, at, vaultProtected: true, enc: await encryptAtRest(doc, secret) }
      : { id, at, vaultProtected: false, doc },
  );
}

/** Copie de reprise plus récente que `savedAt`, ou `undefined`. Lève si chiffrée et coffre fermé. */
export async function readRecovery(
  id: string,
  savedAt: string | undefined,
  secret?: VaultSecret,
): Promise<{ doc: VisualDoc; at: string } | undefined> {
  const rec = await recoveryKv.get(id);
  if (!rec) return undefined;
  if (savedAt && Date.parse(rec.at) <= Date.parse(savedAt)) return undefined;
  let doc: VisualDoc | undefined;
  if (!rec.vaultProtected) doc = rec.doc;
  else {
    if (!hasVaultSecret(secret) || !rec.enc) throw new Error(LOCKED);
    doc = await decryptAtRest<VisualDoc>(rec.enc, secret);
  }
  if (!doc) return undefined;
  try {
    return { doc: validateVisualDoc(doc), at: rec.at };
  } catch {
    return undefined; // copie illisible : on l'ignore, le document enregistré reste la référence
  }
}

export const clearRecovery = (id: string) => recoveryKv.delete(id);

// --- Vignettes ----------------------------------------------------------------------------------

interface ThumbRecord {
  id: string;
  vaultProtected: boolean;
  mime: string;
  bytes?: Uint8Array;
  sealed?: SealedBytes;
}
const thumbKv = idbKv<ThumbRecord>(VISUALS_SPEC, "thumbs");

export async function putThumb(id: string, bytes: Uint8Array, mime: string, secret?: VaultSecret): Promise<void> {
  await thumbKv.put(
    hasVaultSecret(secret)
      ? { id, mime, vaultProtected: true, sealed: await sealBytesAtRest(bytes, secret) }
      : { id, mime, vaultProtected: false, bytes },
  );
}

export async function getThumb(
  id: string,
  secret?: VaultSecret,
): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
  const rec = await thumbKv.get(id);
  if (!rec) return undefined;
  if (!rec.vaultProtected) return rec.bytes ? { bytes: rec.bytes, mime: rec.mime } : undefined;
  if (!hasVaultSecret(secret) || !rec.sealed) return undefined; // une vignette absente n'est pas une erreur
  return { bytes: await openSealedBytes(rec.sealed, secret), mime: rec.mime };
}

// --- API de haut niveau ------------------------------------------------------------------------

/** Charge un visuel validé. `undefined` s'il n'existe pas ; lève s'il est chiffré et indéchiffrable. */
export async function loadVisual(id: string, secret?: VaultSecret): Promise<VisualDoc | undefined> {
  const raw = await visualStore.load(id, secret);
  return raw === undefined ? undefined : validateVisualDoc(raw);
}

/** Enregistre le visuel (validé), purge ses assets orphelins et la copie de reprise. Renvoie la taille. */
export async function saveVisual(
  id: string,
  doc: VisualDoc,
  secret?: VaultSecret,
  now = new Date().toISOString(),
): Promise<number> {
  const size = await visualStore.save(id, doc, secret, now);
  await gcAssets(id, doc);
  await clearRecovery(id);
  return size;
}

/** Suppression définitive : document, octets, reprise et vignette. */
export async function removeVisuals(ids: string[]): Promise<void> {
  await removeAllAssets(ids);
  await visualStore.removeMany(ids);
  await recoveryKv.deleteMany(ids);
  await thumbKv.deleteMany(ids);
}

/** Copie brute (document + assets + vignette) sous une nouvelle clé. */
export async function copyVisual(from: string, to: string): Promise<void> {
  await visualStore.copy(from, to);
  await copyAssets(from, to);
  const th = await thumbKv.get(from);
  if (th) await thumbKv.put({ ...th, id: to });
}

/** Rechiffrement du coffre : documents, assets et vignettes. */
export async function reencryptVisuals(from: VaultSecret | undefined, to: VaultSecret | undefined): Promise<void> {
  await visualStore.reencrypt(from, to);
  const assets = await assetKv.getAll();
  const next: AssetRecord[] = [];
  for (const r of assets) {
    const bytes = r.vaultProtected
      ? hasVaultSecret(from) && r.sealed
        ? await openSealedBytes(r.sealed, from)
        : (() => {
            throw new Error(LOCKED);
          })()
      : r.bytes!;
    next.push(
      hasVaultSecret(to)
        ? {
            id: r.id,
            visualId: r.visualId,
            hash: r.hash,
            size: r.size,
            vaultProtected: true,
            sealed: await sealBytesAtRest(bytes, to),
          }
        : { id: r.id, visualId: r.visualId, hash: r.hash, size: r.size, vaultProtected: false, bytes },
    );
  }
  if (next.length) await assetKv.putMany(next);
  // Vignettes et copies de reprise : régénérables → on les purge plutôt que de les rechiffrer.
  await thumbKv.clear();
  await recoveryKv.clear();
}

export type { AssetRef };
