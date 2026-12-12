// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Menu, { menuPlacement, type MenuItem } from "../src/ui/Menu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("menuPlacement — le menu ne se cache jamais sous la pastille ni hors de l'écran", () => {
  const trigger = (top: number) => ({ top, bottom: top + 28 });

  it("s'ouvre vers le bas quand la place suffit", () => {
    expect(menuPlacement(200, trigger(100), 800)).toEqual({ up: false, maxHeight: undefined });
  });
  it("se retourne vers le haut près du bas de l'écran (zone de la pastille réservée)", () => {
    // 200 px de liste, bouton à 540 → il reste 800-568-56 = 176 px en bas, 532 en haut.
    expect(menuPlacement(200, trigger(540), 800)).toEqual({ up: true, maxHeight: undefined });
  });
  it("réserve la zone de la pastille : tout juste assez de place sans elle ne suffit pas", () => {
    // Sans réserve : 800 - 568 = 232 ≥ 200 ; avec la réserve de 56 px il en reste 176 < 200.
    expect(menuPlacement(200, trigger(540), 800).up).toBe(true);
  });
  it("reste en bas quand le haut n'offre pas plus de place", () => {
    expect(menuPlacement(300, trigger(40), 400).up).toBe(false);
  });
  it("borne la hauteur (défilement interne) quand aucun côté ne suffit", () => {
    const p = menuPlacement(600, trigger(150), 400);
    expect(p.maxHeight).toBeGreaterThanOrEqual(120);
    expect(p.maxHeight).toBeLessThan(600);
  });
});

describe("Menu", () => {
  const items: MenuItem[] = [
    { id: "open", label: "Ouvrir", onSelect: vi.fn() },
    { id: "rename", label: "Renommer", onSelect: vi.fn() },
    { id: "trash", label: "Mettre à la corbeille", danger: true, separator: true, onSelect: vi.fn() },
  ];

  function open(listHeight: number, triggerTop: number, viewport: number) {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(viewport);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const isList = this.getAttribute("role") === "menu";
      const top = isList ? 0 : triggerTop;
      const height = isList ? listHeight : 28;
      return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON: () => ({}) };
    });
    render(<Menu label="Actions pour Visuel" trigger="…" items={items} />);
    fireEvent.click(screen.getByRole("button", { name: "Actions pour Visuel" }));
    return screen.getByRole("menu");
  }

  it("se retourne vers le haut près du bas de l'écran", () => {
    expect(open(200, 540, 800).className).toContain("el-menu__list--up");
  });
  it("reste sous le bouton quand la place suffit", () => {
    expect(open(200, 100, 800).className).not.toContain("el-menu__list--up");
  });
  it("Fin sélectionne le dernier élément et Entrée le déclenche ; Début revient au premier", () => {
    const menu = open(200, 100, 800);
    fireEvent.keyDown(menu, { key: "End" });
    expect(screen.getByRole("menuitem", { name: "Mettre à la corbeille" }).className).toContain("is-active");
    fireEvent.keyDown(menu, { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "Ouvrir" }).className).toContain("is-active");
    fireEvent.keyDown(menu, { key: "End" });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(items[2]!.onSelect).toHaveBeenCalledTimes(1);
  });
});
