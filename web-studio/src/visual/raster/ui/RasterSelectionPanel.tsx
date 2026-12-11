/**
 * Panneau Sélection de Retouche : tout sélectionner / désélectionner / inverser, contour progressif, dilater,
 * contracter, lisser, et passerelles sélection <-> masque du calque actif. Chaque action = UNE entrée d'historique
 * (`session.setSelection(sel, label)`) ; les calculs sur le masque pleine taille passent par `host.runJob`
 * (progression, annulation) pour ne pas figer l'interface sur un gros document.
 */
import { useId, useMemo, useState } from "react";
import { useI18n, type MessageKey } from "../../../i18n";
import { RasterLimitError } from "../model/doc";
import {
  featherSelection,
  growSelection,
  invertSelection,
  selectAll,
  selectionBounds,
  smoothSelection,
  type Selection,
} from "../model/selection";
import { useRasterHost, useSessionVersion, type JobHandle } from "./host";
import "./raster-panels.css";

const key = (suffix: string) => `raster.panels.${suffix}` as MessageKey;

/** Champ numérique entier en pixels : valide sur Entrée (déclenche l'action) ; la valeur est bornée à l'application. */
function PxField({
  label,
  value,
  onChange,
  onEnter,
  min,
  max,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  onEnter: () => void;
  min: number;
  max: number;
}) {
  const id = useId();
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        className="rp-input rp-input--num"
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onEnter();
          }
        }}
      />
    </>
  );
}

const clampInt = (raw: string, def: number, lo: number, hi: number) => {
  const n = Math.round(Number(raw.replace(",", ".")));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};

