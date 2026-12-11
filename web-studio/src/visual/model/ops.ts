/**
 * Elium Studio — opérations pures et immuables sur le document (tout ce que fait l'interface passe ici,
 * ce qui les rend testables sans DOM et compatibles avec `useUndoable`, dont l'historique est fait
 * d'états immuables partageant leur structure : un geste = un seul pas d'historique).
 */
import { alignRects, distributeRects, unionRect, type AlignMode, type Rect } from "../../canvas-kit/geometry";
import { cloneNodes, expandGroups } from "../../canvas-kit/selection";
import { newGroup, newId, createPage, type VisualDoc, type VisualPage } from "./doc";
import type { GroupNode, VisualNode } from "./nodes";

// --- Pages ---------------------------------------------------------------------------------------

export function mapPage(doc: VisualDoc, pageId: string, fn: (p: VisualPage) => VisualPage): VisualDoc {
  let changed = false;
  const pages = doc.pages.map((p) => {
    if (p.id !== pageId) return p;
    const next = fn(p);
    if (next !== p) changed = true;
    return next;
  });
  return changed ? { ...doc, pages } : doc;
}

export function addPage(doc: VisualDoc, afterId?: string, name?: string): { doc: VisualDoc; pageId: string } {
  const page = createPage(name ?? `Page ${doc.pages.length + 1}`);
  const at = afterId ? doc.pages.findIndex((p) => p.id === afterId) + 1 : doc.pages.length;
  const pages = [...doc.pages.slice(0, at), page, ...doc.pages.slice(at)];
  return { doc: { ...doc, pages }, pageId: page.id };
}

/** Copie d'une page : ids de nœuds neufs, groupes remappés. */
export function duplicatePage(doc: VisualDoc, pageId: string): { doc: VisualDoc; pageId: string } {
  const i = doc.pages.findIndex((p) => p.id === pageId);
  if (i < 0) return { doc, pageId };
  const src = doc.pages[i]!;
  const idMap = new Map<string, string>();
  const layers = src.layers.map((n) => {
    const id = newId();
    idMap.set(n.id, id);
    return { ...n, id } as VisualNode;
  });
  for (const n of layers) if (n.groupId) n.groupId = idMap.get(n.groupId) ?? n.groupId;
  const copy: VisualPage = { ...src, id: newId("p"), name: `${src.name} (copie)`, layers };
  return { doc: { ...doc, pages: [...doc.pages.slice(0, i + 1), copy, ...doc.pages.slice(i + 1)] }, pageId: copy.id };
}

/** Supprime une page ; un document garde toujours au moins une page. */
export function removePage(doc: VisualDoc, pageId: string): VisualDoc {
  if (doc.pages.length <= 1) return doc;
  return { ...doc, pages: doc.pages.filter((p) => p.id !== pageId) };
}

export function movePage(doc: VisualDoc, pageId: string, toIndex: number): VisualDoc {
  const from = doc.pages.findIndex((p) => p.id === pageId);
  if (from < 0) return doc;
  const to = Math.max(0, Math.min(doc.pages.length - 1, toIndex));
  if (from === to) return doc;
  const pages = doc.pages.slice();
  const [p] = pages.splice(from, 1);
  pages.splice(to, 0, p!);
  return { ...doc, pages };
}

export const renamePage = (doc: VisualDoc, pageId: string, name: string): VisualDoc =>
  mapPage(doc, pageId, (p) => (p.name === name ? p : { ...p, name }));

// --- Nœuds ---------------------------------------------------------------------------------------

export const nodesOf = (doc: VisualDoc, pageId: string) => doc.pages.find((p) => p.id === pageId)?.layers ?? [];

/** Fusionne un patch dans chaque nœud désigné (même objet si rien ne change). */
export function patchNodes(doc: VisualDoc, pageId: string, patches: Record<string, Partial<VisualNode>>): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    let changed = false;
    const layers = p.layers.map((n) => {
      const patch = patches[n.id];
      if (!patch) return n;
      const next = { ...n, ...patch } as VisualNode;
      if (
        Object.keys(patch).every((k) =>
          Object.is((n as unknown as Record<string, unknown>)[k], (patch as Record<string, unknown>)[k]),
        )
      )
        return n;
      changed = true;
      return next;
    });
    return changed ? { ...p, layers } : p;
  });
}

