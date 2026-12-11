/**
 * Panneau Historique de Retouche : liste textuelle des étapes (la plus ancienne en haut), état courant mis en évidence,
 * étapes annulées grisées ; un clic revient à cet état (`history.goto`). Jauge de mémoire de l'historique et bouton
 * « Vider l'historique » avec confirmation en ligne. Se met à jour via `history.onChange` ET `useSessionVersion`
 * (empiler une entrée n'émet pas d'événement d'historique, seulement un événement de session).
 */
import { Redo2, Trash2, Undo2 } from "lucide-react";
import { useEffect, useId, useReducer, useRef, useState } from "react";
import { useI18n, type MessageKey, type PluralKey } from "../../../i18n";
import { useRasterHost, useSessionVersion } from "./host";
import "./raster-panels.css";

const key = (suffix: string) => `raster.panels.${suffix}` as MessageKey;

export default function RasterHistoryPanel() {
  const { session, notify } = useRasterHost();
  const { t, tn, fmt } = useI18n();
  useSessionVersion(session);
  const history = session.history;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [confirmClear, setConfirmClear] = useState(false);
  const currentRef = useRef<HTMLButtonElement>(null);
  const uid = useId();

  useEffect(() => history.onChange(() => bump()), [history]);

  const entries = history.list();
  const position = history.position;
  const used = history.memoryBytes;
  const max = history.budgetBytes;

  // Garde l'état courant visible dans la liste défilante.
  useEffect(() => {
    currentRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [position, entries.length]);

  const goto = (i: number) => {
    if (i !== position) history.goto(i);
  };
  const time = (at: number) => fmt.date(at, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  const clear = () => {
    setConfirmClear(false);
    history.clear();
    // `clear()` n'émet rien : on prévient la session pour que les autres vues (boutons annuler/rétablir…) se rafraîchissent.
    session.emit({ kind: "selection" });
    bump();
    notify(t(key("history_cleared")));
  };

  const rows: Array<{ index: number; label: string; at?: number; applied: boolean }> = [
    { index: 0, label: t(key("history_initial")), applied: true },
    ...entries.map((e, i) => ({ index: i + 1, label: e.label, at: e.at, applied: e.applied })),
  ];

  return (
    <section className="rp-panel" aria-label={t(key("history_title"))}>
      <div className="rp-group" role="toolbar" aria-label={t(key("history_title"))}>
        <button
          type="button"
          className="rp-ib"
          aria-label={t(key("history_undo"))}
          title={`${t(key("history_undo"))} (Ctrl+Z)`}
          disabled={!history.canUndo}
          onClick={() => history.undo()}
        >
          <Undo2 size={15} />
        </button>
        <button
          type="button"
          className="rp-ib"
          aria-label={t(key("history_redo"))}
          title={`${t(key("history_redo"))} (Ctrl+Maj+Z)`}
          disabled={!history.canRedo}
          onClick={() => history.redo()}
        >
          <Redo2 size={15} />
        </button>
        <button
          type="button"
          className="rp-ib"
          aria-label={t(key("history_clear"))}
          title={t(key("history_clear"))}
          disabled={history.length === 0}
          onClick={() => setConfirmClear(true)}
        >
          <Trash2 size={15} />
        </button>
      </div>

      {confirmClear && (
        <div
          className="rp-confirm"
          role="alertdialog"
          aria-label={t(key("history_clear"))}
          aria-describedby={`${uid}-clear`}
        >
          <p id={`${uid}-clear`}>{t(key("history_clear_confirm"))}</p>
          <div className="rp-confirm__actions">
            <button type="button" className="rp-btn" autoFocus onClick={() => setConfirmClear(false)}>
              {t(key("confirm_cancel"))}
            </button>
            <button type="button" className="rp-btn rp-btn--danger" onClick={clear}>
              {t(key("history_clear_yes"))}
            </button>
          </div>
        </div>
      )}

      <ul className="rp-hist" aria-label={t(key("history_list"))}>
        {rows.map((r) => {
          const current = r.index === position;
          const undone = r.index > position;
          return (
            <li key={r.index}>
              <button
                type="button"
                ref={current ? currentRef : undefined}
                className={`rp-hist__btn${current ? " is-current" : ""}${undone ? " is-undone" : ""}`}
                aria-current={current ? "step" : undefined}
                onClick={() => goto(r.index)}
              >
                <span className="rp-hist__label">{r.label}</span>
                {undone && <span className="rp-sr-only"> ({t(key("history_undone"))})</span>}
                {current && <span className="rp-sr-only"> ({t(key("history_current"))})</span>}
                {r.at !== undefined && <span className="rp-hist__time">{time(r.at)}</span>}
              </button>
            </li>
          );
        })}
      </ul>

      <div className="rp-meter">
        <label htmlFor={`${uid}-mem`} className="rp-hint">
          {t(key("history_memory"))}
        </label>
        <meter
          id={`${uid}-mem`}
          min={0}
          max={max}
          low={max * 0.7}
          high={max * 0.9}
          optimum={0}
          value={Math.min(used, max)}
        />
        <span className="rp-meter__value">
          {t(key("history_memory_value"), { used: fmt.bytes(used), max: fmt.bytes(max) })} ·{" "}
          {tn("raster.panels.history_steps" as PluralKey, history.length, { n: history.length })}
        </span>
      </div>
    </section>
  );
}
