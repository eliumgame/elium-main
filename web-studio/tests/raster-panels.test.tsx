// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RasterSession } from "../src/visual/raster/engine/session";
import { selectRect, selectionAt } from "../src/visual/raster/model/selection";
import { RasterHostContext, type RasterHost } from "../src/visual/raster/ui/host";
import RasterHistoryPanel from "../src/visual/raster/ui/RasterHistoryPanel";
import RasterLayersPanel from "../src/visual/raster/ui/RasterLayersPanel";
import RasterSelectionPanel from "../src/visual/raster/ui/RasterSelectionPanel";

afterEach(() => cleanup());

/** Hôte factice : une vraie session, `runJob` exécuté tout de suite, couleurs et cible d'édition en état local. */
function Harness({
  session,
  notify,
  openAdjust,
  children,
}: {
  session: RasterSession;
  notify: (m: string) => void;
  openAdjust?: RasterHost["openAdjust"];
  children: ReactNode;
}) {
  const [editTarget, setEditTarget] = useState<"layer" | "mask">("layer");
  const host: RasterHost = {
    session,
    notify,
    runJob: async (_label, fn) => fn({ signal: { aborted: false }, progress: () => undefined }),
    fg: [0, 0, 0],
    bg: [255, 255, 255],
    setFg: () => undefined,
    setBg: () => undefined,
    visibleRect: () => ({ x: 0, y: 0, w: session.doc.width, h: session.doc.height }),
    editTarget,
    setEditTarget,
    openAdjust: openAdjust ?? (() => undefined),
    persistNow: async () => undefined,
  };
  return <RasterHostContext.Provider value={host}>{children}</RasterHostContext.Provider>;
}

const mount = (
  ui: ReactNode,
  session = RasterSession.create({ width: 64, height: 64 }),
  extra: { openAdjust?: RasterHost["openAdjust"] } = {},
) => {
  const notify = vi.fn();
  render(
    <Harness session={session} notify={notify} {...extra}>
      {ui}
    </Harness>,
  );
  return { session, notify };
};
const btn = (name: string) => screen.getByRole("button", { name });

