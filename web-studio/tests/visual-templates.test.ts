// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import catalog from "../src/ui/font-catalog.json";
import { validateVisualDoc, type VisualDoc, type VisualPage } from "../src/visual/model/doc";
import type { BrandKit, ImageNode, TextNode, VisualNode } from "../src/visual/model/nodes";
import { artboardPx } from "../src/visual/model/units";
import {
  TEMPLATES,
  docToTemplate,
  editableTextNodes,
  instantiateTemplate,
  placeholderCount,
  primaryFamily,
  templateById,
  type Template,
} from "../src/visual/templates";

// --- Contraste WCAG ------------------------------------------------------------------------------

type RGB = [number, number, number];
function parseHex(c: string): RGB {
  const m = /^#([0-9a-f]{6})$/i.exec(c.trim());
  if (!m) throw new Error(`Couleur non hexadécimale : ${c}`);
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance([r, g, b]: RGB): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
const mix = (top: RGB, bottom: RGB, alpha: number): RGB =>
  [0, 1, 2].map((i) => top[i]! * alpha + bottom[i]! * (1 - alpha)) as RGB;

/**
 * Couleur de fond sous le centre d'un nœud texte : on descend dans l'empilement jusqu'au premier aplat
 * (rect/ellipse plein) qui contient ce point, sinon le fond de la page/de l'artboard. Une image
 * (emplacement vide) sous le texte rend le fond inconnu (`null`) : le test échoue, il faut un aplat entre les deux.
 */
function backgroundUnder(doc: VisualDoc, page: VisualPage, index: number): RGB | null {
  const t = page.layers[index]!;
  const px = t.x + t.w / 2;
  const py = t.y + t.h / 2;
  for (let i = index - 1; i >= 0; i--) {
    const n = page.layers[i]!;
    if (n.type === "group" || !n.visible) continue;
    const inside = px >= n.x && px <= n.x + n.w && py >= n.y && py <= n.y + n.h;
    if (!inside) continue;
    if (n.type === "image") return null;
    if ((n.type === "rect" || n.type === "ellipse") && n.fill.type === "solid") {
      const own = parseHex(n.fill.color);
      if (n.opacity >= 1) return own;
      const below = backgroundUnder(doc, page, i);
      return below ? mix(own, below, n.opacity) : null;
    }
  }
  return parseHex(page.background ?? doc.artboard.background);
}

const nodesOf = (doc: VisualDoc): VisualNode[] => doc.pages.flatMap((p) => p.layers);
const catalogNames = new Set((catalog as { name: string }[]).map((f) => f.name));
const ids = (doc: VisualDoc) => [...doc.pages.map((p) => p.id), ...nodesOf(doc).map((n) => n.id)];

const BRAND: BrandKit = {
  colors: ["#0b5d3b", "#223344", "#ff5a1f", "#101010", "#fafafa"],
  fonts: ["Lora", "Nunito"],
  logos: [],
};

describe("galerie de gabarits intégrés", () => {
  it("expose les 8 gabarits annoncés, avec identifiants uniques et textes français", () => {
    expect(TEMPLATES.map((t) => t.id).sort()).toEqual(
      [
        "affiche-a3",
        "attestation",
        "badge",
        "carte-visite",
        "couverture-presentation",
        "instagram",
        "linkedin",
        "story",
      ].sort(),
    );
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(TEMPLATES.length);
    for (const t of TEMPLATES) {
      expect(t.name.length).toBeGreaterThan(3);
      expect(t.description.length).toBeGreaterThan(20);
      expect(["attestation", "affiche", "reseaux", "badge", "carte", "presentation"]).toContain(t.category);
      expect(templateById(t.id)).toBe(t);
    }
    expect(templateById("inconnu")).toBeUndefined();
  });

  it("garde les formats attendus", () => {
    const size = (id: string) => {
      const a = templateById(id)!.doc.artboard;
      return { w: Math.round(artboardPx(a).w), h: Math.round(artboardPx(a).h), unit: a.unit };
    };
    expect(templateById("attestation")!.doc.artboard).toMatchObject({ width: 297, height: 210, unit: "mm" });
    expect(templateById("affiche-a3")!.doc.artboard).toMatchObject({ width: 297, height: 420, unit: "mm" });
    expect(size("linkedin")).toMatchObject({ w: 1200, h: 628 });
    expect(size("instagram")).toMatchObject({ w: 1080, h: 1080 });
    expect(size("story")).toMatchObject({ w: 1080, h: 1920 });
    expect(templateById("badge")!.doc.artboard).toMatchObject({ width: 85, height: 55, unit: "mm" });
    expect(templateById("carte-visite")!.doc.artboard).toMatchObject({ width: 85, height: 55, unit: "mm" });
    expect(templateById("carte-visite")!.doc.pages).toHaveLength(2);
    expect(size("couverture-presentation")).toMatchObject({ w: 1920, h: 1080 });
  });

  for (const tpl of TEMPLATES) {
    describe(tpl.id, () => {
      const doc = tpl.doc;

      it("passe validateVisualDoc sans aucune perte", () => {
        const validated = validateVisualDoc(JSON.parse(JSON.stringify(doc)));
        expect(validated).toEqual(doc);
        expect(nodesOf(validated).length).toBe(nodesOf(doc).length);
        expect(doc.version).toBe(1);
        expect(doc.mode).toBe("design");
        expect(doc.assets).toEqual([]);
      });

      it("tient dans son artboard", () => {
        const { w, h } = artboardPx(doc.artboard);
        for (const n of nodesOf(doc)) {
          if (n.rotation) continue;
          expect(n.x, `${n.id} x`).toBeGreaterThanOrEqual(-1);
          expect(n.y, `${n.id} y`).toBeGreaterThanOrEqual(-1);
          expect(n.x + n.w, `${n.id} droite`).toBeLessThanOrEqual(w + 1);
          expect(n.y + n.h, `${n.id} bas`).toBeLessThanOrEqual(h + 1);
        }
      });

      it("a des ids uniques et lisibles, des noms parlants et des groupes cohérents", () => {
        const all = ids(doc);
        expect(new Set(all).size).toBe(all.length);
        for (const p of doc.pages) {
          const groups = new Set(p.layers.filter((n) => n.type === "group").map((n) => n.id));
          for (const n of p.layers) {
            expect(n.id).toMatch(/^[a-z]+(-[a-z0-9]+)+$/);
            expect(n.name.trim().length, n.id).toBeGreaterThan(2);
            if (n.groupId) expect(groups.has(n.groupId), `${n.id} → ${n.groupId}`).toBe(true);
          }
          for (const g of groups)
            expect(
              p.layers.some((n) => n.groupId === g),
              `groupe vide ${g}`,
            ).toBe(true);
        }
      });

      it("respecte le contraste texte/fond (≥ 4,5:1)", () => {
        for (const p of doc.pages) {
          p.layers.forEach((n, i) => {
            if (n.type !== "text") return;
            const bg = backgroundUnder(doc, p, i);
            expect(bg, `${n.id} : fond inconnu (image sous le texte)`).not.toBeNull();
            const ratio = contrast(parseHex(n.style.color), bg!);
            expect(ratio, `${n.id} (${n.style.color}) contraste ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
          });
        }
      });

      it("propose des zones de texte éditables et des emplacements d'image", () => {
        const texts = editableTextNodes(doc);
        expect(texts.length).toBeGreaterThanOrEqual(2);
        for (const t of texts) {
          expect(t.html).toMatch(/^(<p>.+?<\/p>)+$/);
          expect(t.style.fontSize).toBeGreaterThan(0);
        }
        expect(placeholderCount(doc)).toBeGreaterThanOrEqual(1);
        for (const n of nodesOf(doc)) if (n.type === "image") expect(n.assetId).toBe("");
      });

      it("n'utilise que des polices du catalogue et une charte complète", () => {
        for (const n of nodesOf(doc))
          if (n.type === "text") expect(catalogNames.has(primaryFamily(n.style.fontFamily)), n.id).toBe(true);
        for (const s of doc.textStyles ?? [])
          expect(catalogNames.has(primaryFamily(s.style.fontFamily)), s.id).toBe(true);
        for (const f of doc.brand!.fonts) expect(catalogNames.has(f), f).toBe(true);
        expect(doc.brand!.colors.length).toBeGreaterThanOrEqual(4);
        expect(doc.textStyles!.length).toBeGreaterThanOrEqual(4);
      });

      it("ne contient aucun base64 ni asset", () => {
        expect(JSON.stringify(tpl)).not.toContain("data:image");
      });
    });
  }

  it("couvre les emplacements attendus par gabarit", () => {
    expect(placeholderCount(templateById("attestation")!.doc)).toBe(1); // logo
    expect(placeholderCount(templateById("affiche-a3")!.doc)).toBe(2); // visuel + logo
    expect(placeholderCount(templateById("badge")!.doc)).toBe(2); // logo + photo
    expect(placeholderCount(templateById("carte-visite")!.doc)).toBe(2); // logo recto + verso
    const names = editableTextNodes(templateById("attestation")!.doc).map((t) => t.id);
    expect(names).toEqual(
      expect.arrayContaining(["t-titre", "t-laureat", "t-formation", "t-lieu-date", "t-signataire-nom"]),
    );
    const badge = editableTextNodes(templateById("badge")!.doc).map((t) => t.id);
    expect(badge).toEqual(expect.arrayContaining(["t-prenom", "t-nom", "t-fonction"]));
  });
});

describe("instantiateTemplate", () => {
  for (const tpl of TEMPLATES) {
    it(`${tpl.id} : ids neufs, structure identique, gabarit intact`, () => {
      const before = JSON.stringify(tpl);
      const doc = instantiateTemplate(tpl);
      expect(JSON.stringify(tpl)).toBe(before);
      const oldIds = new Set(ids(tpl.doc));
      const newIds = ids(doc);
      expect(new Set(newIds).size).toBe(newIds.length);
      for (const id of newIds) expect(oldIds.has(id), id).toBe(false);
      expect(doc.pages.length).toBe(tpl.doc.pages.length);
      expect(nodesOf(doc).length).toBe(nodesOf(tpl.doc).length);
      expect(doc.artboard).toEqual(tpl.doc.artboard);
      expect(doc.brand).toEqual(tpl.doc.brand);
      // Les ids neufs remplacent bien les anciens sans toucher au reste.
      nodesOf(doc).forEach((n, i) => {
        const o = nodesOf(tpl.doc)[i]!;
        expect({ ...n, id: "", groupId: undefined }).toEqual({ ...o, id: "", groupId: undefined });
      });
      // groupId cohérent : ils pointent tous vers un GroupNode de la même page, au même regroupement que l'original.
      doc.pages.forEach((p, pi) => {
        const groupIds = new Set(p.layers.filter((n) => n.type === "group").map((n) => n.id));
        const orig = tpl.doc.pages[pi]!;
        p.layers.forEach((n, i) => {
          const o = orig.layers[i]!;
          expect(!!n.groupId).toBe(!!o.groupId);
          if (n.groupId) expect(groupIds.has(n.groupId)).toBe(true);
        });
        // Deux membres du même groupe d'origine restent dans le même groupe.
        const sameGroup = (a: VisualNode[], i: number, j: number) => !!a[i]!.groupId && a[i]!.groupId === a[j]!.groupId;
        for (let i = 0; i < p.layers.length; i++)
          for (let j = i + 1; j < p.layers.length; j++)
            expect(sameGroup(p.layers, i, j)).toBe(sameGroup(orig.layers, i, j));
      });
      // Deux instanciations ne partagent aucun id.
      const again = ids(instantiateTemplate(tpl));
      expect(again.some((id) => new Set(newIds).has(id))).toBe(false);
    });
  }

  it("les gabarits à groupes en ont bien (attestation)", () => {
    const doc = instantiateTemplate(templateById("attestation")!);
    expect(doc.pages[0]!.layers.filter((n) => n.type === "group").length).toBeGreaterThanOrEqual(2);
  });

  it("re-thématise couleurs et polices avec la charte fournie", () => {
    const tpl = templateById("attestation")!;
    const doc = instantiateTemplate(tpl, BRAND);
    const text = JSON.stringify(doc);
    const original = tpl.doc.brand!;
    // Aucune ancienne couleur de charte ne subsiste ; les nouvelles sont là.
    for (const c of original.colors) expect(text.toLowerCase()).not.toContain(c.toLowerCase());
    for (const c of BRAND.colors) expect(text.toLowerCase()).toContain(c.toLowerCase());
    expect(doc.artboard.background).toBe(BRAND.colors[4]);
    const titre = nodesOf(doc).find((n) => n.type === "text" && n.name === "Titre") as TextNode;
    expect(titre.style.color).toBe(BRAND.colors[0]);
    expect(primaryFamily(titre.style.fontFamily)).toBe("Lora");
    expect(titre.style.fontFamily).toContain("serif");
    const corps = nodesOf(doc).find((n) => n.type === "text" && n.name === "Mention d’introduction") as TextNode;
    expect(primaryFamily(corps.style.fontFamily)).toBe("Nunito");
    expect(doc.brand).toEqual(BRAND);
    for (const s of doc.textStyles!) expect(["Lora", "Nunito"]).toContain(primaryFamily(s.style.fontFamily));
    // Le gabarit d'origine n'a pas bougé.
    expect(JSON.stringify(tpl)).toContain(original.colors[0]!);
  });

  it("re-thématise aussi le fond de page (carte de visite) et reste valide", () => {
    const tpl = templateById("carte-visite")!;
    const doc = instantiateTemplate(tpl, BRAND);
    expect(doc.pages[0]!.background).toBe(BRAND.colors[0]);
    expect(validateVisualDoc(doc)).toEqual(doc);
  });

  it("une charte partielle ne touche que les rangs fournis", () => {
    const tpl = templateById("linkedin")!;
    const doc = instantiateTemplate(tpl, { colors: ["#112233"], fonts: [], logos: [] });
    const text = JSON.stringify(doc).toLowerCase();
    expect(text).toContain("#112233");
    expect(text).not.toContain(tpl.doc.brand!.colors[0]!.toLowerCase());
    expect(text).toContain(tpl.doc.brand!.colors[1]!.toLowerCase());
  });

  it("applique aussi la charte à tous les gabarits sans produire de document invalide", () => {
    for (const tpl of TEMPLATES) {
      const doc = instantiateTemplate(tpl, BRAND);
      expect(validateVisualDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    }
  });
});

describe("docToTemplate", () => {
  const HASH = "a".repeat(64);
  const withAssets = (): VisualDoc => {
    const doc = instantiateTemplate(templateById("badge")!);
    doc.assets = [{ id: HASH, name: "photo.png", mime: "image/png", size: 12, width: 100, height: 100, kind: "image" }];
    doc.brand = { colors: ["#111111"], fonts: ["Inter"], logos: [HASH] };
    doc.pages[0]!.layers = doc.pages[0]!.layers.map((n) =>
      n.type === "image"
        ? ({
            ...n,
            assetId: HASH,
            alt: "Portrait",
            crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
            decorative: true,
          } as ImageNode)
        : n,
    );
    return doc;
  };

  it("retire tout asset, garde position, taille, masque et charte", () => {
    const src = withAssets();
    const photoBefore = src.pages[0]!.layers.find((n) => n.name === "Photo") as ImageNode;
    const tpl = docToTemplate(src, "  Mon badge ", "Avec ma charte");
    expect(tpl.userMade).toBe(true);
    expect(typeof tpl.createdAt).toBe("number");
    expect(tpl.name).toBe("Mon badge");
    expect(tpl.description).toBe("Avec ma charte");
    expect(tpl.doc.assets).toEqual([]);
    expect(tpl.doc.brand!.logos).toEqual([]);
    expect(tpl.doc.brand!.colors).toEqual(["#111111"]);
    expect(tpl.doc.textStyles).toEqual(src.textStyles);
    const imgs = nodesOf(tpl.doc).filter((n): n is ImageNode => n.type === "image");
    expect(imgs.length).toBe(2);
    for (const n of imgs) {
      expect(n.assetId).toBe("");
      expect(n.alt).toBeUndefined();
      expect(n.crop).toBeUndefined();
    }
    const photo = imgs.find((n) => n.name === "Photo")!;
    expect(photo).toMatchObject({
      x: photoBefore.x,
      y: photoBefore.y,
      w: photoBefore.w,
      h: photoBefore.h,
      mask: photoBefore.mask,
      fit: "cover",
    });
    expect(placeholderCount(tpl.doc)).toBe(2);
    expect(JSON.stringify(tpl)).not.toContain(HASH);
    expect(JSON.stringify(tpl)).not.toContain("data:image");
    expect(validateVisualDoc(tpl.doc)).toEqual(tpl.doc);
    // Le document source n'est pas modifié.
    expect(src.assets).toHaveLength(1);
    expect((src.pages[0]!.layers.find((n) => n.name === "Photo") as ImageNode).assetId).toBe(HASH);
  });

  it("renouvelle les ids et remappe les groupes", () => {
    const src = withAssets();
    const tpl = docToTemplate(src, "Test");
    const oldIds = new Set(ids(src));
    for (const id of ids(tpl.doc)) expect(oldIds.has(id)).toBe(false);
    expect(tpl.id).not.toBe("");
    const p = tpl.doc.pages[0]!;
    const groups = new Set(p.layers.filter((n) => n.type === "group").map((n) => n.id));
    expect(groups.size).toBeGreaterThan(0);
    for (const n of p.layers) if (n.groupId) expect(groups.has(n.groupId)).toBe(true);
  });

  it("n'emporte jamais le calque raster ni de base64 d'un document Retouche", () => {
    const src = withAssets();
    src.mode = "retouch";
    src.raster = { layers: [{ data: "data:image/png;base64,AAAA" }] };
    const tpl = docToTemplate(src, "Retouche");
    expect(tpl.doc.mode).toBe("design");
    expect(tpl.doc.raster).toBeUndefined();
    expect(JSON.stringify(tpl)).not.toContain("data:image");
  });

  it("un gabarit enregistré s'instancie à nouveau", () => {
    const tpl = docToTemplate(withAssets(), "Cycle");
    const doc = instantiateTemplate(tpl as Template);
    expect(placeholderCount(doc)).toBe(2);
    expect(nodesOf(doc).length).toBe(nodesOf(tpl.doc).length);
  });
});
