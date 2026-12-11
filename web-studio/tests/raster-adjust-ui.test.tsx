// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setLocale } from "../src/i18n";
import { createPixmap } from "../src/visual/raster/engine/pixmap";
import { RasterSession } from "../src/visual/raster/engine/session";
import { selectRect } from "../src/visual/raster/model/selection";
import AdjustPanel from "../src/visual/raster/ui/AdjustPanel";
import DocumentTools from "../src/visual/raster/ui/DocumentTools";
import FilterDialog from "../src/visual/raster/ui/FilterDialog";
import { RasterHostContext, type RasterHost } from "../src/visual/raster/ui/host";

(globalThis as { __ELIUM_NO_WORKER__?: boolean }).__ELIUM_NO_WORKER__ = true;

beforeAll(() => setLocale("fr"));
afterEach(cleanup);

const pixel = (s: RasterSession, layerId: string, x: number, y: number) => s.gridOf(layerId).getPixel(x, y);

function makeHost(session: RasterSession) {
  const notify = vi.fn();
  const persistNow = vi.fn(async () => undefined);
  const host: RasterHost = {
    session,
    notify,
    runJob: async <T,>(
      _label: string,
      fn: (job: { signal: { aborted: boolean }; progress: (f: number) => void }) => Promise<T>,
    ) => fn({ signal: { aborted: false }, progress: () => undefined }),
    fg: [0, 0, 0],
    bg: [255, 255, 255],
    setFg: () => undefined,
    setBg: () => undefined,
    visibleRect: () => ({ x: 0, y: 0, w: session.doc.width, h: session.doc.height }),
    editTarget: "layer",
    setEditTarget: () => undefined,
    openAdjust: () => undefined,
    persistNow,
  };
  return { host, notify, persistNow };
}

function mount(session: RasterSession, ui: React.ReactElement) {
  const h = makeHost(session);
  const r = render(<RasterHostContext.Provider value={h.host}>{ui}</RasterHostContext.Provider>);
  return { ...h, ...r };
}

const solid = () => RasterSession.create({ width: 64, height: 48, background: [200, 100, 50, 255] });
const bg = (s: RasterSession) => s.doc.layers[0]!;
const range = (c: HTMLElement) => c.querySelector<HTMLInputElement>('input[type="range"]')!;
const button = (name: RegExp | string) => screen.getByRole("button", { name });

/** Mire : moitié gauche noire, moitié droite blanche. */
function mire(w = 32, h = 32): RasterSession {
  const p = createPixmap(w, h, [0, 0, 0, 255]);
  for (let y = 0; y < h; y++) for (let x = w / 2; x < w; x++) p.data.set([255, 255, 255, 255], (y * w + x) * 4);
  return RasterSession.fromPixmap(p);
}