export function addNodes(doc: VisualDoc, pageId: string, nodes: VisualNode[]): VisualDoc {
  if (!nodes.length) return doc;
  return mapPage(doc, pageId, (p) => ({ ...p, layers: [...p.layers, ...nodes] }));
}

/** Supprime des nœuds (groupes compris : supprimer un groupe supprime ses membres ; un groupe vidé disparaît). */
export function removeNodes(doc: VisualDoc, pageId: string, ids: string[]): VisualDoc {
  const kill = new Set(ids);
  return mapPage(doc, pageId, (p) => {
    for (const n of p.layers)
      if (n.type === "group" && kill.has(n.id)) for (const m of p.layers) if (m.groupId === n.id) kill.add(m.id);
    let layers = p.layers.filter((n) => !kill.has(n.id));
    // Un groupe sans membre n'a plus lieu d'être.
    const alive = new Set(layers.map((n) => n.groupId).filter(Boolean));
    layers = layers.filter((n) => n.type !== "group" || alive.has(n.id));
    return layers.length === p.layers.length ? p : { ...p, layers };
  });
}

export type ZMove = "front" | "back" | "forward" | "backward";

/** Changement d'ordre d'empilement d'une sélection (groupes entiers). */
export function reorderNodes(doc: VisualDoc, pageId: string, ids: string[], move: ZMove): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    const sel = new Set(expandGroups(p.layers, ids));
    const picked = p.layers.filter((n) => sel.has(n.id));
    if (!picked.length) return p;
    const rest = p.layers.filter((n) => !sel.has(n.id));
    let layers: VisualNode[];
    if (move === "front") layers = [...rest, ...picked];
    else if (move === "back") layers = [...picked, ...rest];
    else {
      layers = p.layers.slice();
      const dir = move === "forward" ? 1 : -1;
      const order = dir === 1 ? [...layers.keys()].reverse() : [...layers.keys()];
      for (const i of order) {
        if (!sel.has(layers[i]!.id)) continue;
        const j = i + dir;
        if (j < 0 || j >= layers.length || sel.has(layers[j]!.id)) continue;
        [layers[i], layers[j]] = [layers[j]!, layers[i]!];
      }
    }
    return layers.every((n, i) => n === p.layers[i]) ? p : { ...p, layers };
  });
}

/** Déplace un calque à une position précise (glisser-déposer du panneau des calques). */
export function moveLayerTo(doc: VisualDoc, pageId: string, id: string, toIndex: number): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    const from = p.layers.findIndex((n) => n.id === id);
    if (from < 0) return p;
    const to = Math.max(0, Math.min(p.layers.length - 1, toIndex));
    if (from === to) return p;
    const layers = p.layers.slice();
    const [n] = layers.splice(from, 1);
    layers.splice(to, 0, n!);
    return { ...p, layers };
  });
}

/** Déplacement d'une sélection (les groupes se déplacent d'un bloc). */
export function moveNodes(doc: VisualDoc, pageId: string, ids: string[], dx: number, dy: number): VisualDoc {
  if (!dx && !dy) return doc;
  return mapPage(doc, pageId, (p) => {
    const sel = new Set(expandGroups(p.layers, ids));
    return {
      ...p,
      layers: p.layers.map((n) => (sel.has(n.id) && !n.locked ? { ...n, x: n.x + dx, y: n.y + dy } : n)),
    };
  });
}

