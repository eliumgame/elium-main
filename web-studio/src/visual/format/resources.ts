/**
 * Ressources d'un visuel : collecte pour l'export `.elium`, restauration depuis un `.elium`, et chargement
 * paresseux des images pour l'affichage (URL d'objet en cache LRU, libérées à la fermeture).
 */
import type { VaultSecret } from "../../crypto/local-vault";
import type { EliumFile } from "../../format/types";
import type { VisualDoc } from "../model/doc";
import { usedAssetIds } from "../model/doc";
import { assetHashes, getAsset, putAsset } from "../visual-store";
import { visualFromEliumFile, visualToEliumFile } from "./eliumVisual";

/** Octets de tous les assets utilisés ; `missing` liste ceux que le magasin n'a plus (le visuel s'exporte quand même). */
export async function collectAssets(
  visualId: string,
  doc: VisualDoc,
  secret?: VaultSecret,
): Promise<{ bytes: Map<string, Uint8Array>; missing: string[] }> {
  const bytes = new Map<string, Uint8Array>();
  const missing: string[] = [];
  const used = new Set([...usedAssetIds(doc), ...doc.assets.map((a) => a.id)]);
  for (const id of used) {
    const b = await getAsset(visualId, id, secret);
    if (b) bytes.set(id, b);
    else missing.push(id);
  }
  return { bytes, missing };
}

/** Sérialise un visuel stocké en `.elium` (profil standard : le Drive/la sauvegarde chiffrent ensuite le tout). */
export async function exportVisualFile(
  visualId: string,
  doc: VisualDoc,
  title: string,
  secret?: VaultSecret,
): Promise<{ file: EliumFile; missing: string[] }> {
  const { bytes, missing } = await collectAssets(visualId, doc, secret);
  return { file: await visualToEliumFile(doc, title, bytes), missing };
}

/** Écrit les assets d'un `.elium` ouvert dans le magasin d'un visuel (idempotent : mêmes octets, mêmes clés). */
export async function restoreAssets(
  visualId: string,
  file: EliumFile,
  tampered: string[],
  secret?: VaultSecret,
): Promise<{ doc: VisualDoc; missing: string[] }> {
  const { doc, assets, missing } = visualFromEliumFile(file, tampered);
  const have = new Set(await assetHashes(visualId));
  for (const [id, bytes] of assets) if (!have.has(id)) await putAsset(visualId, id, bytes, secret);
  return { doc, missing };
}

// --- Chargement paresseux pour l'affichage -----------------------------------------------------

export interface AssetLoader {
  /** URL d'objet de l'image (chargée au premier appel, mise en cache). `undefined` si l'asset manque. */
  url(hash: string, mime: string): Promise<string | undefined>;
  /** Libère toutes les URL (fermeture du visuel). */
  dispose(): void;
}

/**
 * Cache LRU d'URL d'objet. Un visuel de 50 images ne décode que celles qu'on affiche ; au-delà de
 * `max` entrées, les plus anciennes sont révoquées (l'image sera relue du magasin si elle revient).
 */
export function createAssetLoader(
  visualId: string,
  getSecret: () => VaultSecret | undefined,
  max = 48,
  read: (id: string, hash: string, secret?: VaultSecret) => Promise<Uint8Array | undefined> = getAsset,
  makeUrl: (bytes: Uint8Array, mime: string) => string = (b, m) =>
    URL.createObjectURL(new Blob([b as unknown as BlobPart], { type: m })),
  revoke: (url: string) => void = (u) => URL.revokeObjectURL(u),
): AssetLoader {
  const cache = new Map<string, string>(); // ordre d'insertion = ancienneté d'usage
  const inflight = new Map<string, Promise<string | undefined>>();
  return {
    async url(hash, mime) {
      const hit = cache.get(hash);
      if (hit) {
        cache.delete(hash);
        cache.set(hash, hit); // rafraîchit
        return hit;
      }
      let p = inflight.get(hash);
      if (!p) {
        p = (async () => {
          const bytes = await read(visualId, hash, getSecret());
          if (!bytes) return undefined;
          const url = makeUrl(bytes, mime);
          cache.set(hash, url);
          while (cache.size > max) {
            const oldest = cache.keys().next().value as string;
            revoke(cache.get(oldest)!);
            cache.delete(oldest);
          }
          return url;
        })().finally(() => inflight.delete(hash));
        inflight.set(hash, p);
      }
      return p;
    },
    dispose() {
      for (const u of cache.values()) revoke(u);
      cache.clear();
    },
  };
}
