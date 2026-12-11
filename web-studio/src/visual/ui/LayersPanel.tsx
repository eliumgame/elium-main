/**
 * Panneau de calques : arbre (groupes repliables), visibilité, verrouillage, renommage au double-clic,
 * réordonnancement par glisser-déposer ou Alt+↑/↓, actions de pile. Dernier calque du modèle = premier plan,
 * affiché en haut de la liste.
 */
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Group,
  Lock,
  Unlock,
  Trash2,
  Ungroup,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { VisualDoc, VisualPage } from "../model/doc";
import type { VisualNode } from "../model/nodes";
import {
  duplicateNodes,
  groupNodes,
  moveLayerTo,
  patchNodes,
  removeNodes,
  reorderNodes,
  ungroupNodes,
  type ZMove,
} from "../model/ops";
import { IconButton } from "./fields";

interface Row {
  node: VisualNode;
  depth: number;
  /** Pour un groupe : ids des membres. */
  members?: string[];
}

/** Lignes affichées, de l'avant-plan vers l'arrière-plan ; un groupe apparaît à la place de son membre le plus haut. */
export function layerRows(layers: VisualNode[]): Row[] {
  const groups = new Map(layers.filter((n) => n.type === "group").map((g) => [g.id, g]));
  const out: Row[] = [];
  const seen = new Set<string>();
  for (let i = layers.length - 1; i >= 0; i--) {
    const n = layers[i]!;
    if (n.type === "group") continue;
    if (n.groupId && groups.has(n.groupId)) {
      if (seen.has(n.groupId)) continue;
      seen.add(n.groupId);
      const g = groups.get(n.groupId)!;
      const members = layers.filter((m) => m.groupId === g.id);
      out.push({ node: g, depth: 0, members: members.map((m) => m.id) });
      if (!(g.type === "group" && g.collapsed))
        for (let j = members.length - 1; j >= 0; j--) out.push({ node: members[j]!, depth: 1 });
      continue;
    }
    out.push({ node: n, depth: 0 });
  }
  return out;
}

