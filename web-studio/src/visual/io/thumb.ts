/**
 * Elium Studio — miniatures et petits utilitaires de canevas (sans réseau, sans dépendance).
 * `thumbSizeFor` est pur (testable sous Node) ; le reste a besoin d'un canevas (OffscreenCanvas ou DOM).
 */

export type ThumbSource = Blob | ImageBitmap | HTMLCanvasElement;

export interface Thumbnail {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
}

/** Taille d'une miniature dont le côté long vaut `max` (jamais agrandie, au moins 1 px de chaque côté). */
export function thumbSizeFor(w: number, h: number, max: number): { width: number; height: number } {
  const W = Number.isFinite(w) && w > 0 ? w : 1;
  const H = Number.isFinite(h) && h > 0 ? h : 1;
  const k = Math.min(1, max / Math.max(W, H));
  return { width: Math.max(1, Math.round(W * k)), height: Math.max(1, Math.round(H * k)) };
}

export type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
export type Any2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/** Crée un canevas : OffscreenCanvas si disponible, sinon un canevas DOM. */
export function createCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  if (typeof document === "undefined") throw new Error("Aucun canevas disponible dans cet environnement.");
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

export function context2d(canvas: AnyCanvas): Any2D {
  const ctx = canvas.getContext("2d") as Any2D | null;
  if (!ctx) throw new Error("Impossible d'obtenir le contexte de dessin du canevas.");
  return ctx;
}

/** Encode un canevas ; le `type` renvoyé est celui réellement produit (le navigateur peut retomber sur PNG). */
export async function canvasToBlob(canvas: AnyCanvas, type: string, quality?: number): Promise<Blob> {
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type, quality });
  return new Promise<Blob>((resolve, reject) =>
    (canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error("L'encodage de l'image a échoué."))),
      type,
      quality,
    ),
  );
}

/** Encode dans `type` ; si le navigateur ne sait pas (WebP…), retombe sur PNG. */
export async function encodeCanvas(
  canvas: AnyCanvas,
  type: string,
  quality?: number,
): Promise<{ bytes: Uint8Array; mime: string }> {
  let blob = await canvasToBlob(canvas, type, quality);
  if (blob.type !== type && type !== "image/png") blob = await canvasToBlob(canvas, "image/png");
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type || "image/png" };
}

/** Miniature (côté long = `max`) d'un Blob, d'un ImageBitmap ou d'un canevas, encodée en `type` (WebP, sinon PNG). */
export async function makeThumbnail(source: ThumbSource, max = 256, type = "image/webp"): Promise<Thumbnail> {
  if (!(max >= 1)) throw new Error("La taille de miniature doit être d'au moins 1 px.");
  let bitmap: ImageBitmap | null = null;
  let drawable: CanvasImageSource;
  let sw: number;
  let sh: number;
  if (typeof Blob !== "undefined" && source instanceof Blob) {
    if (typeof createImageBitmap === "undefined") throw new Error("Ce navigateur ne sait pas décoder les images.");
    try {
      bitmap = await createImageBitmap(source);
    } catch {
      throw new Error("Image illisible : impossible de créer la miniature.");
    }
    drawable = bitmap;
    sw = bitmap.width;
    sh = bitmap.height;
  } else {
    drawable = source as ImageBitmap | HTMLCanvasElement;
    sw = (source as ImageBitmap | HTMLCanvasElement).width;
    sh = (source as ImageBitmap | HTMLCanvasElement).height;
  }
  try {
    const { width, height } = thumbSizeFor(sw, sh, max);
    const canvas = createCanvas(width, height);
    const ctx = context2d(canvas);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(drawable, 0, 0, width, height);
    const { bytes, mime } = await encodeCanvas(canvas, type, 0.85);
    return { bytes, mime, width, height };
  } finally {
    bitmap?.close();
  }
}
