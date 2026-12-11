import { test, expect, type Page } from "@playwright/test";
import path from "node:path";
import os from "node:os";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Parcours utilisateur "gestes réels" en Playwright (vrai navigateur, vraies
 * interactions clavier/souris/fichiers) — complète a11y.spec.ts, qui ne teste
 * que l'accessibilité statique de chaque vue. Ici on vérifie que les
 * fonctionnalités marchent vraiment : créer/renommer/éditer un document,
 * round-trip chiffré à mot de passe (la garantie de sécurité centrale du
 * produit), import Markdown, exports réels (téléchargement constaté, pas
 * juste "le bouton existe"), et l'ouverture saine de chaque module.
 *
 * Mêmes conventions que a11y.spec.ts : sélecteurs par rôle/nom ou par texte
 * visible (accessible names réels lus dans le code source), pas de
 * data-testid, UI en français.
 */

/**
 * Créer un document : le tuile "Documents" ouvre d'abord le sélecteur de
 * niveau de sécurité ("Comment protéger ce document ?") — on choisit "Simple"
 * (profil standard, non chiffré) pour obtenir le document vierge par défaut.
 */
async function createBlankDocument(page: Page) {
  await page.getByRole("button", { name: /^Documents? Éditeur/ }).click();
  await page.getByRole("button", { name: /Simple/ }).click();
  await expect(page.locator(".elx-ribbon")).toBeVisible();
}

