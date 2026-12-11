/**
 * Texte indexé pour la recherche plein texte : noms des pages, texte des nœuds texte, textes
 * alternatifs, cellules de tableau, titres de graphiques, et — si l'OCR a été lancé explicitement —
 * le texte extrait d'une retouche. Jamais les pixels.
 */
import { richHtmlToText } from "../canvas-kit/sanitize";
import { visualText, type VisualDoc } from "./model/doc";

export function visualSearchText(doc: VisualDoc): string {
  const parts = [visualText(doc, richHtmlToText)];
  const ocr = (doc.raster as { ocrText?: unknown } | undefined)?.ocrText;
  if (typeof ocr === "string" && ocr) parts.push(ocr.slice(0, 200_000));
  const text = parts.filter(Boolean).join("\n");
  return text.length > 400_000 ? text.slice(0, 400_000) : text;
}