/** Met à l'échelle un ensemble de nœuds d'une boîte `from` vers une boîte `to` (poignées d'une multi-sélection). */
export function scaleNodes(doc: VisualDoc, pageId: string, ids: string[], from: Rect, to: Rect): VisualDoc {
  if (from.w <= 0 || from.h <= 0) return doc;
  const sx = to.w / from.w;
  const sy = to.h / from.h;
  return mapPage(doc, pageId, (p) => {
    const sel = new Set(expandGroups(p.layers, ids));
    return {
      ...p,
      layers: p.layers.map((n) =>
        sel.has(n.id) && !n.locked
          ? {
              ...n,
              x: to.x + (n.x - from.x) * sx,
              y: to.y + (n.y - from.y) * sy,
              w: Math.max(1, n.w * sx),
              h: Math.max(1, n.h * sy),
            }
          : n,
      ),
    };
  });
}

/** Regroupe : crée un GroupNode et le référence dans `groupId` des membres (groupes existants imbriqués non supportés : aplatis). */
export function groupNodes(doc: VisualDoc, pageId: string, ids: string[]): { doc: VisualDoc; groupId?: string } {
  const page = doc.pages.find((p) => p.id === pageId);
  if (!page) return { doc };
  const sel = new Set(expandGroups(page.layers, ids));
  const members = page.layers.filter((n) => sel.has(n.id) && n.type !== "group" && !n.locked);
  if (members.length < 2) return { doc };
  const group: GroupNode = newGroup(members);
  const memberIds = new Set(members.map((m) => m.id));
  const oldGroups = new Set(members.map((m) => m.groupId).filter((g): g is string => !!g));
  const layers: VisualNode[] = [];
  for (const n of page.layers) {
    if (n.type === "group" && oldGroups.has(n.id)) continue; // ancien groupe fondu dans le nouveau
    layers.push(memberIds.has(n.id) ? ({ ...n, groupId: group.id } as VisualNode) : n);
  }
  layers.push(group);
  return { doc: mapPage(doc, pageId, (p) => ({ ...p, layers })), groupId: group.id };
}

export function ungroupNodes(doc: VisualDoc, pageId: string, groupIds: string[]): VisualDoc {
  const gone = new Set(groupIds);
  return mapPage(doc, pageId, (p) => {
    if (!p.layers.some((n) => n.type === "group" && gone.has(n.id))) return p;
    const layers = p.layers
      .filter((n) => !(n.type === "group" && gone.has(n.id)))
      .map((n) => {
        if (!n.groupId || !gone.has(n.groupId)) return n;
        const { groupId: _g, ...rest } = n;
        void _g;
        return rest as VisualNode;
      });
    return { ...p, layers };
  });
}

/** Recalcule la boîte englobante des groupes (après déplacement/redimensionnement de membres). */
export function refreshGroups(doc: VisualDoc, pageId: string): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    let changed = false;
    const layers = p.layers.map((n) => {
      if (n.type !== "group") return n;
      const members = p.layers.filter((m) => m.groupId === n.id);
      const box = unionRect(members);
      if (!box) return n;
      if (box.x === n.x && box.y === n.y && box.w === n.w && box.h === n.h) return n;
      changed = true;
      return { ...n, ...box };
    });
    return changed ? { ...p, layers } : p;
  });
}

/** Duplication : ids neufs, groupes remappés (le GroupNode est dupliqué avec ses membres). Renvoie les ids créés. */
export function duplicateNodes(
  doc: VisualDoc,
  pageId: string,
  ids: string[],
  dx = 20,
  dy = 20,
): { doc: VisualDoc; ids: string[] } {
  const page = doc.pages.find((p) => p.id === pageId);
  if (!page) return { doc, ids: [] };
  const sel = new Set(expandGroups(page.layers, ids));
  const src = page.layers.filter((n) => sel.has(n.id) && n.type !== "group");
  if (!src.length) return { doc, ids: [] };
  const groupRecords = new Map(page.layers.filter((n) => n.type === "group").map((g) => [g.id, g]));
  const clones = cloneNodes(src, () => newId(), dx, dy);
  // clones[i].groupId est un NOUVEL id de groupe : crée l'enregistrement correspondant.
  const extra: VisualNode[] = [];
  const done = new Set<string>();
  src.forEach((orig, i) => {
    const gid = clones[i]!.groupId;
    if (!gid || !orig.groupId || done.has(gid)) return;
    done.add(gid);
    const rec = groupRecords.get(orig.groupId);
    extra.push({ ...(rec ?? newGroup(src)), id: gid, x: (rec?.x ?? 0) + dx, y: (rec?.y ?? 0) + dy } as VisualNode);
  });
  const all = [...clones, ...extra];
  return { doc: addNodes(doc, pageId, all), ids: clones.map((c) => c.id) };
}

