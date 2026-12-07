/**
 * Elium Studio — galerie de gabarits intégrés + fonctions pures d'instanciation / d'enregistrement.
 *
 * - `TEMPLATES` : 8 gabarits livrés avec l'application (JSON statiques, aucun réseau).
 * - `instantiateTemplate` : copie profonde avec NOUVEAUX ids, re-thématisée avec la charte donnée.
 * - `docToTemplate` : « Enregistrer comme gabarit » (retire tous les assets, garde la mise en page).
 * La persistance des gabarits utilisateur n'est pas ici : ces fonctions restent pures.
 */
import { newId, validateVisualDoc, type VisualDoc } from "../model/doc";
import type { BrandKit, Fill, TextNode, TextBoxStyle, VisualNode } from "../model/nodes";
import fontCatalog from "../../ui/font-catalog.json";
import attestation from "./attestation.json";
import afficheA3 from "./affiche-a3.json";
import linkedin from "./linkedin.json";
import instagram from "./instagram.json";
import story from "./story.json";
import badge from "./badge.json";
import carteVisite from "./carte-visite.json";
import couverturePresentation from "./couverture-presentation.json";

export type TemplateCategory = "attestation" | "affiche" | "reseaux" | "badge" | "carte" | "presentation" | "perso";

export const TEMPLATE_CATEGORY_LABELS: Record<TemplateCategory, string> = {
  attestation: "Attestations",
  affiche: "Affiches",
  reseaux: "Réseaux sociaux",
  badge: "Badges",
  carte: "Cartes",
  presentation: "Présentations",
  perso: "Mes gabarits",
};

export interface Template {
  id: string;
  name: string;
  description: string;
  /** `perso` est réservé aux gabarits enregistrés par l'utilisateur. */
  category: TemplateCategory;
  doc: VisualDoc;
}

export interface UserTemplate extends Template {
  userMade: true;
  /** Date de création (ms depuis l'époque). */
  createdAt: number;
}

export const TEMPLATES: Template[] = [
  attestation,
  afficheA3,
  linkedin,
  instagram,
  story,
  badge,
  carteVisite,
  couverturePresentation,
] as unknown as Template[];

export const templateById = (id: string): Template | undefined => TEMPLATES.find((t) => t.id === id);

// --- Outils internes -----------------------------------------------------------------------------

const deepCopy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Copie profonde du document : ids de pages et de nœuds neufs, `groupId` remappés. */
function cloneWithNewIds(doc: VisualDoc): VisualDoc {
  const copy = deepCopy(doc);
  const idMap = new Map<string, string>();
  for (const p of copy.pages) for (const n of p.layers) idMap.set(n.id, newId());
  for (const p of copy.pages) {
    p.id = newId("p");
    for (const n of p.layers) {
      n.id = idMap.get(n.id)!;
      if (n.groupId) {
        const g = idMap.get(n.groupId);
        if (g) n.groupId = g;
        else delete n.groupId;
      }
    }
  }
  return copy;
}

const HEX = /#[0-9a-fA-F]{3,8}\b/g;

