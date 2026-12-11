// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isVisualPristine, shouldPersistVisual, useVisualStore } from "../src/visual/useVisualStore";
import { addNodes } from "../src/visual/model/ops";
import { createVisualDoc, newRect, newText } from "../src/visual/model/doc";
import { loadVisual, readRecovery, saveVisual, writeRecovery } from "../src/visual/visual-store";
import type { VaultSecret } from "../src/crypto/local-vault";

const SECRET: VaultSecret = { password: "coffre-local-solide-1" };
const withText = (txt: string) => {
  const d = createVisualDoc();
  return addNodes(d, d.pages[0]!.id, [newText(10, 10, 200, 40, `<p>${txt}</p>`)]);
};

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("décision d'écriture (anti-écrasement)", () => {
  const ok = { loaded: true, loadError: false, pendingRecovery: false, isNew: false, savedOnce: true, pristine: false };
  it("n'écrit jamais tant que le chargement n'est pas fini, en erreur, ou qu'une reprise attend un choix", () => {
    expect(shouldPersistVisual(ok)).toBe(true);
    expect(shouldPersistVisual({ ...ok, loaded: false })).toBe(false);
    expect(shouldPersistVisual({ ...ok, loadError: true })).toBe(false);
    expect(shouldPersistVisual({ ...ok, pendingRecovery: true })).toBe(false);
  });
  it("un visuel neuf resté vierge n'est pas créé ; dès qu'il a du contenu ou une première sauvegarde, il l'est", () => {
    expect(shouldPersistVisual({ ...ok, isNew: true, savedOnce: false, pristine: true })).toBe(false);
    expect(shouldPersistVisual({ ...ok, isNew: true, savedOnce: false, pristine: false })).toBe(true);
    expect(shouldPersistVisual({ ...ok, isNew: true, savedOnce: true, pristine: true })).toBe(true);
  });
  it("« vierge » = une page, aucun calque, aucune image", () => {
    expect(isVisualPristine(createVisualDoc())).toBe(true);
    expect(isVisualPristine(withText("x"))).toBe(false);
  });
});

