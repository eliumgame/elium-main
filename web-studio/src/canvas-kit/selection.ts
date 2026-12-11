/**
 * canvas-kit — sélection multiple, groupes, rectangle de sélection, clonage.
 * Génériques : fonctionnent pour tout objet portant { id, x, y, w, h, groupId? }.
 */
import { intersects, normalizeRect, type Rect } from "./geometry";

export interface KitNode extends Rect {
  id: string;
  groupId?: string;
}

/** Tous les ids qui se sélectionnent/déplacent avec `id` (son groupe entier, ou lui seul). */
export function unitIds<T extends KitNode>(nodes: T[], id: string): string[] {
  const n = nodes.find((e) => e.id === id);
  if (n?.groupId) return nodes.filter((e) => e.groupId === n.groupId).map((e) => e.id);
  return n ? [id] : [];
}

export function expandGroups<T extends KitNode>(nodes: T[], ids: string[]): string[] {
  const out = new Set<string>();
  for (const id of ids) for (const u of unitIds(nodes, id)) out.add(u);
  return [...out];
}

/**
 * Nouvelle sélection après un clic. `additive` (Maj/Ctrl) bascule l'unité cliquée ;
 * un clic simple sur un objet déjà sélectionné garde la multi-sélection (pour la déplacer d'un bloc).
 */
export function selectionAfterClick<T extends KitNode>(
  nodes: T[],
  current: string[],
  id: string,
  additive: boolean,
): string[] {
  const unit = unitIds(nodes, id);
  if (!additive) return current.includes(id) ? current : unit;
  const set = new Set(current);
  const allIn = unit.every((u) => set.has(u));
  for (const u of unit) {
    if (allIn) set.delete(u);
    else set.add(u);
  }
  return [...set];
}

/** Ids dont la boîte rencontre le rectangle de sélection. */
export function marqueeHits<T extends KitNode>(nodes: T[], rect: Rect): string[] {
  const norm = normalizeRect(rect);
  return nodes.filter((n) => intersects({ x: n.x, y: n.y, w: n.w, h: n.h }, norm)).map((n) => n.id);
}

/** Copie pour coller/dupliquer : ids neufs, décalage (dx,dy), groupes remappés. */
export function cloneNodes<T extends KitNode>(
  nodes: T[],
  mkId: () => string,
  dx: number,
  dy: number,
  place: (n: T, x: number, y: number) => { x: number; y: number } = (_n, x, y) => ({ x, y }),
): T[] {
  const groupMap = new Map<string, string>();
  return nodes.map((n) => {
    const pos = place(n, n.x + dx, n.y + dy);
    const clone: T = { ...n, id: mkId(), x: pos.x, y: pos.y };
    if (n.groupId) {
      if (!groupMap.has(n.groupId)) groupMap.set(n.groupId, mkId());
      clone.groupId = groupMap.get(n.groupId)!;
    }
    return clone;
  });
}
