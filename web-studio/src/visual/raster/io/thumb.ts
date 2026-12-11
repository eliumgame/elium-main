/**
 * Vignette (WebP, 256 px) d'une retouche, générée à l'enregistrement : le catalogue et le Drive affichent l'aperçu sans
 * décoder l'image complète. Tuile par tuile (le fil principal reprend la main entre deux), jamais une image entière en plus.
 */
import type { RasterSession } from "../engine/session";
import { TILE } from "../model/tiles";

const yieldUi = () => new Promise<void>((r) => setTimeout(r, 0));

export async function makeRasterThumb(
  session: RasterSession,
  max = 256,
): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
  const { width, height } = session.doc;
  const k = Math.min(1, max / Math.max(width, height));
  const tw = Math.max(1, Math.round(width * k));
  const th = Math.max(1, Math.round(height * k));
  const out = document.createElement("canvas");
  out.width = tw;
  out.height = th;
  const octx = out.getContext("2d")!;
  octx.imageSmoothingQuality = "high";
  const tile = document.createElement("canvas");
  tile.width = tile.height = TILE;
  const tctx = tile.getContext("2d")!;
  for (let y = 0; y < height; y += TILE)
    for (let x = 0; x < width; x += TILE) {
      const w = Math.min(TILE, width - x);
      const h = Math.min(TILE, height - y);
      const px = session.compose({ x, y, w, h });
      tctx.clearRect(0, 0, TILE, TILE);
      tctx.putImageData(new ImageData(px.data as unknown as Uint8ClampedArray<ArrayBuffer>, w, h), 0, 0);
      octx.drawImage(
        tile,
        0,
        0,
        w,
        h,
        (x * tw) / width,
        (y * th) / height,
        Math.ceil((w * tw) / width) + 0.5,
        Math.ceil((h * th) / height) + 0.5,
      );
      await yieldUi();
    }
  const blob = await new Promise<Blob | null>((res) => out.toBlob(res, "image/webp", 0.8));
  if (!blob) return undefined;
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type || "image/webp" };
}