/** `#abc` / `#AABBCC` → `#aabbcc` (clé de comparaison) ; autre chose → minuscules. */
function normColor(c: string): string {
  const v = c.trim().toLowerCase();
  const m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(v);
  return m ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}` : v;
}

const CATEGORY_BY_NAME = new Map<string, string>(
  (fontCatalog as { name: string; category: string }[]).map((f) => [f.name.toLowerCase(), f.category]),
);
const GENERIC: Record<string, string> = { serif: "serif", mono: "monospace", hand: "cursive" };

/** Premier nom de famille d'une pile CSS (sans guillemets). */
export function primaryFamily(stack: string): string {
  const first = stack.split(",")[0] ?? "";
  return first.trim().replace(/^['"]|['"]$/g, "");
}

/** Pile CSS pour une police de la charte (nom seul ou pile déjà complète). */
function fontStack(font: string): string {
  if (font.includes(",")) return font;
  const generic = GENERIC[CATEGORY_BY_NAME.get(font.toLowerCase()) ?? ""] ?? "sans-serif";
  return `'${font}', ${generic}`;
}

function buildMapper(from: BrandKit | undefined, to: BrandKit | undefined) {
  const colors = new Map<string, string>();
  const fonts = new Map<string, string>();
  if (from && to) {
    from.colors.forEach((c, i) => {
      const target = to.colors[i];
      if (typeof target === "string" && target) colors.set(normColor(c), target);
    });
    from.fonts.forEach((f, i) => {
      const target = to.fonts[i];
      if (typeof target === "string" && target) fonts.set(primaryFamily(f).toLowerCase(), fontStack(target));
    });
  }
  const color = (c: string) => colors.get(normColor(c)) ?? c;
  const font = (stack: string) => fonts.get(primaryFamily(stack).toLowerCase()) ?? stack;
  const fill = (f: Fill | undefined): void => {
    if (!f) return;
    if (f.type === "solid") f.color = color(f.color);
    else if (f.type === "linear" || f.type === "radial") for (const s of f.stops) s.color = color(s.color);
  };
  const textStyle = (s: TextBoxStyle) => {
    s.color = color(s.color);
    s.fontFamily = font(s.fontFamily);
    if (s.shadow) s.shadow.color = color(s.shadow.color);
    if (s.stroke) s.stroke.color = color(s.stroke.color);
  };
  return { empty: colors.size === 0 && fonts.size === 0, color, font, fill, textStyle };
}

/** Applique la table couleur/police de la charte du gabarit vers celle fournie (en place sur une copie). */
function rethemeInPlace(doc: VisualDoc, to: BrandKit): void {
  const m = buildMapper(doc.brand, to);
  if (m.empty) return;
  doc.artboard.background = m.color(doc.artboard.background);
  for (const p of doc.pages) {
    if (p.background) p.background = m.color(p.background);
    for (const n of p.layers) {
      if (n.type === "rect" || n.type === "ellipse" || n.type === "path") {
        m.fill(n.fill);
        if (n.stroke) n.stroke.color = m.color(n.stroke.color);
      } else if (n.type === "text") {
        m.textStyle(n.style);
        m.fill(n.fill);
        n.html = n.html.replace(HEX, (c) => m.color(c));
      } else if (n.type === "table") {
        n.color = m.color(n.color);
        n.fontFamily = m.font(n.fontFamily);
      }
      if (n.effects) {
        if (n.effects.shadow) n.effects.shadow.color = m.color(n.effects.shadow.color);
        if (n.effects.outline) n.effects.outline.color = m.color(n.effects.outline.color);
      }
    }
  }
  for (const ts of doc.textStyles ?? []) m.textStyle(ts.style);
}

// --- API publique --------------------------------------------------------------------------------

/**
 * Crée un document neuf à partir d'un gabarit : ids de pages/nœuds neufs (groupes remappés), copie
 * profonde (le gabarit n'est jamais modifié). Avec une charte, les couleurs et polices du gabarit sont
 * remplacées rang pour rang (couleur n de la charte du gabarit → couleur n de la charte donnée).
 */
export function instantiateTemplate(t: Template, brand?: BrandKit): VisualDoc {
  const doc = cloneWithNewIds(t.doc);
  if (brand) {
    rethemeInPlace(doc, brand);
    doc.brand = { colors: [...brand.colors], fonts: [...brand.fonts], logos: [...brand.logos] };
  }
  return validateVisualDoc(doc);
}

/**
 * « Enregistrer comme gabarit » : retire tous les assets (les images deviennent des emplacements vides
 * `assetId: ""`, en gardant position, taille, masque et ajustement), garde charte et styles de texte,
 * ids neufs. Le calque raster d'un document Retouche n'est pas conservé.
 */
export function docToTemplate(doc: VisualDoc, name: string, description = ""): UserTemplate {
  const copy = cloneWithNewIds(doc);
  copy.mode = "design";
  delete copy.raster;
  copy.assets = [];
  if (copy.brand) copy.brand = { colors: [...copy.brand.colors], fonts: [...copy.brand.fonts], logos: [] };
  for (const p of copy.pages) {
    p.layers = p.layers.map((n): VisualNode => {
      if (n.type !== "image") return n;
      const { crop: _crop, alt: _alt, decorative: _decorative, ...rest } = n;
      return { ...rest, assetId: "" };
    });
  }
  return {
    id: newId("tpl"),
    name: name.trim() || "Gabarit sans titre",
    description: description.trim(),
    category: "perso",
    doc: validateVisualDoc(copy),
    userMade: true,
    createdAt: Date.now(),
  };
}

/** Nombre d'emplacements d'image vides (`assetId: ""`) dans tout le document. */
export function placeholderCount(doc: VisualDoc): number {
  let n = 0;
  for (const p of doc.pages) for (const l of p.layers) if (l.type === "image" && !l.assetId) n++;
  return n;
}

/** Zones de texte à remplir : nœuds texte non verrouillés, dans l'ordre des pages puis des calques. */
export function editableTextNodes(doc: VisualDoc): TextNode[] {
  const out: TextNode[] = [];
  for (const p of doc.pages) for (const l of p.layers) if (l.type === "text" && !l.locked) out.push(l);
  return out;
}