export default function RasterSelectionPanel() {
  const { session, notify, runJob } = useRasterHost();
  const { t } = useI18n();
  useSessionVersion(session);

  const [feather, setFeather] = useState("5");
  const [amount, setAmount] = useState("2");
  const [smooth, setSmooth] = useState("2");
  const [busy, setBusy] = useState(false);

  const sel = session.selection;
  // Les bornes balaient tout le masque : calculées une fois par objet Selection, jamais à chaque rendu.
  const bounds = useMemo(() => (sel ? selectionBounds(sel) : null), [sel]);
  const has = !!sel && !!bounds;
  const active = session.active;
  const hasMask = session.masks.has(active.id);

  const fail = (e: unknown) => notify(e instanceof RasterLimitError ? e.message : t(key("sel_error")));

  /** Calcule une nouvelle sélection à partir de la courante (dans un job), puis l'enregistre en une entrée d'historique. */
  const derive = async (labelKey: string, fn: (s: Selection, job: JobHandle) => Selection) => {
    const cur = session.selection;
    if (!cur || busy) return;
    const label = t(key(labelKey));
    setBusy(true);
    try {
      const out = await runJob(label, async (job) => {
        job.progress(0);
        const r = fn(cur, job);
        job.progress(1);
        return r;
      });
      // Annulé, en erreur (déjà notifiée), ou la sélection a changé pendant le calcul : on n'écrase rien.
      if (!out || session.selection !== cur) return;
      if (selectionBounds(out) === null) {
        notify(t(key("sel_empty_result")));
        session.setSelection(undefined, label);
      } else session.setSelection(out, label);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const selectEverything = () =>
    session.setSelection(selectAll(session.doc.width, session.doc.height), t(key("hist_sel_all")));
  const deselect = () => session.setSelection(undefined, t(key("hist_sel_none")));

  const saveAsMask = () => {
    const cur = session.selection;
    if (!cur) return;
    const layer = session.active;
    try {
      // Remplacement propre : retirer l'ancien masque puis créer le nouveau, regroupés en un seul pas d'annulation.
      session.history.group(t(key("hist_sel_to_mask")), () => {
        if (session.masks.has(layer.id)) session.removeMask(layer.id);
        session.addMask(layer.id, true);
        if (layer.maskEnabled === false)
          session.updateLayer(layer.id, { maskEnabled: true }, t(key("hist_sel_to_mask")));
      });
      notify(t(key("sel_mask_saved"), { name: layer.name }));
    } catch (e) {
      fail(e);
    }
  };

  const loadMask = async () => {
    const layer = session.active;
    const mask = session.masks.get(layer.id);
    if (!mask) return notify(t(key("sel_mask_missing")));
    if (busy) return;
    const label = t(key("hist_sel_from_mask"));
    const w = session.doc.width;
    const h = session.doc.height;
    setBusy(true);
    try {
      const out = await runJob<Selection>(label, async (job) => {
        const data = new Uint8Array(w * h);
        const keys = mask.keysInRect({ x: 0, y: 0, w, h });
        for (let k = 0; k < keys.length; k++) {
          if (job.signal.aborted) return emptyLike(w, h);
          const r = mask.tileRect(keys[k]!);
          const px = mask.readRect(r);
          // Le masque est stocké dans le canal rouge (255 = visible = sélectionné).
          for (let y = 0; y < r.h; y++)
            for (let x = 0; x < r.w; x++) data[(r.y + y) * w + r.x + x] = px.data[(y * r.w + x) * 4]!;
          job.progress((k + 1) / keys.length);
        }
        return { width: w, height: h, mask: data };
      });
      if (!out) return;
      if (selectionBounds(out) === null) notify(t(key("sel_empty_result")));
      session.setSelection(selectionBounds(out) === null ? undefined : out, label);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const applyFeather = () => {
    const px = clampInt(feather, 5, 1, 250);
    setFeather(String(px));
    void derive("hist_sel_feather", (s) => featherSelection(s, px));
  };
  const applyGrow = (sign: 1 | -1) => {
    const px = clampInt(amount, 2, 1, 250);
    setAmount(String(px));
    void derive(sign > 0 ? "hist_sel_grow" : "hist_sel_shrink", (s) => growSelection(s, sign * px));
  };
  const applySmooth = () => {
    const px = clampInt(smooth, 2, 1, 50);
    setSmooth(String(px));
    void derive("hist_sel_smooth", (s) => smoothSelection(s, px));
  };

  return (
    <section className="rp-panel rp-sel" aria-label={t(key("selection_title"))} aria-busy={busy}>
      <p className="rp-sel__status" role="status">
        {bounds ? t(key("sel_bounds"), { w: bounds.w, h: bounds.h, x: bounds.x, y: bounds.y }) : t(key("sel_none"))}
      </p>

      <div className="rp-group">
        <button type="button" className="rp-btn" onClick={selectEverything}>
          {t(key("sel_all"))}
        </button>
        <button type="button" className="rp-btn" disabled={!sel} onClick={deselect}>
          {t(key("sel_deselect"))}
        </button>
        <button
          type="button"
          className="rp-btn"
          disabled={!has || busy}
          onClick={() => void derive("hist_sel_invert", (s) => invertSelection(s))}
        >
          {t(key("sel_invert"))}
        </button>
      </div>

      <div className="rp-sel__row">
        <PxField
          label={t(key("sel_feather_radius"))}
          value={feather}
          onChange={setFeather}
          onEnter={applyFeather}
          min={1}
          max={250}
        />
        <button type="button" className="rp-btn" disabled={!has || busy} onClick={applyFeather}>
          {t(key("sel_feather_apply"))}
        </button>
      </div>

      <div className="rp-sel__row" role="group" aria-label={t(key("sel_modify"))}>
        <PxField
          label={t(key("sel_amount"))}
          value={amount}
          onChange={setAmount}
          onEnter={() => applyGrow(1)}
          min={1}
          max={250}
        />
        <button type="button" className="rp-btn" disabled={!has || busy} onClick={() => applyGrow(1)}>
          {t(key("sel_grow"))}
        </button>
        <button type="button" className="rp-btn" disabled={!has || busy} onClick={() => applyGrow(-1)}>
          {t(key("sel_shrink"))}
        </button>
      </div>

      <div className="rp-sel__row">
        <PxField
          label={t(key("sel_smooth_radius"))}
          value={smooth}
          onChange={setSmooth}
          onEnter={applySmooth}
          min={1}
          max={50}
        />
        <button type="button" className="rp-btn" disabled={!has || busy} onClick={applySmooth}>
          {t(key("sel_smooth"))}
        </button>
      </div>

      <div className="rp-group">
        <button type="button" className="rp-btn rp-btn--block" disabled={!has} onClick={saveAsMask}>
          {t(key("sel_to_mask"))}
        </button>
        <button
          type="button"
          className="rp-btn rp-btn--block"
          disabled={!hasMask || busy}
          onClick={() => void loadMask()}
        >
          {t(key("sel_from_mask"))}
        </button>
      </div>
      {busy && (
        <p className="rp-hint" role="status">
          {t(key("sel_busy"))}
        </p>
      )}
    </section>
  );
}

const emptyLike = (w: number, h: number): Selection => ({ width: w, height: h, mask: new Uint8Array(w * h) });
