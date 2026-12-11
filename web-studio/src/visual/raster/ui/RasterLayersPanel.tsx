/**
 * Panneau Calques de Retouche : pile (dessus en haut), visibilité, verrou, renommage, opacité, mode de fusion,
 * masque, détourage, étiquettes de couleur, fusion/aplatissement. Tout passe par `RasterSession` : une action = une
 * entrée d'historique (les curseurs continus n'écrivent qu'au relâchement). Les plafonds (`RasterLimitError`) sont
 * attrapés et annoncés via `host.notify` au lieu de planter.
 *
 * Accessibilité : la liste est une `list` ; le calque actif porte `aria-current`, chaque ligne a un bouton principal
 * (flèches ↑/↓ = changer de calque actif, Alt+↑/↓ = réordonner, F2 = renommer) et des boutons œil/verrou étiquetés.
 */
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Link2,
  Lock,
  Merge,
  Layers,
  Plus,
  SlidersHorizontal,
  Tag,
  Trash2,
  Unlock,
  VenetianMask,
} from "lucide-react";
import { forwardRef, useEffect, useId, useRef, useState } from "react";
import { useI18n, type MessageKey, type PluralKey } from "../../../i18n";
import {
  ADJUSTMENT_TYPES,
  RASTER_BLEND_MODES,
  RASTER_LIMITS,
  RasterLimitError,
  type RasterBlendMode,
} from "../model/doc";
import { useRasterHost, useSessionVersion } from "./host";
import "./raster-panels.css";

const TAGS = ["red", "orange", "yellow", "green", "blue", "purple"] as const;
type Menu = "adjust" | "tag" | null;

const key = (suffix: string) => `raster.panels.${suffix}` as MessageKey;
const slug = (s: string) => s.replace(/-/g, "_");

