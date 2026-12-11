/**
 * OCR explicite d'une image (tesseract.js, runtime et modèles servis par l'application : aucun réseau).
 * Jamais lancé automatiquement : c'est une action de l'utilisateur. Le texte reconnu est rangé dans `RasterDoc.ocr`
 * (donc indexé par la recherche) et peut être effacé.
 */
import { OCR_LANGUAGES, missingModels, tesseractPaths, type OcrLanguage } from "../../../pdf/ops/ocr";
import type { Pixmap } from "../engine/pixmap";
import type { RasterSession } from "../engine/session";

export { OCR_LANGUAGES, type OcrLanguage };

export interface OcrRunOptions {
  language: OcrLanguage;
  onProgress?: (ratio: number, stage: string) => void;
  signal?: { aborted: boolean };
}

async function toCanvasBlob(p: Pixmap): Promise<Blob> {
  const data = new ImageData(p.data as unknown as Uint8ClampedArray<ArrayBuffer>, p.width, p.height);
  if (typeof OffscreenCanvas !== "undefined") {
    const c = new OffscreenCanvas(p.width, p.height);
    c.getContext("2d")!.putImageData(data, 0, 0);
    return c.convertToBlob({ type: "image/png" });
  }
  const c = document.createElement("canvas");
  c.width = p.width;
  c.height = p.height;
  c.getContext("2d")!.putImageData(data, 0, 0);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Rendu impossible."))), "image/png"));
}

/** Reconnaît le texte de l'image composée. Enregistre le résultat dans le document et le renvoie. */
export async function runOcr(session: RasterSession, opts: OcrRunOptions): Promise<string> {
  const missing = await missingModels([opts.language]);
  if (missing.length)
    throw new Error(
      `Modèle de langue absent de l'application : ${OCR_LANGUAGES.find((l) => l.code === opts.language)?.label ?? opts.language}.`,
    );
  const { createWorker } = await import("tesseract.js");
  const worker = await createWorker(opts.language, 1, {
    ...tesseractPaths(),
    logger: (m: { status?: string; progress?: number }) => opts.onProgress?.(m.progress ?? 0, m.status ?? ""),
  });
  try {
    const image = await toCanvasBlob(session.composeAll());
    if (opts.signal?.aborted) throw new Error("Reconnaissance interrompue.");
    const { data } = await worker.recognize(image);
    const text = (data.text ?? "").trim();
    session.doc = { ...session.doc, ocr: { text, lang: opts.language, at: new Date().toISOString() } };
    session.emit({ kind: "structure" });
    return text;
  } finally {
    await worker.terminate();
  }
}

export function clearOcr(session: RasterSession): void {
  if (!session.doc.ocr) return;
  const d = { ...session.doc };
  delete d.ocr;
  session.doc = d;
  session.emit({ kind: "structure" });
}
