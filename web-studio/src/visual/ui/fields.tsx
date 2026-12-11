/**
 * Petits champs partagés des panneaux de Studio. Tous portent un libellé accessible ; les champs continus
 * (curseurs, couleurs) appellent `onLive` pendant le geste puis `onEnd` — l'hôte les coalesce en une seule
 * entrée d'annulation.
 */
import { useEffect, useId, useState } from "react";

export function Section({
  title,
  children,
  open = true,
}: {
  title: string;
  children: React.ReactNode;
  open?: boolean;
}) {
  return (
    <details className="vs-sec" open={open}>
      <summary>{title}</summary>
      <div className="vs-sec__body">{children}</div>
    </details>
  );
}

export function Row({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
  const id = useId();
  return (
    <div className={`vs-row${wide ? " vs-row--wide" : ""}`}>
      <label htmlFor={id}>{label}</label>
      <div className="vs-row__ctl" id={id}>
        {children}
      </div>
    </div>
  );
}

/** Champ numérique : valide à la sortie du champ ou sur Entrée (pas à chaque frappe → un seul pas d'historique). */
export function NumberField({
  label,
  value,
  onCommit,
  min,
  max,
  step = 1,
  unit,
  digits = 1,
}: {
  label: string;
  value: number;
  onCommit: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  digits?: number;
}) {
  const fmt = (v: number) => String(Math.round(v * 10 ** digits) / 10 ** digits);
  const [text, setText] = useState(fmt(value));
  useEffect(() => setText(fmt(value)), [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const id = useId();
  const commit = () => {
    const n = Number(text.replace(",", "."));
    if (!Number.isFinite(n)) return setText(fmt(value));
    const v = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
    setText(fmt(v));
    if (v !== value) onCommit(v);
  };
  return (
    <div className="vs-num">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const d = (e.key === "ArrowUp" ? 1 : -1) * step * (e.shiftKey ? 10 : 1);
            const v = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, Number(text.replace(",", ".")) + d));
            if (Number.isFinite(v)) {
              setText(fmt(v));
              onCommit(v);
            }
          }
        }}
      />
      {unit && <span className="vs-num__unit">{unit}</span>}
    </div>
  );
}

export function RangeField({
  label,
  value,
  min,
  max,
  step = 1,
  onLive,
  onEnd,
  format,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onLive: (v: number) => void;
  onEnd: () => void;
  format?: (v: number) => string;
}) {
  const id = useId();
  return (
    <div className="vs-range">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onLive(Number(e.target.value))}
        onPointerUp={onEnd}
        onKeyUp={onEnd}
        onBlur={onEnd}
      />
      <output>{format ? format(value) : Math.round(value * 100) / 100}</output>
    </div>
  );
}

/** Couleur `#rrggbb` ; les autres notations (rgba, nom) s'affichent en noir dans le sélecteur natif. */
export const toHex = (c: string): string =>
  /^#[0-9a-f]{6}$/i.test(c) ? c : /^#[0-9a-f]{3}$/i.test(c) ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : "#000000";

export function ColorField({
  label,
  value,
  onLive,
  onEnd,
  swatches,
}: {
  label: string;
  value: string;
  onLive: (c: string) => void;
  onEnd: () => void;
  swatches?: string[];
}) {
  return (
    <div className="vs-color">
      <input
        type="color"
        aria-label={label}
        title={label}
        value={toHex(value)}
        onChange={(e) => onLive(e.target.value)}
        onBlur={onEnd}
        onPointerUp={onEnd}
      />
      <span className="vs-color__hex">{toHex(value).toUpperCase()}</span>
      {swatches?.map((c) => (
        <button
          key={c}
          type="button"
          className="vs-swatch"
          style={{ background: c }}
          aria-label={`${label} ${c}`}
          title={c}
          onClick={() => {
            onLive(c);
            onEnd();
          }}
        />
      ))}
    </div>
  );
}

export function IconButton({
  label,
  onClick,
  active,
  disabled,
  children,
  keepFocus,
  shortcut,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
  /** Garde le focus dans l'éditeur de texte (mise en forme de la sélection). */
  keepFocus?: boolean;
  shortcut?: string;
}) {
  return (
    <button
      type="button"
      className={`vs-ib${active ? " is-on" : ""}`}
      aria-label={label}
      aria-pressed={active === undefined ? undefined : active}
      title={shortcut ? `${label} (${shortcut})` : label}
      disabled={disabled}
      onClick={onClick}
      onMouseDown={keepFocus ? (e) => e.preventDefault() : undefined}
      data-keep-text-edit={keepFocus ? "" : undefined}
    >
      {children}
    </button>
  );
}