describe("useVisualStore — reprise, historique, coffre", () => {
  it("fermeture inattendue : la copie de reprise plus récente est proposée, Restaurer l'applique en UN pas d'historique", async () => {
    const saved = withText("version enregistrée");
    await saveVisual("v1", saved, undefined, "2026-01-01T10:00:00.000Z");
    const newer = withText("version non enregistrée");
    await writeRecovery("v1", newer, undefined, "2026-01-01T10:05:00.000Z");

    const { result } = renderHook(() => useVisualStore({ persist: { id: "v1" }, commitEvery: 0 }));
    await waitFor(() => expect(result.current.recovery).toBeDefined());
    expect(JSON.stringify(result.current.doc)).toContain("version enregistrée");
    // Tant que l'utilisateur n'a pas choisi, rien ne s'écrit : flush est un no-op.
    expect(await result.current.flush()).toBeUndefined();

    act(() => result.current.restoreRecovery());
    expect(result.current.recovery).toBeUndefined();
    expect(JSON.stringify(result.current.doc)).toContain("version non enregistrée");
    act(() => result.current.undo());
    expect(JSON.stringify(result.current.doc)).toContain("version enregistrée");
  });

  it("Ignorer efface la copie de reprise sans toucher au document enregistré", async () => {
    await saveVisual("v2", withText("enregistré"), undefined, "2026-01-01T10:00:00.000Z");
    await writeRecovery("v2", withText("brouillon"), undefined, "2026-01-01T10:05:00.000Z");
    const { result } = renderHook(() => useVisualStore({ persist: { id: "v2" }, commitEvery: 0 }));
    await waitFor(() => expect(result.current.recovery).toBeDefined());
    act(() => result.current.ignoreRecovery());
    await waitFor(async () => expect(await readRecovery("v2", undefined)).toBeUndefined());
    expect(JSON.stringify(await loadVisual("v2"))).toContain("enregistré");
  });

  it("autosave débouncé : la reprise est écrite après le délai, le document seulement au flush", async () => {
    await saveVisual("v3", createVisualDoc(), undefined, "2026-01-01T10:00:00.000Z");
    const { result } = renderHook(() => useVisualStore({ persist: { id: "v3" }, recoveryDelay: 20, commitEvery: 0 }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.set((d) => addNodes(d, d.pages[0]!.id, [newRect(0, 0, 50, 50)])));
    expect(result.current.dirty).toBe(true);
    await waitFor(async () => expect(await readRecovery("v3", "2026-01-01T09:00:00.000Z")).toBeDefined());
    expect((await loadVisual("v3"))!.pages[0]!.layers).toHaveLength(0); // pas encore enregistré
    await act(async () => void (await result.current.flush()));
    expect((await loadVisual("v3"))!.pages[0]!.layers).toHaveLength(1);
    expect(result.current.saveState).toBe("saved");
    expect(await readRecovery("v3", "2026-01-01T09:00:00.000Z")).toBeUndefined(); // reprise purgée
  });

  it("un visuel neuf resté vierge n'est jamais écrit", async () => {
    const { result } = renderHook(() => useVisualStore({ persist: { id: "neuf", isNew: true }, commitEvery: 0 }));
    await act(async () => void (await result.current.flush()));
    expect(await loadVisual("neuf")).toBeUndefined();
  });

  it("historique : 100 pas au maximum, un geste coalescé (checkpoint + setQuiet) = 1 pas", () => {
    const { result } = renderHook(() => useVisualStore({}));
    for (let i = 0; i < 130; i++)
      act(() => result.current.set((d) => addNodes(d, d.pages[0]!.id, [newRect(i, 0, 10, 10)])));
    let steps = 0;
    while (result.current.canUndo) {
      act(() => result.current.undo());
      steps++;
    }
    expect(steps).toBe(100);
    expect(result.current.doc.pages[0]!.layers).toHaveLength(30); // 130 ajouts − 100 annulés

    const g = renderHook(() => useVisualStore({}));
    act(() => g.result.current.set((d) => addNodes(d, d.pages[0]!.id, [newRect(0, 0, 10, 10)])));
    const id = g.result.current.doc.pages[0]!.layers[0]!.id;
    act(() => g.result.current.checkpoint());
    for (let x = 1; x <= 40; x++)
      act(() =>
        g.result.current.setQuiet((d) => ({
          ...d,
          pages: d.pages.map((p) => ({ ...p, layers: p.layers.map((n) => (n.id === id ? { ...n, x } : n)) })),
        })),
      );
    expect(g.result.current.doc.pages[0]!.layers[0]!.x).toBe(40);
    act(() => g.result.current.undo());
    expect(g.result.current.doc.pages[0]!.layers[0]!.x).toBe(0); // un seul Ctrl+Z annule tout le glissement
    act(() => g.result.current.redo());
    expect(g.result.current.doc.pages[0]!.layers[0]!.x).toBe(40);
  });

  it("coffre fermé : loadError explicite, aucune écriture, le document chiffré reste intact", async () => {
    await saveVisual("sec", withText("confidentiel"), SECRET, "2026-01-01T10:00:00.000Z");
    const { result } = renderHook(() => useVisualStore({ persist: { id: "sec" }, commitEvery: 0 })); // sans secret
    await waitFor(() => expect(result.current.loadError).toBeTruthy());
    expect(result.current.loadError).toMatch(/chiffré/);
    act(() => result.current.set((d) => addNodes(d, d.pages[0]!.id, [newRect(0, 0, 10, 10)])));
    expect(await result.current.flush()).toBeUndefined();
    expect(JSON.stringify(await loadVisual("sec", SECRET))).toContain("confidentiel");
  });
});