export function flipNodes(doc: VisualDoc, pageId: string, ids: string[], axis: "x" | "y"): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    const sel = new Set(expandGroups(p.layers, ids));
    const targets = p.layers.filter((n) => sel.has(n.id) && n.type !== "group");
    const box = unionRect(targets);
    if (!box) return p;
    return {
      ...p,
      layers: p.layers.map((n) => {
        if (!sel.has(n.id) || n.type === "group" || n.locked) return n;
        // Miroir de la position par rapport au centre de la sélection ; rotation inversée.
        const next: VisualNode =
          axis === "x"
            ? { ...n, x: box.x + box.w - (n.x - box.x) - n.w, flipX: !n.flipX, rotation: -n.rotation }
            : { ...n, y: box.y + box.h - (n.y - box.y) - n.h, flipY: !n.flipY, rotation: -n.rotation };
        return next;
      }),
    };
  });
}

/** Alignement ; sur la page si un seul objet est sélectionné (ou si `frame` est donné). */
export function alignNodes(doc: VisualDoc, pageId: string, ids: string[], mode: AlignMode, frame?: Rect): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    const targets = p.layers.filter((n) => ids.includes(n.id) && n.type !== "group" && !n.locked);
    if (!targets.length) return p;
    const out = alignRects(targets, mode, targets.length === 1 ? frame : undefined);
    const pos = new Map(targets.map((n, i) => [n.id, out[i]!]));
    return {
      ...p,
      layers: p.layers.map((n) => (pos.has(n.id) ? { ...n, x: pos.get(n.id)!.x, y: pos.get(n.id)!.y } : n)),
    };
  });
}

export function distributeNodes(doc: VisualDoc, pageId: string, ids: string[], axis: "x" | "y"): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    const targets = p.layers.filter((n) => ids.includes(n.id) && n.type !== "group" && !n.locked);
    if (targets.length < 3) return p;
    const out = distributeRects(targets, axis);
    const pos = new Map(targets.map((n, i) => [n.id, out[i]!]));
    return {
      ...p,
      layers: p.layers.map((n) => (pos.has(n.id) ? { ...n, x: pos.get(n.id)!.x, y: pos.get(n.id)!.y } : n)),
    };
  });
}

/** Même taille : tous les objets prennent la taille du premier de la sélection (ordre d'empilement). */
export function matchSize(doc: VisualDoc, pageId: string, ids: string[], dim: "w" | "h" | "both"): VisualDoc {
  return mapPage(doc, pageId, (p) => {
    const targets = p.layers.filter((n) => ids.includes(n.id) && n.type !== "group" && !n.locked);
    const ref = targets[0];
    if (!ref || targets.length < 2) return p;
    return {
      ...p,
      layers: p.layers.map((n) =>
        targets.includes(n) && n !== ref
          ? { ...n, ...(dim !== "h" ? { w: ref.w } : {}), ...(dim !== "w" ? { h: ref.h } : {}) }
          : n,
      ),
    };
  });
}

// --- Assets --------------------------------------------------------------------------------------

import type { AssetRef } from "./assets";

export function addAsset(doc: VisualDoc, asset: AssetRef): VisualDoc {
  return doc.assets.some((a) => a.id === asset.id) ? doc : { ...doc, assets: [...doc.assets, asset] };
}

/** Retire des `assets` ceux qu'aucun nœud ne référence plus (le magasin fait le ramasse-miettes des octets). */
export function pruneAssets(doc: VisualDoc, used: Set<string>): VisualDoc {
  const assets = doc.assets.filter((a) => used.has(a.id));
  return assets.length === doc.assets.length ? doc : { ...doc, assets };
}