export default function RasterLayersPanel() {
  const host = useRasterHost();
  const { session, notify, editTarget, setEditTarget, openAdjust } = host;
  const { t, tn } = useI18n();
  useSessionVersion(session);

  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [confirmFlatten, setConfirmFlatten] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [liveOpacity, setLiveOpacity] = useState<{ id: string; v: number } | null>(null);
  const liveRef = useRef<{ id: string; v: number } | null>(null);
  const mainRefs = useRef(new Map<string, HTMLButtonElement>());
  const menuRef = useRef<HTMLDivElement>(null);
  const adjustBtn = useRef<HTMLButtonElement>(null);
  const tagBtn = useRef<HTMLButtonElement>(null);
  const cancelEdit = useRef(false);
  const uid = useId();

  const layers = session.doc.layers;
  const active = session.active;
  const activeIndex = session.indexOf(active.id);
  const hasMask = session.masks.has(active.id);
  const maskOn = active.maskEnabled !== false;
  const q = query.trim().toLocaleLowerCase();
  // Dessus en haut : on inverse l'ordre du modèle (index 0 = dessous) en gardant l'index réel de chaque calque.
  const shown = layers
    .map((layer, index) => ({ layer, index }))
    .reverse()
    .filter(({ layer }) => !q || layer.name.toLocaleLowerCase().includes(q));
  const tabStopId = shown.some((r) => r.layer.id === active.id) ? active.id : shown[0]?.layer.id;

  const run = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      notify(e instanceof RasterLimitError ? e.message : t(key("err_generic")));
    }
  };

  // Le masque disparu (suppression, application, annulation) ne peut plus être la cible de la peinture.
  useEffect(() => {
    if (editTarget === "mask" && !hasMask) setEditTarget("layer");
  }, [editTarget, hasMask, setEditTarget]);

  useEffect(() => {
    if (confirmFlatten && layers.length <= 1) setConfirmFlatten(false);
  }, [confirmFlatten, layers.length]);

  // Ouverture d'un menu : le focus passe au premier choix (au coché pour les étiquettes).
  useEffect(() => {
    if (!menu) return;
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role^='menuitem']") ?? [])];
    (items.find((i) => i.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
  }, [menu]);

  const focusRow = (id: string) => requestAnimationFrame(() => mainRefs.current.get(id)?.focus());

  const closeMenu = (refocus: boolean) => {
    const was = menu;
    setMenu(null);
    if (refocus) requestAnimationFrame(() => (was === "adjust" ? adjustBtn : tagBtn).current?.focus());
  };

  // --- Renommage ---------------------------------------------------------------------------------
  const finishRename = (id: string, value: string, refocus: boolean) => {
    setEditing(null);
    const name = value.trim();
    const l = session.layer(id);
    if (l && name && name !== l.name) run(() => session.updateLayer(id, { name }, t(key("hist_rename"))));
    if (refocus) focusRow(id);
  };

  // --- Opacité : état local pendant le geste, une seule écriture au relâchement -----------------------
  const opacityValue = liveOpacity && liveOpacity.id === active.id ? liveOpacity.v : Math.round(active.opacity * 100);
  const commitOpacity = () => {
    const live = liveRef.current;
    liveRef.current = null;
    setLiveOpacity(null);
    if (!live) return;
    const l = session.layer(live.id);
    if (l && Math.round(l.opacity * 100) !== live.v)
      run(() => session.updateLayer(live.id, { opacity: live.v / 100 }, t(key("hist_opacity"))));
  };

  // --- Actions de pile ----------------------------------------------------------------------------
  const move = (id: string, delta: 1 | -1) => run(() => session.moveLayer(id, session.indexOf(id) + delta));
  const canMoveUp = activeIndex < layers.length - 1;
  const canMoveDown = activeIndex > 0;
  const lower = activeIndex > 0 ? layers[activeIndex - 1] : undefined;
  const canMerge = !!lower && lower.kind === "raster";
  const canFlatten = layers.length > 1 || session.masks.size > 0;

  const chooseAdjustment = (type: (typeof ADJUSTMENT_TYPES)[number]) => {
    closeMenu(false);
    if (layers.length >= RASTER_LIMITS.maxLayers) return notify(t(key("layer_limit")));
    openAdjust(type);
  };

  const setTag = (tag: string | undefined) => {
    closeMenu(true);
    if ((active.colorTag || undefined) === tag) return;
    run(() => session.updateLayer(active.id, { colorTag: tag ?? "" }, t(key("hist_tag"))));
  };

  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role^='menuitem']") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  // --- Clavier sur une ligne ------------------------------------------------------------------------
  const onRowKey = (id: string, e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    if (e.key === "F2") {
      e.preventDefault();
      session.setActive(id);
      setEditing(id);
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && e.altKey) {
      e.preventDefault();
      move(id, e.key === "ArrowUp" ? 1 : -1);
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const i = shown.findIndex((r) => r.layer.id === id);
      const next = shown[i + (e.key === "ArrowUp" ? -1 : 1)];
      if (next) {
        session.setActive(next.layer.id);
        mainRefs.current.get(next.layer.id)?.focus();
      }
    }
  };

  const drop = (targetId: string) => {
    const from = dragId;
    setDragId(null);
    setOverId(null);
    if (!from || from === targetId) return;
    const to = session.indexOf(targetId);
    if (to >= 0) run(() => session.moveLayer(from, to));
  };

  const kindLabel = (k: "raster" | "adjustment") =>
    t(key(k === "raster" ? "layer_kind_raster" : "layer_kind_adjustment"));

  return (
    <section className="rp-panel" aria-label={t(key("layers_title"))}>
      <div className="rp-group" role="toolbar" aria-label={t(key("layers_title"))}>
        <IconBtn label={t(key("add_layer"))} onClick={() => run(() => session.addLayer())}>
          <Plus size={15} />
        </IconBtn>
        <IconBtn
          ref={adjustBtn}
          label={t(key("add_adjustment"))}
          haspopup
          expanded={menu === "adjust"}
          onClick={() => setMenu(menu === "adjust" ? null : "adjust")}
        >
          <SlidersHorizontal size={15} />
        </IconBtn>
        <IconBtn label={t(key("duplicate"))} onClick={() => run(() => void session.duplicateLayer(active.id))}>
          <Copy size={15} />
        </IconBtn>
        <IconBtn
          label={t(key("delete"))}
          disabled={layers.length <= 1}
          onClick={() => run(() => void session.deleteLayer(active.id))}
        >
          <Trash2 size={15} />
        </IconBtn>
        <IconBtn
          label={t(key("merge_down"))}
          disabled={!canMerge}
          onClick={() => run(() => void session.mergeDown(active.id))}
        >
          <Merge size={15} />
        </IconBtn>
        <IconBtn
          label={t(key("flatten"))}
          disabled={!canFlatten}
          onClick={() => (layers.length > 1 ? setConfirmFlatten(true) : run(() => session.flatten()))}
        >
          <Layers size={15} />
        </IconBtn>
        <IconBtn
          label={t(key("clip"))}
          pressed={!!active.clipped}
          disabled={activeIndex <= 0}
          onClick={() => run(() => session.updateLayer(active.id, { clipped: !active.clipped }, t(key("hist_clip"))))}
        >
          <Link2 size={15} />
        </IconBtn>
        <IconBtn
          ref={tagBtn}
          label={t(key("tag_menu"))}
          haspopup
          expanded={menu === "tag"}
          onClick={() => setMenu(menu === "tag" ? null : "tag")}
        >
          <Tag size={15} />
        </IconBtn>
        <IconBtn label={t(key("move_up"))} disabled={!canMoveUp} onClick={() => move(active.id, 1)}>
          <ArrowUp size={15} />
        </IconBtn>
        <IconBtn label={t(key("move_down"))} disabled={!canMoveDown} onClick={() => move(active.id, -1)}>
          <ArrowDown size={15} />
        </IconBtn>
      </div>

      {menu === "adjust" && (
        <div
          ref={menuRef}
          className="rp-menu rp-menu--adjust"
          role="menu"
          aria-label={t(key("adjust_menu"))}
          onKeyDown={onMenuKey}
        >
          {ADJUSTMENT_TYPES.map((type) => (
            <button key={type} type="button" role="menuitem" onClick={() => chooseAdjustment(type)}>
              {t(key(`adj_${slug(type)}`))}
            </button>
          ))}
        </div>
      )}
      {menu === "tag" && (
        <div ref={menuRef} className="rp-menu" role="menu" aria-label={t(key("tag_menu"))} onKeyDown={onMenuKey}>
          <button type="button" role="menuitemradio" aria-checked={!active.colorTag} onClick={() => setTag(undefined)}>
            <span className="rp-tagdot" aria-hidden="true" />
            {t(key("tag_none"))}
          </button>
          {TAGS.map((tag) => (
            <button
              key={tag}
              type="button"
              role="menuitemradio"
              aria-checked={active.colorTag === tag}
              data-tag={tag}
              onClick={() => setTag(tag)}
            >
              <span className="rp-tagdot" aria-hidden="true" />
              {t(key(`tag_${tag}`))}
            </button>
          ))}
        </div>
      )}
      {confirmFlatten && (
        <div className="rp-confirm" role="alertdialog" aria-label={t(key("flatten"))} aria-describedby={`${uid}-flat`}>
          <p id={`${uid}-flat`}>{t(key("flatten_confirm"), { n: layers.length })}</p>
          <div className="rp-confirm__actions">
            <button type="button" className="rp-btn" autoFocus onClick={() => setConfirmFlatten(false)}>
              {t(key("confirm_cancel"))}
            </button>
            <button
              type="button"
              className="rp-btn rp-btn--danger"
              onClick={() => {
                setConfirmFlatten(false);
                run(() => session.flatten());
              }}
            >
              {t(key("flatten_yes"))}
            </button>
          </div>
        </div>
      )}

      <input
        type="search"
        className="rp-input rp-search"
        aria-label={t(key("layers_search"))}
        placeholder={t(key("layers_search_placeholder"))}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      <ul className="rp-layerlist" aria-label={t(key("layers_list"))}>
        {shown.map(({ layer: l, index }) => {
          const isActive = l.id === active.id;
          const mask = session.masks.has(l.id);
          const tag = (TAGS as readonly string[]).includes(l.colorTag ?? "") ? l.colorTag : undefined;
          return (
            <li
              key={l.id}
              className={`rp-layer${isActive ? " is-active" : ""}${!l.visible ? " is-hidden" : ""}${overId === l.id && dragId !== l.id ? " is-over" : ""}${dragId === l.id ? " is-dragging" : ""}`}
              draggable={editing !== l.id}
              onDragStart={(e) => {
                setDragId(l.id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", l.id);
              }}
              onDragOver={(e) => {
                if (!dragId) return;
                e.preventDefault();
                setOverId(l.id);
              }}
              onDragLeave={() => setOverId((o) => (o === l.id ? null : o))}
              onDrop={(e) => {
                e.preventDefault();
                drop(l.id);
              }}
              onDragEnd={() => {
                setDragId(null);
                setOverId(null);
              }}
              onKeyDown={(e) => onRowKey(l.id, e)}
            >
              {editing === l.id ? (
                <input
                  className="rp-input rp-layer__edit"
                  autoFocus
                  aria-label={t(key("layer_rename"))}
                  defaultValue={l.name}
                  maxLength={200}
                  onFocus={(e) => {
                    cancelEdit.current = false;
                    e.currentTarget.select();
                  }}
                  onBlur={(e) => {
                    if (cancelEdit.current) {
                      cancelEdit.current = false;
                      return setEditing(null);
                    }
                    finishRename(l.id, e.currentTarget.value, false);
                  }}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") {
                      e.preventDefault();
                      const v = e.currentTarget.value;
                      cancelEdit.current = true; // le blur qui suit ne doit pas revalider
                      finishRename(l.id, v, true);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelEdit.current = true;
                      setEditing(null);
                      focusRow(l.id);
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="rp-layer__main"
                  ref={(el) => {
                    if (el) mainRefs.current.set(l.id, el);
                    else mainRefs.current.delete(l.id);
                  }}
                  tabIndex={l.id === tabStopId ? 0 : -1}
                  aria-current={isActive ? "true" : undefined}
                  title={kindLabel(l.kind)}
                  onClick={() => session.setActive(l.id)}
                  onDoubleClick={() => {
                    session.setActive(l.id);
                    setEditing(l.id);
                  }}
                >
                  <span className="rp-layer__thumb" data-tag={tag} aria-hidden="true">
                    {l.kind === "adjustment" ? <SlidersHorizontal size={12} /> : <ImageIcon size={12} />}
                  </span>
                  <span className="rp-layer__name">{l.name}</span>
                </button>
              )}
              {tag && (
                <span
                  className="rp-layer__badge"
                  role="img"
                  aria-label={t(key("layer_tag"), { tag: t(key(`tag_${tag}`)) })}
                  title={t(key(`tag_${tag}`))}
                >
                  <span className="rp-tagdot" data-tag={tag} style={{ margin: 0 }} />
                </span>
              )}
              {mask && (
                <span
                  className="rp-layer__badge"
                  role="img"
                  aria-label={t(key(l.maskEnabled === false ? "layer_mask_off" : "layer_mask_on"))}
                  title={t(key(l.maskEnabled === false ? "layer_mask_off" : "layer_mask_on"))}
                  style={l.maskEnabled === false ? { opacity: 0.5 } : undefined}
                >
                  <VenetianMask size={13} />
                </span>
              )}
              {l.clipped && index > 0 && (
                <span
                  className="rp-layer__badge"
                  role="img"
                  aria-label={t(key("layer_clipped"))}
                  title={t(key("layer_clipped"))}
                >
                  <Link2 size={13} />
                </span>
              )}
              <button
                type="button"
                className="rp-ib"
                aria-label={t(key(l.visible ? "layer_hide" : "layer_show"), { name: l.name })}
                onClick={() => run(() => session.updateLayer(l.id, { visible: !l.visible }, t(key("hist_visibility"))))}
              >
                {l.visible ? <Eye size={14} /> : <EyeOff size={14} />}
              </button>
              <button
                type="button"
                className="rp-ib"
                aria-label={t(key(l.locked ? "layer_unlock" : "layer_lock"), { name: l.name })}
                onClick={() => run(() => session.updateLayer(l.id, { locked: !l.locked }, t(key("hist_lock"))))}
              >
                {l.locked ? <Lock size={14} /> : <Unlock size={14} />}
              </button>
            </li>
          );
        })}
      </ul>
      {q && shown.length === 0 && <p className="rp-hint">{t(key("layers_no_match"))}</p>}
      <p className="rp-hint" aria-live="polite">
        {tn("raster.panels.layer_count" as PluralKey, layers.length, { n: layers.length })}
      </p>

      <div className="rp-field">
        <label htmlFor={`${uid}-opacity`}>{t(key("opacity"))}</label>
        <input
          id={`${uid}-opacity`}
          type="range"
          min={0}
          max={100}
          step={1}
          value={opacityValue}
          onChange={(e) => {
            const v = { id: active.id, v: Number(e.target.value) };
            liveRef.current = v;
            setLiveOpacity(v);
          }}
          onPointerUp={commitOpacity}
          onKeyUp={commitOpacity}
          onBlur={commitOpacity}
        />
        <output htmlFor={`${uid}-opacity`}>{opacityValue} %</output>
      </div>
      <div className="rp-field">
        <label htmlFor={`${uid}-blend`}>{t(key("blend"))}</label>
        <select
          id={`${uid}-blend`}
          className="rp-select"
          value={active.blendMode}
          onChange={(e) => {
            const blendMode = e.target.value as RasterBlendMode;
            run(() => session.updateLayer(active.id, { blendMode }, t(key("hist_blend"))));
          }}
        >
          {RASTER_BLEND_MODES.map((m) => (
            <option key={m} value={m}>
              {t(key(`blend_${slug(m)}`))}
            </option>
          ))}
        </select>
      </div>

      <div className="rp-group" role="group" aria-label={t(key("mask_group"))}>
        <p className="rp-group__label" aria-hidden="true">
          {t(key("mask_group"))}
        </p>
        {!hasMask ? (
          <>
            <button type="button" className="rp-btn" onClick={() => run(() => void session.addMask(active.id))}>
              {t(key("mask_add"))}
            </button>
            <button
              type="button"
              className="rp-btn"
              disabled={!session.selection}
              onClick={() => run(() => void session.addMask(active.id, true))}
            >
              {t(key("mask_add_selection"))}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="rp-btn"
              aria-pressed={maskOn}
              onClick={() =>
                run(() =>
                  session.updateLayer(
                    active.id,
                    { maskEnabled: !maskOn },
                    t(key(maskOn ? "hist_mask_disabled" : "hist_mask_enabled")),
                  ),
                )
              }
            >
              {t(key("mask_enabled"))}
            </button>
            <button
              type="button"
              className="rp-btn"
              disabled={active.kind !== "raster"}
              onClick={() => run(() => session.applyMask(active.id))}
            >
              {t(key("mask_apply"))}
            </button>
            <button type="button" className="rp-btn" onClick={() => run(() => session.removeMask(active.id))}>
              {t(key("mask_delete"))}
            </button>
          </>
        )}
      </div>
      <div className="rp-group" role="group" aria-label={t(key("edit_target"))}>
        <button
          type="button"
          className="rp-btn"
          aria-pressed={editTarget === "layer"}
          onClick={() => setEditTarget("layer")}
        >
          {t(key("edit_layer"))}
        </button>
        <button
          type="button"
          className="rp-btn"
          aria-pressed={editTarget === "mask"}
          disabled={!hasMask}
          onClick={() => setEditTarget("mask")}
        >
          {t(key("edit_mask"))}
        </button>
      </div>
    </section>
  );
}

interface IconBtnProps {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  haspopup?: boolean;
  children: React.ReactNode;
}

function IconBtnImpl(
  { label, onClick, disabled, pressed, expanded, haspopup, children }: IconBtnProps,
  ref: React.Ref<HTMLButtonElement>,
) {
  return (
    <button
      ref={ref}
      type="button"
      className="rp-ib"
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-haspopup={haspopup ? "menu" : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
const IconBtn = forwardRef(IconBtnImpl);