export default function LayersPanel({
  page,
  selection,
  onSelect,
  applyDoc,
  onRename,
}: {
  page: VisualPage;
  selection: string[];
  onSelect: (ids: string[]) => void;
  applyDoc: (fn: (d: VisualDoc) => VisualDoc) => void;
  onRename?: (id: string, name: string) => void;
}) {
  const { t } = useI18n();
  const rows = useMemo(() => layerRows(page.layers), [page.layers]);
  const [editing, setEditing] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const real = selection.filter((id) => page.layers.some((n) => n.id === id && n.type !== "group"));
  const selSet = new Set(selection);
  const hasGroup = real.some((id) => page.layers.find((n) => n.id === id)?.groupId);
  const z = (m: ZMove) => applyDoc((d) => reorderNodes(d, page.id, real, m));

  const rowSelected = (r: Row) => (r.members ? r.members.every((m) => selSet.has(m)) : selSet.has(r.node.id));
  const click = (r: Row, e: React.MouseEvent) => {
    const ids = r.members ?? [r.node.id];
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      const all = ids.every((i) => selSet.has(i));
      onSelect(all ? selection.filter((s) => !ids.includes(s)) : [...new Set([...selection, ...ids])]);
    } else onSelect(ids);
  };
  const patchRow = (r: Row, patch: Partial<VisualNode>) => {
    const ids = r.members ? [r.node.id, ...r.members] : [r.node.id];
    applyDoc((d) => patchNodes(d, page.id, Object.fromEntries(ids.map((id) => [id, patch]))));
  };

  const onKey = (r: Row, e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      click(r, e as unknown as React.MouseEvent);
    } else if (e.key === "F2") setEditing(r.node.id);
    else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && e.altKey) {
      e.preventDefault();
      applyDoc((d) => reorderNodes(d, page.id, r.members ?? [r.node.id], e.key === "ArrowUp" ? "forward" : "backward"));
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const items = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
      const i = items.indexOf(e.currentTarget as HTMLElement);
      items[i + (e.key === "ArrowUp" ? -1 : 1)]?.focus();
    }
  };

  const drop = (target: Row) => {
    if (!dragId || dragId === target.node.id) return;
    const idx = page.layers.findIndex(
      (n) => n.id === (target.members ? target.members[target.members.length - 1]! : target.node.id),
    );
    if (idx >= 0) applyDoc((d) => moveLayerTo(d, page.id, dragId, idx));
  };

  return (
    <div className="vs-layers">
      <div className="vs-tools" role="toolbar" aria-label={t("visual.panel.layers")}>
        <IconButton label={t("visual.layers.front")} disabled={!real.length} onClick={() => z("front")}>
          <ArrowUpToLine size={15} />
        </IconButton>
        <IconButton label={t("visual.layers.forward")} disabled={!real.length} onClick={() => z("forward")}>
          <ArrowUp size={15} />
        </IconButton>
        <IconButton label={t("visual.layers.backward")} disabled={!real.length} onClick={() => z("backward")}>
          <ArrowDown size={15} />
        </IconButton>
        <IconButton label={t("visual.layers.back")} disabled={!real.length} onClick={() => z("back")}>
          <ArrowDownToLine size={15} />
        </IconButton>
        <IconButton
          label={t("visual.layers.group")}
          shortcut="Ctrl+G"
          disabled={real.length < 2}
          onClick={() => applyDoc((d) => groupNodes(d, page.id, real).doc)}
        >
          <Group size={15} />
        </IconButton>
        <IconButton
          label={t("visual.layers.ungroup")}
          shortcut="Ctrl+Shift+G"
          disabled={!hasGroup}
          onClick={() =>
            applyDoc((d) =>
              ungroupNodes(d, page.id, [
                ...new Set(
                  real.map((id) => page.layers.find((n) => n.id === id)?.groupId).filter((g): g is string => !!g),
                ),
              ]),
            )
          }
        >
          <Ungroup size={15} />
        </IconButton>
        <IconButton
          label={t("visual.layers.duplicate")}
          shortcut="Ctrl+D"
          disabled={!real.length}
          onClick={() => applyDoc((d) => duplicateNodes(d, page.id, real).doc)}
        >
          <Copy size={15} />
        </IconButton>
        <IconButton
          label={t("visual.layers.delete")}
          shortcut="Suppr"
          disabled={!real.length}
          onClick={() => (applyDoc((d) => removeNodes(d, page.id, real)), onSelect([]))}
        >
          <Trash2 size={15} />
        </IconButton>
      </div>
      {rows.length === 0 ? (
        <p className="vs-hint">{t("visual.layers.empty")}</p>
      ) : (
        <ul
          className="vs-layerlist"
          ref={listRef}
          aria-label={t("visual.panel.layers")}
          title={t("visual.layers.drag_hint")}
        >
          {rows.map((r) => {
            const n = r.node;
            const isGroup = n.type === "group";
            const sel = rowSelected(r);
            return (
              <li
                key={n.id}
                data-row
                tabIndex={0}
                role="option"
                aria-selected={sel}
                className={`vs-layer${sel ? " is-sel" : ""}${overId === n.id ? " is-over" : ""}${!n.visible ? " is-hidden" : ""}`}
                style={{ paddingLeft: 8 + r.depth * 16 }}
                draggable
                onDragStart={(e) => {
                  setDragId(r.members ? r.members[0]! : n.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setOverId(n.id);
                }}
                onDragLeave={() => setOverId((o) => (o === n.id ? null : o))}
                onDrop={(e) => {
                  e.preventDefault();
                  drop(r);
                  setDragId(null);
                  setOverId(null);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setOverId(null);
                }}
                onClick={(e) => click(r, e)}
                onDoubleClick={() => setEditing(n.id)}
                onKeyDown={(e) => e.target === e.currentTarget && onKey(r, e)}
              >
                {isGroup ? (
                  <button
                    type="button"
                    className="vs-layer__twist"
                    aria-label={t(
                      n.type === "group" && n.collapsed ? "visual.layers.expand" : "visual.layers.collapse",
                    )}
                    onClick={(e) => {
                      e.stopPropagation();
                      applyDoc((d) =>
                        patchNodes(d, page.id, {
                          [n.id]: { collapsed: !(n.type === "group" && n.collapsed) } as Partial<VisualNode>,
                        }),
                      );
                    }}
                  >
                    {n.type === "group" && n.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  </button>
                ) : (
                  <span className="vs-layer__twist" />
                )}
                {editing === n.id ? (
                  <input
                    className="vs-layer__edit"
                    autoFocus
                    aria-label={t("visual.layers.rename")}
                    defaultValue={n.name}
                    onClick={(e) => e.stopPropagation()}
                    onBlur={(e) => {
                      const name = e.target.value.trim();
                      setEditing(null);
                      if (name && name !== n.name) {
                        if (onRename) onRename(n.id, name);
                        else patchRow(r, { name });
                      }
                    }}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") setEditing(null);
                    }}
                  />
                ) : (
                  <span className="vs-layer__name">
                    <span className="vs-layer__type">{t(`visual.type.${n.type}` as never)}</span> {n.name}
                  </span>
                )}
                <button
                  type="button"
                  className="vs-layer__btn"
                  aria-label={t(n.visible ? "visual.layers.hide" : "visual.layers.show", { name: n.name })}
                  aria-pressed={!n.visible}
                  onClick={(e) => (e.stopPropagation(), patchRow(r, { visible: !n.visible }))}
                >
                  {n.visible ? <Eye size={14} /> : <EyeOff size={14} />}
                </button>
                <button
                  type="button"
                  className="vs-layer__btn"
                  aria-label={t(n.locked ? "visual.layers.unlock" : "visual.layers.lock", { name: n.name })}
                  aria-pressed={n.locked}
                  onClick={(e) => (e.stopPropagation(), patchRow(r, { locked: !n.locked }))}
                >
                  {n.locked ? <Lock size={14} /> : <Unlock size={14} />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