/** Attrape les erreurs console ("error" uniquement) et les exceptions JS non interceptées. */
function trackPageHealth(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  return {
    assertClean(label: string) {
      expect(pageErrors, `Exception(s) JS non interceptée(s) sur "${label}":\n${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `Erreur(s) console sur "${label}":\n${consoleErrors.join("\n")}`).toEqual([]);
    },
  };
}

test.beforeEach(async ({ page }) => {
  // Aucune API Drive dans ces parcours : on répond à la sonde du site déployé (/api/site/policy) par « non déployé ».
  // Sans cela le proxy de dev renvoie une 500 que le navigateur journalise comme erreur console.
  await page.route("**/api/site/policy", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deployed: false }) }),
  );
  // Même raison pour la sonde du bouton SSO (config publique) : aucun serveur Drive dans ces parcours.
  await page.route("**/api/auth/sso/config", (route) =>
    route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "not_found" } }),
    }),
  );
  // Chromium expose l'API File System Access : « Enregistrer » ouvrirait alors un sélecteur de fichier
  // natif, que Playwright ne pilote pas. Les parcours testent le repli par téléchargement (navigateurs
  // sans l'API, PWA) ; l'écriture en place est couverte par les tests unitaires de planSave.
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w.showSaveFilePicker;
    delete w.showOpenFilePicker;
  });
});

test.describe("Parcours utilisateur — gestes réels", () => {
  test("Documents — création, renommage et saisie de texte", async ({ page }) => {
    await page.goto("/");
    await createBlankDocument(page);

    const titleInput = page.getByLabel("Titre du document");
    await titleInput.fill("Rapport trimestriel Q3");
    await expect(titleInput).toHaveValue("Rapport trimestriel Q3");

    // Le modèle "Document vierge" démarre avec un paragraphe d'accroche —
    // triple-clic pour le sélectionner entièrement, puis on tape par-dessus.
    await page.getByText("Commencez à rédiger…").click({ clickCount: 3 });
    await page.keyboard.type("Contenu saisi par le test Playwright.");

    await expect(page.locator(".elium-prose")).toContainText("Contenu saisi par le test Playwright.");
  });

  test("Sécurité — profil confidentiel, mot de passe, round-trip chiffré", async ({ page }) => {
    test.setTimeout(60_000); // deux dérivations Argon2id (enregistrement + réouverture)

    await page.goto("/");
    await createBlankDocument(page);

    const secretText = "Clause confidentielle : le montant convenu est de 42 000 euros.";
    await page.getByText("Commencez à rédiger…").click({ clickCount: 3 });
    await page.keyboard.type(secretText);
    await expect(page.locator(".elium-prose")).toContainText(secretText);

    // Bascule vers le profil "Document confidentiel" (chiffré, mot de passe requis).
    await page.getByRole("tab", { name: "Sécurité" }).click();
    await page.getByRole("button", { name: /Document confidentiel/ }).click();
    await expect(page.getByText("Chiffrement actif")).toBeVisible();

    const password = "CoffreFort#2026";

    // Enregistrer déclenche la demande de mot de passe (aucun secret encore en mémoire).
    await page.getByRole("button", { name: "Enregistrer" }).click();
    const setDialog = page.getByRole("dialog");
    await expect(setDialog).toBeVisible();
    await setDialog.getByLabel("Mot de passe", { exact: true }).fill(password);
    await setDialog.getByLabel("Confirmer le mot de passe").fill(password);

    const downloadPromise = page.waitForEvent("download");
    await setDialog.getByRole("button", { name: "Valider" }).click();
    const download = await downloadPromise;

    const savedPath = path.join(
      os.tmpdir(),
      `elium-journey-${Date.now()}-${Math.random().toString(36).slice(2)}.elium`,
    );
    await download.saveAs(savedPath);

    // Repart de zéro (accueil rechargé) et réimporte le fichier .elium téléchargé.
    await page.goto("/");
    await page.locator('input[type="file"][accept*=".elium"]').setInputFiles(savedPath);

    const openDialog = page.getByRole("dialog");
    await expect(openDialog).toBeVisible();
    await openDialog.getByLabel("Mot de passe", { exact: true }).fill(password);
    await openDialog.getByRole("button", { name: "Valider" }).click();

    // Le document rouvre en aperçu (lecture seule) — le contenu déchiffré doit
    // correspondre EXACTEMENT à ce qui a été tapé avant chiffrement.
    await expect(page.locator(".elium-prose")).toContainText(secretText);
  });

  test("Import Markdown", async ({ page }) => {
    await page.goto("/");
    const markdown = [
      "# Titre importé",
      "",
      "Un paragraphe avec du **gras** et de l'*italique*.",
      "",
      "- Premier point",
      "- Second point",
      "",
    ].join("\n");

    await page.locator('input[type="file"][accept*=".md"]').setInputFiles({
      name: "note.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(markdown, "utf-8"),
    });

    await expect(page.locator(".elx-ribbon")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Titre importé" })).toBeVisible();
    await expect(page.locator(".elium-prose")).toContainText("gras");
    await expect(page.getByText("Premier point")).toBeVisible();
    await expect(page.getByText("Second point")).toBeVisible();
  });

  test("Exports — HTML, DOCX, Markdown, texte brut, rapport de preuve", async ({ page }) => {
    await page.goto("/");
    await createBlankDocument(page);
    await page.getByRole("tab", { name: "Export" }).click();

    // "PDF (impression)" est volontairement exclu : il ouvre un onglet
    // d'impression (window.open + print()) et ne déclenche jamais d'évènement
    // "download" — les 5 autres passent tous par downloadBlob (a.click()).
    const exportCases: Array<{ label: string; suffix: string }> = [
      { label: "HTML", suffix: ".html" },
      { label: "Word (.docx)", suffix: ".docx" },
      { label: "Markdown", suffix: ".md" },
      { label: "Texte brut", suffix: ".txt" },
      { label: "Rapport de preuve (JSON)", suffix: "-preuve.json" },
    ];

    for (const { label, suffix } of exportCases) {
      const downloadPromise = page.waitForEvent("download");
      await page.getByRole("button", { name: label, exact: true }).click();
      const download = await downloadPromise;
      const filename = download.suggestedFilename();
      expect(filename.endsWith(suffix), `Export "${label}" : nom de fichier inattendu "${filename}"`).toBe(true);
    }
  });

  test("Tableur — ouverture sans erreur", async ({ page }) => {
    const health = trackPageHealth(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Tableur" }).click();
    await expect(page.locator(".sheet-grid-wrap")).toBeVisible();
    await expect(page.getByRole("button", { name: "Gras" })).toBeVisible();
    health.assertClean("Tableur");
  });

  test("Tableur — la frappe directe dans la grille garde son premier caractère", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Tableur" }).click();
    await page.locator(".sheet-grid-wrap").waitFor();
    const cell = (c: number, r: number) =>
      page.locator(`.sheet-grid tbody tr[aria-rowindex="${r + 2}"] td[aria-colindex="${c + 2}"]`);
    await cell(0, 0).click();
    await page.keyboard.type("Bonjour");
    await page.keyboard.press("Enter");
    await page.keyboard.type("=1+2");
    await page.keyboard.press("Tab");
    await page.keyboard.type("12,5");
    await page.keyboard.press("Enter");
    await expect(cell(0, 0)).toHaveText("Bonjour");
    await expect(cell(0, 1)).toHaveText("3");
    await expect(cell(1, 1)).toHaveText("12,5");
  });

  test("Présentations — ouverture sans erreur", async ({ page }) => {
    const health = trackPageHealth(page);
    await page.goto("/");
    await page.getByRole("button", { name: /^Présentations? Diapositives/ }).click();
    await expect(page.locator(".sv-stage")).toBeVisible();
    await expect(page.getByRole("button", { name: "Annuler (Ctrl+Z)" })).toBeVisible();
    health.assertClean("Présentations");
  });

  test("PDF — ouverture sans erreur", async ({ page }) => {
    const health = trackPageHealth(page);
    await page.goto("/");
    // Nom exact via une regex ancrée : le bouton "Détecteur" mentionne aussi
    // ".pdf" dans sa description (match par sous-chaîne insensible à la
    // casse sinon => strict mode violation, cf. tests/a11y.spec.ts).
    await page.getByRole("button", { name: /^PDF/ }).click();
    await page.setInputFiles('input[type="file"][accept*="pdf"]', path.join(__dirname, "fixtures", "minimal.pdf"));
    await expect(page.locator(".pdfx-canvas")).toBeVisible();
    await expect(page.getByRole("tab", { name: "Organiser" })).toBeVisible();
    health.assertClean("PDF");
  });

  test("Visuel — A4 : texte, forme, annuler/rétablir, export PNG et PDF, enregistrement et réouverture", async ({
    page,
  }) => {
    test.setTimeout(90_000); // premier chargement du chunk Studio en dev + deux exports
    const health = trackPageHealth(page);
    await page.goto("/");
    await page.getByRole("button", { name: /^Visuel/ }).click();
    await page.getByRole("button", { name: "Créer" }).click();
    const work = page.getByRole("application", { name: "Zone de travail du visuel" });
    await expect(work).toBeVisible({ timeout: 25_000 });
    const nodes = page.locator("[data-node-id]");
    await expect(nodes).toHaveCount(0);

    const box = (await work.boundingBox())!;
    const drag = async (x0: number, y0: number, x1: number, y1: number) => {
      await page.mouse.move(box.x + x0, box.y + y0);
      await page.mouse.down();
      await page.mouse.move(box.x + (x0 + x1) / 2, box.y + (y0 + y1) / 2, { steps: 4 });
      await page.mouse.move(box.x + x1, box.y + y1, { steps: 4 });
      await page.mouse.up();
    };

    // Forme.
    await page.getByRole("button", { name: /^Rectangle/ }).click();
    await drag(150, 150, 320, 260);
    await expect(nodes).toHaveCount(1);

    // Texte (édition sur place).
    await page.getByRole("button", { name: /^Texte/ }).click();
    await drag(150, 300, 400, 360);
    await page.keyboard.type("Attestation de réussite");
    await page.keyboard.press("Escape");
    await expect(nodes).toHaveCount(2);
    await expect(work).toContainText("Attestation de réussite");

    // Annuler / rétablir.
    await page.getByRole("button", { name: "Annuler" }).click();
    await expect(nodes).toHaveCount(1);
    await page.getByRole("button", { name: "Rétablir" }).click();
    await expect(nodes).toHaveCount(2);

    // Export PNG.
    const exportAs = async (format: string) => {
      await page.getByRole("button", { name: "Exporter", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Exporter" });
      await dialog.getByLabel("Format").selectOption(format);
      const dl = page.waitForEvent("download");
      await dialog.getByRole("button", { name: "Exporter", exact: true }).click();
      const file = await dl;
      const target = path.join(os.tmpdir(), `elium-visuel-${Date.now()}-${format}`);
      await file.saveAs(target);
      return { name: file.suggestedFilename(), bytes: await readFile(target) };
    };
    const png = await exportAs("png");
    expect(png.name).toMatch(/\.png$/);
    expect(png.bytes.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(png.bytes.readUInt32BE(16)).toBe(3508); // A4 paysage à 300 dpi
    expect(png.bytes.readUInt32BE(20)).toBe(2480);

    const pdf = await exportAs("pdf");
    expect(pdf.name).toMatch(/\.pdf$/);
    expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    // Enregistrement puis réouverture depuis l'accueil.
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Enregistré" })).toBeVisible();
    await page.goto("/");
    await page.getByText("Visuel sans titre").first().click();
    await expect(page.getByRole("application", { name: "Zone de travail du visuel" })).toBeVisible({ timeout: 25_000 });
    await expect(nodes).toHaveCount(2);
    await expect(page.getByRole("application", { name: "Zone de travail du visuel" })).toContainText(
      "Attestation de réussite",
    );
    health.assertClean("Visuel");
  });

  test("Retouche — peindre, annuler, exporter PNG et PDF, enregistrer et rouvrir", async ({ page }) => {
    test.setTimeout(120_000); // chunk Retouche en dev + deux exports
    const health = trackPageHealth(page);
    await page.goto("/");
    await page.getByRole("button", { name: /^Retouche/ }).click();
    await page.getByRole("dialog", { name: "Nouvelle retouche" }).getByLabel("Format").selectOption("square");
    await page.getByRole("button", { name: "Créer" }).click();
    const work = page.getByRole("application", { name: "Zone de travail de la retouche" });
    await expect(work).toBeVisible({ timeout: 40_000 });
    const box = (await work.boundingBox())!;

    // Trois gestes de pinceau : chacun doit être UNE entrée d'historique.
    for (let i = 0; i < 3; i++) {
      await page.mouse.move(box.x + 120, box.y + 140 + i * 40);
      await page.mouse.down();
      await page.mouse.move(box.x + 260, box.y + 150 + i * 40, { steps: 6 });
      await page.mouse.move(box.x + 380, box.y + 140 + i * 40, { steps: 6 });
      await page.mouse.up();
    }
    await page.getByRole("tab", { name: "Historique" }).click();
    await expect(page.getByText(/3 étapes?/)).toBeVisible();
    await page.getByRole("button", { name: "Annuler" }).first().click();
    await expect(page.getByText(/2 étapes?|2 sur/).or(page.getByText(/Mo sur 256 Mo/))).toBeVisible();
    await page.getByRole("button", { name: "Rétablir" }).first().click();

    const exportAs = async (format: string) => {
      await page.getByRole("button", { name: "Exporter", exact: true }).first().click();
      const dialog = page.getByRole("dialog", { name: "Exporter l'image" });
      await dialog.getByLabel("Format").selectOption(format);
      const dl = page.waitForEvent("download");
      await dialog.getByRole("button", { name: "Exporter", exact: true }).click();
      const file = await dl;
      const target = path.join(os.tmpdir(), `elium-retouche-${Date.now()}-${format}`);
      await file.saveAs(target);
      await expect(dialog.getByText("Export terminé")).toBeVisible();
      await dialog.getByRole("button", { name: "Fermer" }).click();
      return { name: file.suggestedFilename(), bytes: await readFile(target) };
    };
    const png = await exportAs("png");
    expect(png.name).toMatch(/\.png$/);
    expect(png.bytes.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(png.bytes.readUInt32BE(16)).toBe(1080); // carré 1080
    const pdf = await exportAs("pdf");
    expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    await expect(page.getByRole("status").filter({ hasText: "Modifications non enregistrées" })).toBeVisible();
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /^Enregistré$/ })).toBeVisible();
    await page.waitForTimeout(500); // le catalogue est inscrit juste après l'écriture
    await page.goto("/");
    await page.getByText("Visuel sans titre").first().click();
    await expect(page.getByRole("application", { name: "Zone de travail de la retouche" })).toBeVisible({
      timeout: 40_000,
    });
    await page.getByRole("tab", { name: "Historique" }).click();
    await expect(page.getByRole("tab", { name: "Retouche", selected: true })).toBeVisible();
    health.assertClean("Retouche");
  });

  test("Drive (non connecté) — ouverture sans erreur", async ({ page }) => {
    const health = trackPageHealth(page);
    await page.goto("/");
    await page.getByRole("button", { name: /Drive entreprise chiffré/ }).click();
    await expect(page.locator(".dc-auth__panel")).toBeVisible();
    await expect(page.getByRole("button", { name: "Créer un compte" })).toBeVisible();
    health.assertClean("Drive (non connecté)");
  });

  test("Documentation — ouverture sans erreur", async ({ page }) => {
    const health = trackPageHealth(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Documentation", exact: true }).click();
    await expect(page.locator(".doc-body")).toBeVisible();
    await expect(page.getByLabel("Rechercher")).toBeVisible();
    health.assertClean("Documentation");
  });
});
