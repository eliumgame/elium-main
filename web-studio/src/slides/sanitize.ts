import { sanitizeRichHtml } from "../canvas-kit/sanitize";
/** Slide rich text cannot host forms, application widgets or active embeds (règles partagées : canvas-kit). */
export function sanitizeSlideHtml(html: string): string {
  return sanitizeRichHtml(html);
}
