/**
 * canvas-kit — assainissement du texte riche des objets (jamais de HTML arbitraire).
 * Pas de formulaire, pas de widget, pas d'embed actif ; styles en ligne autorisés
 * (couleur, police, taille), jamais de script.
 */
import DOMPurify from "dompurify";

const ALLOWED_TAGS = [
  "p",
  "br",
  "span",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "s",
  "strike",
  "ul",
  "ol",
  "li",
  "a",
  "sub",
  "sup",
  "div",
];

export function sanitizeRichHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR: ["style", "href", "title"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}

/** Texte brut d'un HTML riche (recherche plein texte, annonces vocales, texte alternatif). */
export function richHtmlToText(html: string): string {
  return html
    .replace(/<\/(p|div|li)>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}
