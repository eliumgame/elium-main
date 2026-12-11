/**
 * Environnement d'export branché sur le magasin d'un visuel : décode les assets à la demande (une seule fois par
 * export) à partir des octets chiffrés au repos, jamais depuis le réseau.
 */
import type { VisualDoc } from "../model/doc";
import type { ExportEnv } from "./export";

export function makeExportEnv(doc: VisualDoc, readAsset: (hash: string) => Promise<Uint8Array | undefined>): ExportEnv {
  const mimeOf = new Map(doc.assets.map((a) => [a.id, a.mime]));
  const images = new Map<string, Promise<ImageBitmap | HTMLImageElement | undefined>>();
  return {
    getAssetBytes: readAsset,
    getAssetImage(hash) {
      let p = images.get(hash);
      if (!p) {
        p = (async () => {
          const bytes = await readAsset(hash);
          if (!bytes) return undefined;
          const blob = new Blob([bytes as unknown as BlobPart], { type: mimeOf.get(hash) ?? "image/png" });
          try {
            return await createImageBitmap(blob);
          } catch {
            // SVG et formats que createImageBitmap refuse : repli sur <img> (URL d'objet locale).
            const url = URL.createObjectURL(blob);
            try {
              const img = new Image();
              img.decoding = "async";
              img.src = url;
              await img.decode();
              return img;
            } catch {
              return undefined;
            } finally {
              setTimeout(() => URL.revokeObjectURL(url), 10_000);
            }
          }
        })();
        images.set(hash, p);
      }
      return p;
    },
  };
}
