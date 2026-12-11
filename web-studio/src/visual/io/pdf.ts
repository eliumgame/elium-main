/**
 * Elium Studio — export PDF (pdf-lib). Chaque page du visuel devient une page PDF à la taille
 * physique exacte (`pdfPageSizePt`, fonds perdus inclus si demandé) contenant le raster de la page
 * à la résolution choisie, plus des repères de coupe vectoriels (0,25 pt, noir) dans la marge de
 * fond perdu. Le texte est rastérisé : le texte vectoriel n'est pas pris en charge dans cette version.
 */
import { PDFDocument, rgb } from "pdf-lib";
import type { VisualDoc } from "../model/doc";
import { CSS_DPI, pdfPageSizePt, rasterSize } from "../model/units";
import { assertExportSize, canvasToBlob, ExportError, renderPageToCanvas, type ExportEnv } from "./export";
import { isTransparentColor } from "./render-canvas";

export interface PdfOptions {
  dpi: 72 | 150 | 300;
  /** Inclure les fonds perdus (la page PDF s'agrandit de `bleed` de chaque côté). */
  bleed: boolean;
  /** Tracer des repères de coupe dans la marge de fond perdu (nécessite `bleed`). */
  cropMarks: boolean;
  /** Titre du document PDF (défaut : nom de la première page exportée). */
  title?: string;
}

/** Taille en pixels du raster d'une page PDF à `dpi` (taille physique × résolution). */
export function pdfRasterSize(doc: VisualDoc, dpi: number, withBleed: boolean): { w: number; h: number } {
  const a = doc.artboard;
  // Document en px : 96 px CSS = 1 pouce ; document en mm : la taille physique × dpi.
  return a.unit === "px" ? rasterSize(a, dpi / CSS_DPI, withBleed) : rasterSize({ ...a, dpi }, 1, withBleed);
}

export interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * Repères de coupe (en points, origine en bas à gauche) : deux traits par coin, posés sur la ligne
 * de coupe, dans la marge de fond perdu, et s'arrêtant 1 pt avant la page rognée.
 */
export function cropMarkSegments(pageW: number, pageH: number, bleedPt: number): Segment[] {
  const m = Math.max(0, bleedPt - 1);
  if (m <= 0) return [];
  const b = bleedPt;
  return [
    // haut-gauche
    { x1: 0, y1: pageH - b, x2: m, y2: pageH - b },
    { x1: b, y1: pageH, x2: b, y2: pageH - m },
    // haut-droite
    { x1: pageW - m, y1: pageH - b, x2: pageW, y2: pageH - b },
    { x1: pageW - b, y1: pageH, x2: pageW - b, y2: pageH - m },
    // bas-gauche
    { x1: 0, y1: b, x2: m, y2: b },
    { x1: b, y1: 0, x2: b, y2: m },
    // bas-droite
    { x1: pageW - m, y1: b, x2: pageW, y2: b },
    { x1: pageW - b, y1: 0, x2: pageW - b, y2: m },
  ];
}

async function blobBytes(b: Blob): Promise<Uint8Array> {
  if (typeof b.arrayBuffer === "function") return new Uint8Array(await b.arrayBuffer());
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => rej(new ExportError("Lecture de l'image rendue impossible."));
    r.readAsArrayBuffer(b);
  });
}

/** Exporte les pages `pages` (indices) en un PDF. Lève `ExportError` si une page est trop grande à cette résolution. */
export async function exportPdf(
  doc: VisualDoc,
  pages: number[],
  opts: PdfOptions,
  env: ExportEnv,
): Promise<{ bytes: Uint8Array; warnings: string[] }> {
  if (!pages.length) throw new ExportError("Aucune page à exporter.");
  for (const p of pages)
    if (!Number.isInteger(p) || p < 0 || p >= doc.pages.length)
      throw new ExportError(`La page ${p + 1} n'existe pas dans ce visuel.`);
  const warnings = new Set<string>();
  const bleedUsable = opts.bleed && (doc.artboard.bleed ?? 0) > 0;
  if (opts.bleed && !bleedUsable)
    warnings.add("Ce visuel n'a pas de fond perdu défini : le PDF est exporté à la taille finie.");
  if (opts.cropMarks && !bleedUsable)
    warnings.add("Repères de coupe ignorés : ils se tracent dans la marge de fond perdu, qui est absente.");

  const size = pdfRasterSize(doc, opts.dpi, bleedUsable);
  assertExportSize(size); // avant d'allouer quoi que ce soit

  const pdf = await PDFDocument.create();
  pdf.setTitle(opts.title ?? doc.pages[pages[0]!]!.name);
  pdf.setProducer("Elium Studio");
  pdf.setCreator("Elium Studio");
  const { w: wPt, h: hPt } = pdfPageSizePt(doc.artboard, bleedUsable);
  const bleedPt = bleedUsable ? (hPt - pdfPageSizePt(doc.artboard, false).h) / 2 : 0;

  for (const index of pages) {
    const page = doc.pages[index]!;
    const bg = page.background ?? doc.artboard.background;
    const transparent = isTransparentColor(bg);
    const r = await renderPageToCanvas(doc, index, size, { transparent, withBleed: bleedUsable }, env);
    for (const w of r.warnings) warnings.add(w);
    const blob = await canvasToBlob(r.canvas, transparent ? "image/png" : "image/jpeg", transparent ? undefined : 0.92);
    const data = await blobBytes(blob);
    const image = transparent ? await pdf.embedPng(data) : await pdf.embedJpg(data);
    const pdfPage = pdf.addPage([wPt, hPt]);
    pdfPage.drawImage(image, { x: 0, y: 0, width: wPt, height: hPt });
    if (opts.cropMarks && bleedUsable) {
      for (const s of cropMarkSegments(wPt, hPt, bleedPt)) {
        pdfPage.drawLine({
          start: { x: s.x1, y: s.y1 },
          end: { x: s.x2, y: s.y2 },
          thickness: 0.25,
          color: rgb(0, 0, 0),
        });
      }
    }
  }
  warnings.add(`Texte rastérisé à ${opts.dpi} dpi (le texte vectoriel n'est pas pris en charge dans cette version).`);
  return { bytes: await pdf.save(), warnings: [...warnings] };
}
