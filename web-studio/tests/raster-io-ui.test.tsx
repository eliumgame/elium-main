// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RasterSession } from "../src/visual/raster/engine/session";
import { selectRect } from "../src/visual/raster/model/selection";
import { RasterHostContext, type RasterHost } from "../src/visual/raster/ui/host";
import NewRetouchDialog from "../src/visual/raster/ui/NewRetouchDialog";
import ImageSizeDialog, { TransformMenu } from "../src/visual/raster/ui/ImageSizeDialog";
import RasterExportDialog from "../src/visual/raster/ui/RasterExportDialog";
import OcrDialog from "../src/visual/raster/ui/OcrDialog";
import type { MetadataSummary } from "../src/visual/raster/io/metadata";

vi.mock("../src/visual/raster/io/ocr", async (orig) => ({
  ...(await orig<typeof import("../src/visual/raster/io/ocr")>()),
  runOcr: vi.fn(),
}));
import { runOcr } from "../src/visual/raster/io/ocr";

(globalThis as { __ELIUM_NO_WORKER__?: boolean }).__ELIUM_NO_WORKER__ = true;

const RED: [number, number, number, number] = [255, 0, 0, 255];

function makeHost(session: RasterSession): RasterHost & { notes: string[] } {
  const notes: string[] = [];
  return {
    notes,
    session,
    notify: (m) => void notes.push(m),
    runJob: async (_label, fn) => fn({ signal: { aborted: false }, progress: () => undefined }),
    fg: [0, 0, 0],
    bg: [255, 255, 255],
    setFg: () => undefined,
    setBg: () => undefined,
    visibleRect: () => ({ x: 0, y: 0, w: session.doc.width, h: session.doc.height }),
    editTarget: "layer",
    setEditTarget: () => undefined,
    openAdjust: () => undefined,
    persistNow: async () => undefined,
  };
}
const withHost = (host: RasterHost, ui: ReactElement) => (
  <RasterHostContext.Provider value={host}>{ui}</RasterHostContext.Provider>
);
const pixel = (s: RasterSession, x: number, y: number) => {
  const p = s.composeAll();
  const i = (y * p.width + x) * 4;
  return [p.data[i]!, p.data[i + 1]!, p.data[i + 2]!, p.data[i + 3]!];
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("NewRetouchDialog", () => {
  it("un format prédéfini produit les bonnes dimensions, résolution et fond", () => {
    const onCreate = vi.fn();
    render(<NewRetouchDialog onCreate={onCreate} onOpenFile={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Format"), { target: { value: "a4" } });
    fireEvent.click(screen.getByRole("button", { name: "Créer" }));
    expect(onCreate).toHaveBeenCalledWith({ width: 2480, height: 3508, dpi: 300, background: [255, 255, 255, 255] });
  });

  it("une taille personnalisée au-delà de 40 Mpx est refusée avec un message clair", () => {
    const onCreate = vi.fn();
    render(<NewRetouchDialog onCreate={onCreate} onOpenFile={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Largeur (px)"), { target: { value: "8000" } });
    fireEvent.change(screen.getByLabelText("Hauteur (px)"), { target: { value: "6000" } });
    expect(screen.getByRole("alert").textContent).toMatch(/Mpx/);
    const create = screen.getByRole("button", { name: "Créer" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("ouvre une image choisie ou déposée dans le dialogue ; Échap annule", () => {
    const onOpenFile = vi.fn();
    const onCancel = vi.fn();
    render(<NewRetouchDialog onCreate={vi.fn()} onOpenFile={onOpenFile} onCancel={onCancel} />);
    const file = new File([new Uint8Array([1, 2, 3])], "photo.jpg", { type: "image/jpeg" });
    fireEvent.change(screen.getByTestId("ri-new-file"), { target: { files: [file] } });
    expect(onOpenFile).toHaveBeenCalledWith(file);
    const dropped = new File([new Uint8Array([4])], "scan.png", { type: "image/png" });
    fireEvent.drop(screen.getByRole("dialog"), { dataTransfer: { files: [dropped] } });
    expect(onOpenFile).toHaveBeenLastCalledWith(dropped);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("ImageSizeDialog", () => {
  it("redimensionne en conservant les proportions, en un seul pas d'historique annulable", () => {
    const session = RasterSession.create({ width: 40, height: 20, background: RED });
    const host = makeHost(session);
    const onClose = vi.fn();
    render(withHost(host, <ImageSizeDialog mode="image" onClose={onClose} />));
    fireEvent.change(screen.getByLabelText("Largeur (px)"), { target: { value: "20" } });
    expect((screen.getByLabelText("Hauteur (px)") as HTMLInputElement).value).toBe("10");
    fireEvent.click(screen.getByRole("button", { name: "Appliquer" }));
    expect(session.doc.width).toBe(20);
    expect(session.doc.height).toBe(10);
    expect(session.history.length).toBe(1);
    expect(onClose).toHaveBeenCalled();
    expect(host.notes[0]).toMatch(/20 × 10/);
    session.history.undo();
    expect(session.doc.width).toBe(40);
    expect(session.doc.height).toBe(20);
  });

  it("taille du canevas : l'ancrage choisi place l'image", () => {
    const session = RasterSession.create({ width: 10, height: 10, background: RED });
    render(withHost(makeHost(session), <ImageSizeDialog mode="canvas" onClose={vi.fn()} />));
    fireEvent.click(screen.getByLabelText("Bas droite"));
    fireEvent.change(screen.getByLabelText("Largeur (px)"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText("Hauteur (px)"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Appliquer" }));
    expect(session.doc.width).toBe(20);
    expect(pixel(session, 19, 19)).toEqual(RED);
    expect(pixel(session, 0, 0)[3]).toBe(0);
  });

  it("une taille hors plafond est signalée dans le dialogue sans rien modifier", () => {
    const session = RasterSession.create({ width: 10, height: 10 });
    render(withHost(makeHost(session), <ImageSizeDialog mode="canvas" onClose={vi.fn()} />));
    fireEvent.change(screen.getByLabelText("Largeur (px)"), { target: { value: "20000" } });
    expect(screen.getByRole("alert").textContent).toMatch(/16384/);
    expect((screen.getByRole("button", { name: "Appliquer" }) as HTMLButtonElement).disabled).toBe(true);
    expect(session.doc.width).toBe(10);
  });
});

describe("TransformMenu", () => {
  it("la rotation 90° horaire échange largeur et hauteur", () => {
    const session = RasterSession.create({ width: 30, height: 10, background: RED });
    const host = makeHost(session);
    const onClose = vi.fn();
    render(withHost(host, <TransformMenu onClose={onClose} />));
    fireEvent.click(screen.getByRole("button", { name: "Rotation 90° horaire" }));
    expect(session.doc.width).toBe(10);
    expect(session.doc.height).toBe(30);
    expect(onClose).toHaveBeenCalled();
    expect(host.notes).toHaveLength(1);
  });

  it("redresser : l'angle est validé puis appliqué", () => {
    const session = RasterSession.create({ width: 20, height: 20, background: RED });
    render(withHost(makeHost(session), <TransformMenu onClose={vi.fn()} />));
    fireEvent.click(screen.getByRole("button", { name: "Redresser…" }));
    fireEvent.change(screen.getByLabelText("Angle (degrés, sens horaire)"), { target: { value: "400" } });
    expect(screen.getByRole("alert").textContent).toMatch(/180/);
    fireEvent.change(screen.getByLabelText("Angle (degrés, sens horaire)"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Redresser" }));
    expect(session.history.length).toBe(1);
  });
});

describe("RasterExportDialog", () => {
  const meta: MetadataSummary = {
    hasExif: true,
    hasGps: true,
    hasXmp: false,
    make: "ACME",
    model: "Cam1",
    date: "2024:05:01 10:00:00",
    orientation: 1,
  };

  it("supprime les métadonnées par défaut et liste en clair ce qui sera retiré", () => {
    const session = RasterSession.create({ width: 16, height: 16, background: RED });
    render(withHost(makeHost(session), <RasterExportDialog title="Photo" sourceMeta={meta} onClose={vi.fn()} />));
    const box = screen.getByLabelText("Supprimer les métadonnées") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(screen.getByText("Position GPS")).toBeTruthy();
    expect(screen.getByText(/Appareil : ACME Cam1/)).toBeTruthy();
  });

  it("décocher en JPEG avec EXIF et GPS affiche un avertissement visible", () => {
    const session = RasterSession.create({ width: 16, height: 16, background: RED });
    render(
      withHost(
        makeHost(session),
        <RasterExportDialog title="Photo" sourceMeta={meta} exif={new Uint8Array([1])} onClose={vi.fn()} />,
      ),
    );
    fireEvent.change(screen.getByLabelText("Format"), { target: { value: "jpeg" } });
    fireEvent.click(screen.getByLabelText("Supprimer les métadonnées"));
    expect(screen.getByRole("alert").textContent).toMatch(/GPS/);
  });

  it("sans métadonnées, l'indique ; la sélection est désactivée tant qu'il n'y en a pas", () => {
    const session = RasterSession.create({ width: 16, height: 16 });
    render(withHost(makeHost(session), <RasterExportDialog title="x" onClose={vi.fn()} />));
    expect(screen.getByText("Aucune métadonnée dans cette image.")).toBeTruthy();
    const sel = screen.getByRole("option", { name: /Sélection/ }) as HTMLOptionElement;
    expect(sel.disabled).toBe(true);
  });

  it("la sélection devient exportable et la taille finale suit la largeur demandée", () => {
    const session = RasterSession.create({ width: 100, height: 100 });
    session.selection = selectRect(100, 100, { x: 10, y: 10, w: 40, h: 20 });
    render(withHost(makeHost(session), <RasterExportDialog title="x" onClose={vi.fn()} />));
    fireEvent.change(screen.getByLabelText("Zone à exporter"), { target: { value: "selection" } });
    expect(screen.getByText(/Taille finale : 40 × 20 px/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Largeur de sortie (px)"), { target: { value: "20" } });
    expect(screen.getByText(/Taille finale : 20 × 10 px/)).toBeTruthy();
  });

  it("une largeur de sortie au-delà du plafond est refusée par un message", () => {
    const session = RasterSession.create({ width: 100, height: 100 });
    render(withHost(makeHost(session), <RasterExportDialog title="x" onClose={vi.fn()} />));
    fireEvent.change(screen.getByLabelText("Largeur de sortie (px)"), { target: { value: "20000" } });
    expect(screen.getByRole("alert").textContent).toMatch(/16384/);
    expect((screen.getByRole("button", { name: "Exporter" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("l'export PNG télécharge le fichier (nom assaini) et affiche ce qui a été retiré", async () => {
    const createObjectURL = vi.fn(() => "blob:test");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const session = RasterSession.create({ width: 16, height: 16, background: RED });
    const host = makeHost(session);
    render(withHost(host, <RasterExportDialog title="Mon image / test" sourceMeta={meta} onClose={vi.fn()} />));
    fireEvent.click(screen.getByRole("button", { name: "Exporter" }));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(names).toEqual(["Mon-image-test.png"]);
    const done = await screen.findByText("Export terminé");
    const box = done.closest(".ri-ok") as HTMLElement;
    expect(within(box).getByText("Position GPS")).toBeTruthy();
    expect(host.notes[0]).toMatch(/Mon-image-test\.png/);
  });
});

describe("OcrDialog", () => {
  it("affiche d'emblée le texte déjà reconnu, puis permet de l'effacer", async () => {
    const session = RasterSession.create({ width: 8, height: 8 });
    session.doc = { ...session.doc, ocr: { text: "Bonjour le monde", lang: "fra", at: "2026-05-01T10:00:00.000Z" } };
    render(withHost(makeHost(session), <OcrDialog onClose={vi.fn()} />));
    const area = screen.getByLabelText("Texte reconnu") as HTMLTextAreaElement;
    expect(area.value).toBe("Bonjour le monde");
    expect(area.readOnly).toBe(true);
    expect(screen.getByText(/enregistré avec le document et indexé par la recherche/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Effacer le texte indexé" }));
    expect(session.doc.ocr).toBeUndefined();
    await waitFor(() => expect(screen.queryByLabelText("Texte reconnu")).toBeNull());
  });

  it("lance la reconnaissance dans un job et affiche le texte ; un modèle absent donne un message clair", async () => {
    const session = RasterSession.create({ width: 8, height: 8 });
    const mocked = vi.mocked(runOcr);
    mocked.mockImplementationOnce(async (s) => {
      s.doc = { ...s.doc, ocr: { text: "Facture 42", lang: "fra", at: new Date().toISOString() } };
      return "Facture 42";
    });
    render(withHost(makeHost(session), <OcrDialog onClose={vi.fn()} />));
    fireEvent.click(screen.getByRole("button", { name: "Lancer la reconnaissance" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Texte reconnu") as HTMLTextAreaElement).value).toBe("Facture 42"),
    );
    expect(mocked.mock.calls[0]![1].language).toBe("fra");

    mocked.mockRejectedValueOnce(new Error("Modèle de langue absent de l'application : Allemand."));
    fireEvent.change(screen.getByLabelText("Langue du texte"), { target: { value: "deu" } });
    fireEvent.click(screen.getByRole("button", { name: "Relancer la reconnaissance" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/modèle de langue « Allemand »/);
  });
});

beforeEach(() => {
  document.body.innerHTML = "";
});
