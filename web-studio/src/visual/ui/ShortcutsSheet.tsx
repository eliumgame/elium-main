/** Feuille « ? » des raccourcis clavier de Studio (dialogue modal accessible, fermée par Échap). */
import { useEffect, useRef } from "react";
import { useI18n } from "../../i18n";

const GROUPS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "visual.shortcuts.tools",
    items: [
      ["V", "visual.tool.select"],
      ["T", "visual.tool.text"],
      ["R", "visual.tool.rect"],
      ["O", "visual.tool.ellipse"],
      ["L", "visual.tool.line"],
      ["G", "visual.grid"],
      ["H", "visual.tool.hand"],
    ],
  },
  {
    title: "visual.shortcuts.edit",
    items: [
      ["Ctrl+Z", "visual.shortcuts.undo"],
      ["Ctrl+Maj+Z", "visual.shortcuts.redo"],
      ["Ctrl+D", "visual.shortcuts.duplicate"],
      ["Ctrl+G", "visual.shortcuts.group"],
      ["Ctrl+Maj+G", "visual.shortcuts.ungroup"],
      ["Suppr", "visual.shortcuts.delete"],
      ["Ctrl+A", "visual.shortcuts.select_all"],
      ["Ctrl+S", "visual.shortcuts.save"],
      ["← ↑ → ↓", "visual.shortcuts.move"],
      ["Maj", "visual.shortcuts.ratio"],
      ["Maj", "visual.shortcuts.rotate_snap"],
    ],
  },
  {
    title: "visual.shortcuts.view",
    items: [
      ["Ctrl + molette", "visual.shortcuts.zoom"],
      ["Espace + glisser", "visual.shortcuts.pan"],
      ["Ctrl+0", "visual.zoom_fit"],
      ["Ctrl+1", "visual.zoom_100"],
      ["Échap", "visual.shortcuts.deselect"],
      ["PgUp / PgDn", "visual.shortcuts.page_nav"],
      ["?", "visual.shortcuts"],
    ],
  },
];

export default function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    return () => prev?.focus?.();
  }, []);
  return (
    <div className="vs-modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        className="vs-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("visual.shortcuts.title")}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key === "Tab") {
            // piège à focus : un seul bouton « Fermer » + contenu non interactif
            e.preventDefault();
            ref.current?.querySelector<HTMLElement>("button")?.focus();
          }
        }}
      >
        <h2>{t("visual.shortcuts.title")}</h2>
        <div className="vs-shortcuts">
          {GROUPS.map((g) => (
            <section key={g.title}>
              <h3 className="vs-h3">{t(g.title as never)}</h3>
              <dl>
                {g.items.map(([k, label], i) => (
                  <div key={i}>
                    <dt>
                      <kbd>{k}</kbd>
                    </dt>
                    <dd>{t(label as never)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <div className="vs-modal__foot">
          <button type="button" className="eb eb--sm eb--primary" onClick={onClose}>
            {t("visual.shortcuts.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
