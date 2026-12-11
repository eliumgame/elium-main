import { test, expect, type Page } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

/**
 * Benchmark reproductible (Chromium réel) : un visuel A4 paysage de N objets mélangés (formes + texte), ouvert par
 * import `.elium`, puis un déplacement continu (≈ 90 mouvements) pendant lequel on mesure les images rendues
 * (requestAnimationFrame). Cible du cahier des charges : 1 000 objets ≥ 30 images/s ; 5 000 en dégradation gracieuse
 * (pas de blocage > 1 s, la vue reste utilisable).
 *
 * Lancer : `npx playwright test visual-perf.spec.ts`. Les mesures sont écrites dans la sortie (« [perf] »).
 */
async function makeFile(n: number): Promise<string> {
  // DOMPurify (assainissement du texte) a besoin d'un DOM : on en fournit un côté Node AVANT de charger le modèle.
  (globalThis as { window?: unknown }).window ??= new JSDOM("").window;
  const { createVisualDoc, newEllipse, newRect, newText } = await import("../src/visual/model/doc");
  const { addNodes } = await import("../src/visual/model/ops");
  const { visualToEliumFile } = await import("../src/visual/format/eliumVisual");
  const { writeEliumPackage } = await import("../src/format/elium-package");
  let doc = createVisualDoc();
  const pid = doc.pages[0]!.id;
  const nodes = [];
  for (let i = 0; i < n; i++) {
    const x = (i % 50) * 22;
    const y = Math.floor(i / 50) * 22 + 10;
    if (i % 10 === 0) nodes.push(newText(x, y, 60, 18, `<p>N°${i}</p>`));
    else if (i % 3 === 0) nodes.push(newEllipse(x, y, 18, 18));
    else nodes.push(newRect(x, y, 18, 18, i % 2 ? "#bfdbfe" : "#fde68a"));
  }
  doc = addNodes(doc, pid, nodes);
  const bytes = await writeEliumPackage(await visualToEliumFile(doc, `Bench ${n}`, new Map()));
  const file = path.join(os.tmpdir(), `elium-bench-${n}-${Date.now()}.elium`);
  await writeFile(file, bytes);
  return file;
}

async function measureDrag(page: Page, from: { x: number; y: number }) {
  await page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __run: boolean };
    w.__frames = [];
    w.__run = true;
    const tick = (t: number) => {
      if (!w.__run) return;
      w.__frames.push(t);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const t0 = Date.now();
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 90; i++) await page.mouse.move(from.x + i * 3, from.y + i * 1.5);
  await page.mouse.up();
  const elapsed = (Date.now() - t0) / 1000;
  const frames = await page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __run: boolean };
    w.__run = false;
    return w.__frames;
  });
  const gaps = frames.slice(1).map((t, i) => t - frames[i]!);
  const worst = Math.max(0, ...gaps);
  return { fps: frames.length / Math.max(elapsed, 0.001), worst, frames: frames.length, elapsed };
}

for (const n of [1000, 5000]) {
  test(`Visuel — déplacement avec ${n} objets`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.route("**/api/site/policy", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: '{"deployed":false}' }),
    );
    const file = await makeFile(n);
    await page.goto("/");
    await page.locator('input[type="file"][accept*=".elium"]').setInputFiles(file);
    const work = page.getByRole("application", { name: "Zone de travail du visuel" });
    await expect(work).toBeVisible({ timeout: 60_000 });
    await expect(page.locator("[data-node-id]").first()).toBeVisible({ timeout: 60_000 });
    const count = await page.locator("[data-node-id]").count();
    expect(count).toBeGreaterThan(0);

    // Sélectionne un objet (le premier rectangle visible) puis le déplace.
    const target = page.locator(".vs-node--rect").first();
    await target.click();
    const b = (await target.boundingBox())!;
    const solo = await measureDrag(page, { x: b.x + b.width / 2, y: b.y + b.height / 2 });
    console.log(
      `[perf] ${n} objets (${count} montés) — déplacement d'un objet : ${solo.fps.toFixed(0)} images/s, pire intervalle ${solo.worst.toFixed(0)} ms`,
    );

    // Pire cas : tout sélectionner et déplacer en bloc.
    await page.keyboard.press("Control+a");
    const b2 = (await page.locator(".vs-node--rect").first().boundingBox())!;
    const all = await measureDrag(page, { x: b2.x + b2.width / 2, y: b2.y + b2.height / 2 });
    console.log(
      `[perf] ${n} objets — déplacement de toute la sélection : ${all.fps.toFixed(0)} images/s, pire intervalle ${all.worst.toFixed(0)} ms`,
    );

    if (n <= 1000)
      expect(solo.fps, "1 000 objets : au moins 30 images/s pendant un déplacement").toBeGreaterThanOrEqual(30);
    else expect(solo.worst, "5 000 objets : pas de gel d'une seconde").toBeLessThan(1000);
  });
}