describe("panneau Calques", () => {
  it("ajoute puis supprime un calque (une entrée d'historique chacun) ; on ne supprime jamais le dernier", async () => {
    const { session } = mount(<RasterLayersPanel />);
    expect((btn("Supprimer le calque") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(btn("Nouveau calque"));
    expect(session.doc.layers).toHaveLength(2);
    expect(session.history.length).toBe(1);
    await waitFor(() =>
      expect(screen.getByText("Calque 2").closest("button")!.getAttribute("aria-current")).toBe("true"),
    );
    fireEvent.click(btn("Supprimer le calque"));
    expect(session.doc.layers).toHaveLength(1);
    expect(session.history.length).toBe(2);
    await waitFor(() => expect((btn("Supprimer le calque") as HTMLButtonElement).disabled).toBe(true));
  });

  it("renomme par double-clic : Entrée valide, un seul pas d'historique, Échap annule", async () => {
    const { session } = mount(<RasterLayersPanel />);
    const id = session.doc.layers[0]!.id;
    fireEvent.doubleClick(btn("Arrière-plan"));
    let input = screen.getByRole("textbox", { name: "Renommer le calque" });
    fireEvent.change(input, { target: { value: "Fond clair" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(session.layer(id)!.name).toBe("Fond clair");
    expect(session.history.length).toBe(1);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Renommer le calque" })).toBeNull());

    fireEvent.keyDown(btn("Fond clair"), { key: "F2" });
    input = screen.getByRole("textbox", { name: "Renommer le calque" });
    fireEvent.change(input, { target: { value: "Jamais" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(session.layer(id)!.name).toBe("Fond clair");
    expect(session.history.length).toBe(1);
  });

  it("bascule la visibilité et le verrou, libellés mis à jour", async () => {
    const { session } = mount(<RasterLayersPanel />);
    const id = session.doc.layers[0]!.id;
    fireEvent.click(btn("Masquer Arrière-plan"));
    expect(session.layer(id)!.visible).toBe(false);
    await waitFor(() => expect(btn("Afficher Arrière-plan")).toBeTruthy());
    fireEvent.click(btn("Verrouiller Arrière-plan"));
    expect(session.layer(id)!.locked).toBe(true);
    await waitFor(() => expect(btn("Déverrouiller Arrière-plan")).toBeTruthy());
    expect(session.history.length).toBe(2);
  });

  it("l'opacité est un état local pendant le geste puis UNE seule entrée d'historique au relâchement", async () => {
    const { session } = mount(<RasterLayersPanel />);
    const slider = screen.getByRole("slider", { name: "Opacité" });
    fireEvent.change(slider, { target: { value: "70" } });
    fireEvent.change(slider, { target: { value: "55" } });
    fireEvent.change(slider, { target: { value: "40" } });
    expect(session.history.length).toBe(0);
    expect(session.active.opacity).toBe(1);
    fireEvent.pointerUp(slider);
    expect(session.active.opacity).toBeCloseTo(0.4);
    expect(session.history.length).toBe(1);
    fireEvent.blur(slider); // pas de second pas
    expect(session.history.length).toBe(1);
    await waitFor(() => expect(screen.getByText("40 %")).toBeTruthy());
    // Le mode de fusion est une action ponctuelle.
    fireEvent.change(screen.getByRole("combobox", { name: "Mode de fusion" }), { target: { value: "multiply" } });
    expect(session.active.blendMode).toBe("multiply");
    expect(session.history.length).toBe(2);
  });

  it("aplatir demande une confirmation en ligne (annulable), puis fusionne les calques", async () => {
    const { session } = mount(<RasterLayersPanel />);
    fireEvent.click(btn("Nouveau calque"));
    fireEvent.click(btn("Nouveau calque"));
    expect(session.doc.layers).toHaveLength(3);
    await waitFor(() => expect((btn("Aplatir l'image") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn("Aplatir l'image"));
    const dlg = await screen.findByRole("alertdialog");
    expect(within(dlg).getByText(/3 calques/)).toBeTruthy();
    fireEvent.click(within(dlg).getByRole("button", { name: "Annuler" }));
    expect(session.doc.layers).toHaveLength(3);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    fireEvent.click(btn("Aplatir l'image"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Aplatir" }));
    expect(session.doc.layers).toHaveLength(1);
  });

  it("le plafond de 16 calques est annoncé (notify) au lieu de planter", () => {
    const session = RasterSession.create({ width: 32, height: 32 });
    for (let i = 0; i < 15; i++) session.addLayer();
    const { notify } = mount(<RasterLayersPanel />, session);
    fireEvent.click(btn("Nouveau calque"));
    expect(session.doc.layers).toHaveLength(16);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String(notify.mock.calls[0]![0])).toContain("16");
  });

  it("clavier : ↑/↓ change le calque actif, Alt+↑/↓ réordonne ; réglage = ouverture du panneau Réglages", async () => {
    const openAdjust = vi.fn();
    const session = RasterSession.create({ width: 32, height: 32 });
    session.addLayer("Haut");
    const bgId = session.doc.layers[0]!.id;
    const topId = session.doc.layers[1]!.id;
    mount(<RasterLayersPanel />, session, { openAdjust });
    fireEvent.keyDown(btn("Haut"), { key: "ArrowDown" });
    expect(session.doc.activeLayerId).toBe(bgId);
    fireEvent.keyDown(btn("Arrière-plan"), { key: "ArrowUp", altKey: true }); // monte l'arrière-plan au-dessus
    expect(session.doc.layers.map((l) => l.id)).toEqual([topId, bgId]);
    fireEvent.click(btn("Nouveau calque de réglage"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Courbes" }));
    expect(openAdjust).toHaveBeenCalledWith("curves");
  });

  it("masque : ajout, activation/désactivation, cible d'édition, suppression", async () => {
    const { session } = mount(<RasterLayersPanel />);
    const id = session.doc.layers[0]!.id;
    expect((btn("Éditer le masque") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(btn("Ajouter un masque (blanc)"));
    expect(session.masks.has(id)).toBe(true);
    await waitFor(() => expect((btn("Éditer le masque") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn("Éditer le masque"));
    await waitFor(() => expect(btn("Éditer le masque").getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(btn("Masque actif"));
    expect(session.layer(id)!.maskEnabled).toBe(false);
    await waitFor(() => expect(btn("Masque actif").getAttribute("aria-pressed")).toBe("false"));
    fireEvent.click(btn("Supprimer le masque"));
    expect(session.masks.has(id)).toBe(false);
    // Sans masque, la cible d'édition repasse sur le calque.
    await waitFor(() => expect(btn("Éditer le calque").getAttribute("aria-pressed")).toBe("true"));
  });
});

describe("panneau Historique", () => {
  it("liste les étapes ; un clic sur une étape y revient (goto), Rétablir avance d'un pas", async () => {
    const session = RasterSession.create({ width: 32, height: 32 });
    session.addLayer("A");
    session.addLayer("B");
    mount(<RasterHistoryPanel />, session);
    const list = screen.getByRole("list", { name: "États de l'historique" });
    expect(within(list).getAllByRole("button")).toHaveLength(3); // état initial + 2 étapes
    expect(within(list).getByRole("button", { name: /État initial/ })).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: /État initial/ }));
    expect(session.history.position).toBe(0);
    expect(session.doc.layers).toHaveLength(1);
    await waitFor(() => expect((btn("Rétablir") as HTMLButtonElement).disabled).toBe(false));
    expect((btn("Annuler") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(btn("Rétablir"));
    expect(session.history.position).toBe(1);
    expect(session.doc.layers).toHaveLength(2);
    await waitFor(() => expect(within(list).getAllByRole("button")[1].getAttribute("aria-current")).toBe("step"));
  });

  it("vider l'historique demande une confirmation en ligne", async () => {
    const session = RasterSession.create({ width: 32, height: 32 });
    session.addLayer();
    const { notify } = mount(<RasterHistoryPanel />, session);
    expect(screen.getByRole("meter", { name: "Mémoire de l'historique" })).toBeTruthy();
    fireEvent.click(btn("Vider l'historique"));
    const dlg = await screen.findByRole("alertdialog");
    fireEvent.click(within(dlg).getByRole("button", { name: "Annuler" }));
    expect(session.history.length).toBe(1);
    fireEvent.click(btn("Vider l'historique"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Vider" }));
    expect(session.history.length).toBe(0);
    expect(notify).toHaveBeenCalled();
    await waitFor(() => expect(screen.getAllByRole("button", { name: /État initial/ })).toHaveLength(1));
  });
});

describe("panneau Sélection", () => {
  const select = (session: RasterSession) =>
    act(() => session.setSelection(selectRect(64, 64, { x: 10, y: 10, w: 20, h: 20 }), "Test"));

  it("tout sélectionner / désélectionner, avec dimensions affichées (une entrée d'historique chacun)", async () => {
    const { session } = mount(<RasterSelectionPanel />);
    expect(screen.getByRole("status").textContent).toContain("Aucune sélection");
    expect((btn("Inverser") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(btn("Tout sélectionner"));
    expect(session.selection).toBeDefined();
    expect(session.history.length).toBe(1);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("64 × 64 px"));
    fireEvent.click(btn("Désélectionner"));
    expect(session.selection).toBeUndefined();
    expect(session.history.length).toBe(2);
  });

  it("inverser : la zone devient son complément, en un seul pas ; inverser « tout » retire la sélection vide", async () => {
    const session = RasterSession.create({ width: 64, height: 64 });
    const { notify } = mount(<RasterSelectionPanel />, session);
    select(session);
    const base = session.history.length;
    await waitFor(() => expect((btn("Inverser") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn("Inverser"));
    await waitFor(() => expect(selectionAt(session.selection!, 0, 0)).toBe(255));
    expect(selectionAt(session.selection!, 15, 15)).toBe(0);
    expect(session.history.length).toBe(base + 1);

    fireEvent.click(btn("Tout sélectionner"));
    fireEvent.click(btn("Inverser"));
    await waitFor(() => expect(session.selection).toBeUndefined());
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("vide"));
  });

  it("contour progressif : adoucit le bord (valeurs intermédiaires), un seul pas d'historique", async () => {
    const session = RasterSession.create({ width: 64, height: 64 });
    mount(<RasterSelectionPanel />, session);
    select(session);
    const base = session.history.length;
    await waitFor(() => expect((btn("Appliquer le contour progressif") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText("Rayon du contour progressif (px)"), { target: { value: "6" } });
    fireEvent.click(btn("Appliquer le contour progressif"));
    await waitFor(() => expect(session.history.length).toBe(base + 1));
    const edge = selectionAt(session.selection!, 10, 20);
    expect(edge).toBeGreaterThan(0);
    expect(edge).toBeLessThan(255);
    // Annuler ramène le bord franc.
    session.history.undo();
    expect(selectionAt(session.selection!, 9, 20)).toBe(0);
  });

  it("sélection → masque (remplacement propre en un pas) puis masque → sélection", async () => {
    const session = RasterSession.create({ width: 64, height: 64 });
    const { notify } = mount(<RasterSelectionPanel />, session);
    const id = session.doc.layers[0]!.id;
    select(session);
    await waitFor(() =>
      expect((btn("Enregistrer la sélection comme masque") as HTMLButtonElement).disabled).toBe(false),
    );
    const base = session.history.length;
    fireEvent.click(btn("Enregistrer la sélection comme masque"));
    expect(session.masks.has(id)).toBe(true);
    expect(session.history.length).toBe(base + 1);
    expect(session.masks.get(id)!.getPixel(15, 15)[0]).toBe(255);
    expect(session.masks.get(id)!.getPixel(2, 2)[0]).toBe(0);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Arrière-plan"));

    // Remplacement : un second enregistrement (retirer + recréer) reste UN seul pas.
    fireEvent.click(btn("Enregistrer la sélection comme masque"));
    expect(session.history.length).toBe(base + 2);

    fireEvent.click(btn("Désélectionner"));
    expect(session.selection).toBeUndefined();
    await waitFor(() => expect((btn("Charger le masque comme sélection") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn("Charger le masque comme sélection"));
    await waitFor(() => expect(session.selection).toBeDefined());
    expect(selectionAt(session.selection!, 15, 15)).toBe(255);
    expect(selectionAt(session.selection!, 2, 2)).toBe(0);
  });
});
