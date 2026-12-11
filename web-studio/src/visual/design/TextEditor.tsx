/**
 * Édition de texte riche en place (double-clic). Un `contenteditable` posé exactement sur le nœud texte,
 * dans le même repère que la scène (il suit donc zoom et rotation). Le HTML produit est assaini avant d'entrer
 * dans le modèle — jamais de HTML arbitraire. La mise en forme (gras, liens, listes…) passe par
 * `execText`, appelée par le panneau de propriétés pendant que l'édition est active.
 */
import { useEffect, useRef } from "react";
import { sanitizeRichHtml } from "../../canvas-kit/sanitize";
import { useI18n } from "../../i18n";
import type { TextNode } from "../model/nodes";
import { boxStyle, safeHtml, textStyle } from "./NodeView";

/** Commandes de mise en forme de la sélection (Gras, Italique, Liste…). Sans effet hors édition. */
export function execText(cmd: string, value?: string): boolean {
  const a = document.activeElement as HTMLElement | null;
  if (!a || !a.isContentEditable) return false;
  document.execCommand("styleWithCSS", false, "true");
  return document.execCommand(cmd, false, value);
}

/** Le lien saisi est-il sûr ? (http, https, mailto, tel — jamais javascript:/data:). */
export function safeLink(url: string): string | undefined {
  const u = url.trim();
  if (/^(https?:\/\/|mailto:|tel:)/i.test(u)) return u;
  if (/^[\w.-]+\.[a-z]{2,}(\/.*)?$/i.test(u)) return `https://${u}`;
  return undefined;
}

export default function TextEditor({
  node,
  onInput,
  onDone,
}: {
  node: TextNode;
  /** Appelée à chaque frappe avec le HTML assaini (pas d'historique : le geste est coalescé). */
  onInput: (html: string) => void;
  onDone: (html: string) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = safeHtml(node.html);
    el.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (sel) {
      const r = document.createRange();
      r.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(r); // tout sélectionné : taper remplace le texte d'exemple
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);

  const current = () => sanitizeRichHtml(ref.current?.innerHTML ?? "");
  const finish = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone(current());
  };

  return (
    <div className="vs-node vs-node--editing" style={{ ...boxStyle(node), display: "block" }}>
      <div
        ref={ref}
        className="vs-text vs-text--edit"
        style={textStyle(node)}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={t("visual.text.editing")}
        spellCheck
        onInput={() => onInput(current())}
        onBlur={(e) => {
          // Le focus passe aux boutons de mise en forme : l'édition continue.
          const next = e.relatedTarget as HTMLElement | null;
          if (next?.closest("[data-keep-text-edit]")) return;
          finish();
        }}
        onKeyDown={(e) => {
          e.stopPropagation(); // les raccourcis de l'éditeur (Suppr, flèches…) ne doivent pas agir ici
          if (e.key === "Escape") {
            e.preventDefault();
            finish();
          }
        }}
        onPaste={(e) => {
          // Collage en texte brut : jamais de HTML d'une autre source dans le visuel.
          e.preventDefault();
          const text = e.clipboardData.getData("text/plain");
          document.execCommand("insertText", false, text);
        }}
      />
    </div>
  );
}