describe("AdjustPanel", () => {
  it("ouvrir crée un calque de réglage du type demandé", () => {
    const s = solid();
    mount(s, <AdjustPanel initialType="exposure" />);
    expect(s.doc.layers).toHaveLength(2);
    const l = s.doc.layers[1]!;
    expect(l.kind).toBe("adjustment");
    expect(l.adjustment?.type).toBe("exposure");
    expect(s.history.position).toBe(1);
  });

  it("changer une valeur met à jour le calque ; un geste = une seule entrée d'historique", () => {
    const s = solid();
    const { container } = mount(s, <AdjustPanel initialType="brightness" />);
    const base = s.history.position;
    const r = range(container);
    fireEvent.change(r, { target: { value: "20" } });
    fireEvent.change(r, { target: { value: "40" } });
    expect(s.doc.layers[1]!.adjustment!.values.value).toBe(40); // aperçu en direct
    expect(s.history.position).toBe(base); // pas encore d'historique
    fireEvent.pointerUp(r);
    expect(s.history.position).toBe(base + 1);
    expect(s.doc.layers[1]!.adjustment!.values.value).toBe(40);
    s.history.undo();
    expect(s.doc.layers[1]!.adjustment!.values.value).toBe(0);
  });

  it("« Appliquer aux pixels » modifie les pixels, supprime le calque de réglage, annulable d'un pas", async () => {
    const s = solid();
    const { container, notify } = mount(s, <AdjustPanel initialType="brightness" />);
    const id = bg(s).id;
    fireEvent.change(range(container), { target: { value: "30" } });
    fireEvent.pointerUp(range(container));
    const before = s.history.position;
    fireEvent.click(button("Appliquer aux pixels"));
    await waitFor(() => expect(s.doc.layers).toHaveLength(1));
    expect(s.history.position).toBe(before + 1);
    const [r, , b] = pixel(s, id, 3, 3);
    expect(r).toBe(255); // 200 + 76 plafonné
    expect(b).toBeGreaterThan(50);
    expect(notify).toHaveBeenCalled();
    s.history.undo();
    expect(s.doc.layers).toHaveLength(2);
    expect(pixel(s, id, 3, 3)).toEqual([200, 100, 50, 255]);
  });

  it("refuse proprement d'appliquer sur un calque verrouillé", async () => {
    const s = solid();
    const { notify } = mount(s, <AdjustPanel initialType="contrast" />);
    s.updateLayer(bg(s).id, { locked: true });
    fireEvent.click(button("Appliquer aux pixels"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("verrouillé")));
    expect(s.doc.layers).toHaveLength(2);
  });

  it("« Annuler » retire le calque créé sans laisser d'historique", () => {
    const s = solid();
    const onClose = vi.fn();
    const { container } = mount(s, <AdjustPanel initialType="saturation" onClose={onClose} />);
    fireEvent.change(range(container), { target: { value: "25" } });
    fireEvent.pointerUp(range(container));
    fireEvent.click(button("Annuler"));
    expect(s.doc.layers).toHaveLength(1);
    expect(s.history.position).toBe(0);
    expect(onClose).toHaveBeenCalled();
  });

  it("édition d'un calque existant : « Annuler » restaure les valeurs d'origine", () => {
    const s = solid();
    const adj = s.addAdjustment({ type: "contrast", values: { value: 10 } }, "Contraste");
    const { container } = mount(s, <AdjustPanel layerId={adj.id} />);
    fireEvent.change(range(container), { target: { value: "60" } });
    fireEvent.pointerUp(range(container));
    expect(s.layer(adj.id)!.adjustment!.values.value).toBe(60);
    fireEvent.click(button("Annuler"));
    expect(s.layer(adj.id)!.adjustment!.values.value).toBe(10);
    expect(s.layer(adj.id)).toBeDefined();
  });

  it("courbes : un point se déplace aux flèches du clavier (un pas par geste)", () => {
    const s = solid();
    mount(s, <AdjustPanel initialType="curves" />);
    const base = s.history.position;
    const pt = screen.getByRole("slider", { name: "Point 1 sur 2" });
    fireEvent.keyDown(pt, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(pt, { key: "ArrowUp" });
    fireEvent.keyUp(pt, { key: "ArrowUp" });
    expect(s.doc.layers[1]!.adjustment!.values.points).toEqual([0, 11, 255, 255]);
    expect(s.history.position).toBe(base + 1);
  });
});

describe("FilterDialog", () => {
  it("« Appliquer » floute la mire en une seule entrée d'historique", async () => {
    const s = mire();
    const onClose = vi.fn();
    mount(s, <FilterDialog filter="gaussianBlur" onClose={onClose} />);
    const id = bg(s).id;
    fireEvent.click(button("Appliquer"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const edge = pixel(s, id, 15, 10)[0];
    expect(edge).toBeGreaterThan(5); // le bord noir a pris du gris
    expect(s.history.position).toBe(1);
    s.history.undo();
    expect(pixel(s, id, 15, 10)).toEqual([0, 0, 0, 255]);
  });

  it("avec une sélection, seul l'intérieur est filtré", async () => {
    const s = mire();
    s.selection = selectRect(32, 32, { x: 0, y: 0, w: 8, h: 32 });
    const onClose = vi.fn();
    mount(s, <FilterDialog filter="gaussianBlur" onClose={onClose} />);
    fireEvent.click(button("Appliquer"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(pixel(s, bg(s).id, 15, 10)).toEqual([0, 0, 0, 255]); // hors sélection : intact
  });

  it("calque de réglage actif : refus notifié, rien n'est appliqué", async () => {
    const s = solid();
    s.addAdjustment({ type: "contrast", values: { value: 5 } }, "Contraste");
    const onClose = vi.fn();
    const { notify } = mount(s, <FilterDialog filter="pixelate" onClose={onClose} />);
    const pos = s.history.position;
    fireEvent.click(button("Appliquer"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("calque d'image")));
    expect(onClose).not.toHaveBeenCalled();
    expect(s.history.position).toBe(pos);
  });

  it("Échap ferme le dialogue sans rien appliquer", () => {
    const s = mire();
    const onClose = vi.fn();
    mount(s, <FilterDialog filter="sharpen" onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(s.history.position).toBe(0);
  });
});

describe("DocumentTools", () => {
  it("caviardage : exige la case de confirmation, met des pixels noirs et purge l'historique", async () => {
    const s = RasterSession.create({ width: 40, height: 40, background: [255, 255, 255, 255] });
    s.addLayer("Autre"); // une entrée d'historique à purger
    s.setActive(bg(s).id);
    s.selection = selectRect(40, 40, { x: 10, y: 10, w: 10, h: 10 });
    const { persistNow } = mount(s, <DocumentTools onClose={() => undefined} />);
    const go = button("Caviarder définitivement") as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.click(go);
    expect(persistNow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText(/Je comprends/));
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(persistNow).toHaveBeenCalled());
    expect(pixel(s, bg(s).id, 15, 15)).toEqual([0, 0, 0, 255]);
    expect(pixel(s, bg(s).id, 5, 5)).toEqual([255, 255, 255, 255]);
    expect(s.history.length).toBe(0);
  });

  it("noir et blanc : le seuil automatique binarise le calque actif en une entrée", async () => {
    const p = createPixmap(20, 20, [30, 30, 30, 255]);
    for (let y = 0; y < 20; y++) for (let x = 10; x < 20; x++) p.data.set([220, 220, 220, 255], (y * 20 + x) * 4);
    const s = RasterSession.fromPixmap(p);
    mount(s, <DocumentTools onClose={() => undefined} />);
    fireEvent.click(button("Appliquer au calque actif"));
    await waitFor(() => expect(s.history.position).toBe(1));
    expect(pixel(s, bg(s).id, 2, 2)).toEqual([0, 0, 0, 255]);
    expect(pixel(s, bg(s).id, 15, 2)).toEqual([255, 255, 255, 255]);
  });
});
