// @vitest-environment jsdom
/**
 * Elium Studio — moteur d'export (text-layout, SVG, raster, PDF). Pas de canevas natif sous Node :
 * le texte est testé avec une mesure factice déterministe, le raster avec un canevas qui enregistre
 * ses appels, le PDF en relisant le fichier produit avec pdf-lib.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PDFDocument } from "pdf-lib";
import {
  createVisualDoc,
  newEllipse,
  newImage,
  newRect,
  newShape,
  newTable,
  newText,
  newChart,
  type VisualDoc,
} from "../src/visual/model/doc";
import type { AssetRef } from "../src/visual/model/assets";
import type { VisualNode } from "../src/visual/model/nodes";
import { pdfPageSizePt, rasterSize } from "../src/visual/model/units";
import {
  layoutText,
  parseRichText,
  baseRunStyle,
  sanitizeColor,
  sanitizeFontFamily,
  type MeasureFn,
} from "../src/visual/io/text-layout";
import { pageToSvg, xmlEscape, isKnownFont } from "../src/visual/io/svg";
import {
  imagePlacement,
  linearGradientPoints,
  transformPathData,
  geometryOf,
  withAlpha,
  lineWithArrows,
} from "../src/visual/io/render-canvas";
import { assertExportSize, exportRaster, exportSvg, ExportError, type ExportEnv } from "../src/visual/io/export";
import { cropMarkSegments, exportPdf, pdfRasterSize } from "../src/visual/io/pdf";
import { baseTextStyle } from "../src/visual/model/doc";

// --- Outils de test ------------------------------------------------------------------------------

/** Chaque caractère fait la moitié de la taille de police (déterministe, indépendant de la police). */
const measure: MeasureFn = (text, font) => {
  const m = /(\d+(?:\.\d+)?)px/.exec(font);
  return [...text].length * (parseFloat(m![1]!) / 2);
};

const style = (over = {}) => baseTextStyle({ fontSize: 10, lineHeight: 1, ...over }); // 5 px par caractère, 10 px par ligne

interface Call {
  op: string;
  args: unknown[];
}

/** Contexte 2d factice : enregistre appels de méthodes et affectations de propriétés. */
function fakeCtx(calls: Call[]) {
  const state: Record<string, unknown> = {
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    font: "",
    fillStyle: "",
  };
  return new Proxy(
    {},
    {
      get(_t, p: string) {
        if (p in state) return state[p];
        return (...args: unknown[]) => {
          calls.push({ op: p, args });
          if (p === "measureText") return { width: measure(String(args[0]), String(state["font"])) };
          if (p === "createLinearGradient" || p === "createRadialGradient") return { addColorStop: () => undefined };
          return undefined;
        };
      },
      set(_t, p: string, v) {
        calls.push({ op: `set:${p}`, args: [v] });
        state[p] = v;
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
}

// 1×1 PNG valide ; JPEG minimal (en-têtes suffisants pour pdf-lib : SOF0 1×1, 3 composantes).
const PNG_1x1 = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const JPEG_1x1 = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03,
  0x11, 0x01, 0xff, 0xd9,
]);

interface FakeEnv extends ExportEnv {
  canvases: { w: number; h: number; calls: Call[] }[];
}

function fakeEnv(
  images: Record<string, { width: number; height: number }> = {},
  bytes: Record<string, Uint8Array> = {},
): FakeEnv {
  const canvases: FakeEnv["canvases"] = [];
  return {
    canvases,
    getAssetImage: async (h) => images[h] as unknown as ImageBitmap | undefined,
    getAssetBytes: async (h) => bytes[h],
    createCanvas(w, h) {
      const calls: Call[] = [];
      canvases.push({ w, h, calls });
      const ctx = fakeCtx(calls);
      return {
        width: w,
        height: h,
        getContext: () => ctx,
        toBlob: (cb: (b: Blob | null) => void, type?: string) =>
          cb(new Blob([type === "image/jpeg" ? JPEG_1x1 : PNG_1x1], { type })),
      } as never;
    },
  };
}

const px = (w = 100, h = 100) => createVisualDoc({ unit: "px", width: w, height: h, dpi: 72, bleed: 0 });
const withNodes = (doc: VisualDoc, ...nodes: VisualNode[]): VisualDoc => {
  doc.pages[0]!.layers.push(...nodes);
  return doc;
};
const parseSvg = (svg: string) => new DOMParser().parseFromString(svg, "image/svg+xml");

// --- text-layout ---------------------------------------------------------------------------------

describe("text-layout", () => {
  const box = { w: 100, h: 100 };

  it("coupe en lignes selon la largeur mesurée", () => {
    const l = layoutText("<p>aaaa bbbb cccc dddd</p>", style(), { w: 50, h: 100 }, measure); // 10 caractères par ligne
    expect(l.lines.map((x) => x.runs.map((r) => r.text).join(""))).toEqual(["aaaa bbbb", "cccc dddd"]);
    expect(l.lines[1]!.top).toBe(10);
    expect(l.contentHeight).toBe(20);
    expect(l.overflow).toBe(false);
  });

  it("coupe un mot plus long que la ligne", () => {
    const l = layoutText("<p>abcdefghijkl</p>", style(), { w: 25, h: 100 }, measure); // 5 caractères
    expect(l.lines.map((x) => x.runs[0]!.text)).toEqual(["abcde", "fghij", "kl"]);
  });

  it("aligne à droite, au centre et justifie sauf la dernière ligne", () => {
    const right = layoutText("<p>abcd</p>", style({ align: "right" }), box, measure);
    expect(right.lines[0]!.runs[0]!.x).toBe(80); // 100 - 4×5
    const center = layoutText("<p>abcd</p>", style({ align: "center" }), box, measure);
    expect(center.lines[0]!.runs[0]!.x).toBe(40);
    const just = layoutText("<p>aa bb cc dd ee</p>", style({ align: "justify" }), { w: 40, h: 100 }, measure); // 8 caractères
    const first = just.lines[0]!;
    expect(first.runs[0]!.x).toBe(0);
    const last = first.runs[first.runs.length - 1]!;
    expect(last.x + last.width).toBeCloseTo(40, 5); // colle au bord droit
    const final = just.lines[just.lines.length - 1]!;
    expect(final.runs[0]!.x).toBe(0);
    expect(final.width).toBeLessThan(40);
  });

  it("applique l'interligne et l'alignement vertical", () => {
    const top = layoutText("<p>a</p><p>b</p>", style({ lineHeight: 2 }), box, measure);
    expect(top.lines[1]!.top).toBe(20);
    expect(top.contentHeight).toBe(40);
    const mid = layoutText("<p>a</p>", style({ valign: "middle" }), box, measure);
    expect(mid.offsetY).toBe(45);
    const bot = layoutText("<p>a</p>", style({ valign: "bottom" }), box, measure);
    expect(bot.lines[0]!.top).toBe(90);
  });

  it("signale le débordement sans couper ni décaler", () => {
    const l = layoutText("<p>a</p><p>b</p><p>c</p>", style({ valign: "middle" }), { w: 100, h: 15 }, measure);
    expect(l.overflow).toBe(true);
    expect(l.lines).toHaveLength(3);
    expect(l.offsetY).toBe(0);
  });

  it("lit gras, italique, souligné, barré, couleur, police et taille", () => {
    const html =
      "<p>a<b>b</b><i>c</i><u>d</u><s>e</s><span style=\"color:#ff0000;font-family:'Lora', serif;font-size:20px\">f</span></p>";
    const l = layoutText(html, style(), box, measure);
    const runs = l.lines[0]!.runs;
    expect(runs.map((r) => r.text)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(runs[1]!.bold).toBe(true);
    expect(runs[2]!.italic).toBe(true);
    expect(runs[3]!.underline).toBe(true);
    expect(runs[4]!.strike).toBe(true);
    expect(runs[5]!.color).toBe("#ff0000");
    expect(runs[5]!.fontSize).toBe(20);
    expect(runs[5]!.fontFamily).toContain("Lora");
    expect(runs[5]!.font).toBe("400 20px 'Lora', serif");
  });

  it("réduit exposants et indices et décale leur ligne de base", () => {
    const l = layoutText("<p>x<sup>2</sup><sub>i</sub></p>", style({ fontSize: 20 }), box, measure);
    const [x, sup, sub] = l.lines[0]!.runs;
    expect(sup!.fontSize).toBeCloseTo(14);
    expect(sup!.y).toBeLessThan(x!.y);
    expect(sub!.y).toBeGreaterThan(x!.y);
  });

  it("conserve les liens et gère les sauts de ligne forcés", () => {
    const l = layoutText('<p>un<br>deux <a href="https://exemple.fr">lien</a></p>', style(), box, measure);
    expect(l.lines).toHaveLength(2);
    expect(l.lines[1]!.runs.find((r) => r.link)?.link).toBe("https://exemple.fr");
    const trailing = layoutText("<p>un<br></p>", style(), box, measure);
    expect(trailing.lines).toHaveLength(1);
  });

  it("produit puces et numérotation avec retrait", () => {
    const l = layoutText("<ul><li>un</li><li>deux</li></ul><ol><li>a</li><li>b</li></ol>", style(), box, measure);
    const markers = l.lines.map((x) => x.runs.find((r) => r.marker)?.text);
    expect(markers).toEqual(["•", "•", "1.", "2."]);
    const textRun = l.lines[0]!.runs.find((r) => !r.marker)!;
    expect(textRun.x).toBeGreaterThan(0);
    const marker = l.lines[0]!.runs[0]!;
    expect(marker.x + marker.width).toBeLessThanOrEqual(textRun.x);
  });

  it("gère l'espacement des lettres dans la mesure", () => {
    const l = layoutText("<p>abcd</p>", style({ letterSpacing: 2 }), box, measure);
    expect(l.lines[0]!.width).toBe(4 * 5 + 4 * 2);
  });

  it("garde une ligne pour un paragraphe vide et ne plante pas sur un HTML vide", () => {
    expect(layoutText("<p></p>", style(), box, measure).lines).toHaveLength(1);
    expect(layoutText("", style(), box, measure).lines).toHaveLength(1);
  });

  it("assainit couleurs et polices (aucune url(), aucun guillemet)", () => {
    expect(sanitizeColor("url(https://evil/x.svg#a)")).toBe("#000000");
    expect(sanitizeColor('red" onload="x')).toBe("#000000");
    expect(sanitizeColor("rgba(1, 2, 3, 0.5)")).toBe("rgba(1, 2, 3, 0.5)");
    expect(sanitizeFontFamily('x"/><script>')).toContain("Inter");
    const p = parseRichText('<p style="color:url(javascript:1)">a</p>', baseRunStyle(baseTextStyle()));
    expect(p[0]!.spans[0]!.style.color).toBe("#0f172a");
  });
});

// --- Fonctions pures de rendu --------------------------------------------------------------------

describe("géométrie pure", () => {
  it("calcule le placement des images cover / contain / fill et le recadrage", () => {
    const cover = imagePlacement(200, 100, undefined, "cover", 100, 100);
    expect(cover).toMatchObject({ sx: 50, sy: 0, sw: 100, sh: 100, dx: 0, dy: 0, dw: 100, dh: 100 });
    const contain = imagePlacement(200, 100, undefined, "contain", 100, 100);
    expect(contain).toMatchObject({ dx: 0, dy: 25, dw: 100, dh: 50 });
    const fill = imagePlacement(200, 100, undefined, "fill", 50, 80);
    expect(fill).toMatchObject({ sw: 200, sh: 100, dw: 50, dh: 80 });
    const crop = imagePlacement(200, 100, { x: 0.5, y: 0, w: 0.5, h: 1 }, "fill", 100, 100);
    expect(crop).toMatchObject({ sx: 100, sw: 100 });
  });

  it("oriente les dégradés linéaires comme CSS", () => {
    const toRight = linearGradientPoints(90, 100, 50);
    expect(toRight.x1).toBeCloseTo(0);
    expect(toRight.x2).toBeCloseTo(100);
    expect(toRight.y1).toBeCloseTo(25);
    const toTop = linearGradientPoints(0, 100, 50);
    expect(toTop.y1).toBeCloseTo(50);
    expect(toTop.y2).toBeCloseTo(0);
  });

  it("transforme les chemins SVG (absolus, relatifs, arcs) et refuse le malformé", () => {
    expect(transformPathData("M0,0 L10,10 Z", 2, 3, 1, 1)).toBe("M1 1 L21 31 Z");
    expect(transformPathData("m1 1 l2 2 h3 v4", 2, 2)).toBe("m2 2 l4 4 h6 v8");
    expect(transformPathData("M0 0 A5 5 0 011 1", 2, 2)).toBe("M0 0 A10 10 0 0 1 2 2");
    expect(transformPathData("M0 0 L 10", 1, 1)).toBeNull();
    expect(transformPathData("L5 5", 1, 1)).toBe("L5 5");
    expect(transformPathData('M0 0 "><script>', 1, 1)).toBeNull();
  });

  it("donne une géométrie pour chaque forme et raccourcit les lignes à flèche", () => {
    const heart = newShape("heart", 0, 0, 100, 100);
    expect(geometryOf(heart)?.kind).toBe("path");
    const star = newShape("star", 0, 0, 100, 100);
    expect(geometryOf(star)?.kind).toBe("poly");
    const arrow = newShape("arrow", 0, 0, 100, 10);
    const g = geometryOf(arrow);
    expect(g?.kind).toBe("line");
    if (g?.kind === "line" && arrow.type === "path" && arrow.stroke) {
      const l = lineWithArrows(g, arrow.stroke);
      expect(l.heads).toHaveLength(1);
      expect(l.x2).toBeLessThan(g.x2);
    }
  });

  it("ajoute une opacité aux couleurs", () => {
    expect(withAlpha("#000000", 0.5)).toBe("rgba(0,0,0,0.5)");
    expect(withAlpha("rgba(255,0,0,0.5)", 0.5)).toBe("rgba(255,0,0,0.25)");
  });
});

// --- SVG -----------------------------------------------------------------------------------------

describe("pageToSvg", () => {
  it("produit un SVG bien formé aux dimensions de l'artboard, avec un <g transform> par nœud", () => {
    const r = newRect(10, 20, 30, 40, "#ff0000");
    const e = newEllipse(0, 0, 50, 50, "#00ff00");
    e.rotation = 45;
    const { svg, warnings } = pageToSvg(withNodes(px(200, 100), r, e), 0);
    const d = parseSvg(svg);
    expect(d.getElementsByTagName("parsererror")).toHaveLength(0);
    const root = d.documentElement;
    expect(root.getAttribute("width")).toBe("200");
    expect(root.getAttribute("viewBox")).toBe("0 0 200 100");
    const groups = Array.from(root.children).filter((c) => c.tagName === "g");
    expect(groups).toHaveLength(2);
    expect(groups[0]!.getAttribute("transform")).toBe("translate(10 20)");
    expect(groups[1]!.getAttribute("transform")).toContain("rotate(45)");
    expect(groups[0]!.querySelector("rect")!.getAttribute("fill")).toBe("rgb(255,0,0)");
    expect(groups[1]!.querySelector("ellipse")).not.toBeNull();
    expect(warnings).toEqual([]);
  });

  it("utilise de vraies unités physiques pour un document en mm et agrandit avec le fond perdu", () => {
    const doc = createVisualDoc({ presetId: "business-card" }); // 85×55 mm, fond perdu 3 mm
    const root = parseSvg(pageToSvg(doc, 0, { withBleed: true }).svg).documentElement;
    expect(root.getAttribute("width")).toBe("91mm");
    expect(root.getAttribute("height")).toBe("61mm");
    const vb = root.getAttribute("viewBox")!.split(" ").map(Number);
    expect(vb[0]).toBeCloseTo(-11.339, 2);
    const plain = parseSvg(pageToSvg(doc, 0).svg).documentElement;
    expect(plain.getAttribute("width")).toBe("85mm");
  });

  it("écrit des dégradés avec des identifiants uniques", () => {
    const a = newRect(0, 0, 50, 50);
    a.fill = {
      type: "linear",
      angle: 90,
      stops: [
        { offset: 0, color: "#000000" },
        { offset: 1, color: "#ffffff" },
      ],
    };
    const b = newRect(0, 0, 50, 50);
    b.fill = {
      type: "radial",
      stops: [
        { offset: 0, color: "rgba(255,0,0,0.5)" },
        { offset: 1, color: "#0000ff" },
      ],
    };
    const d = parseSvg(pageToSvg(withNodes(px(), a, b), 0).svg);
    const ids = Array.from(d.querySelectorAll("[id]")).map((x) => x.getAttribute("id"));
    expect(new Set(ids).size).toBe(ids.length);
    expect(d.querySelector("linearGradient")).not.toBeNull();
    expect(d.querySelector("radialGradient stop")!.getAttribute("stop-opacity")).toBe("0.5");
    const fills = Array.from(d.querySelectorAll("rect")).map((r) => r.getAttribute("fill"));
    for (const id of ids) expect(fills.some((f) => f === `url(#${id})`)).toBe(true);
  });

  it("échappe le XML : noms, textes, alt, liens et couleurs hostiles", () => {
    const t = newText(0, 0, 2000, 50, "<p>x</p>");
    t.html = '<p>a &lt;script&gt;alert(1)&lt;/script&gt; &amp; "b"</p>';
    t.name = '"><script>alert(1)</script><g a="';
    const r = newRect(0, 0, 10, 10);
    r.name = "]]><!-- & -->";
    r.fill = { type: "solid", color: 'url(https://evil.example/x.svg#a)" onload="alert(1)' };
    const { svg } = pageToSvg(withNodes(px(), t, r), 0, { measure });
    const d = parseSvg(svg);
    expect(d.getElementsByTagName("parsererror")).toHaveLength(0);
    expect(d.getElementsByTagName("script")).toHaveLength(0);
    expect(svg).not.toContain("evil.example");
    expect(svg).not.toContain("<script");
    const names = Array.from(d.querySelectorAll("[data-name]")).map((g) => g.getAttribute("data-name"));
    expect(names).toContain('"><script>alert(1)</script><g a="');
    expect(d.querySelector("text")!.textContent).toBe('a <script>alert(1)</script> & "b"');
    expect(xmlEscape("a<b>&\"'\u0001")).toBe("a&lt;b&gt;&amp;&quot;&apos;");
  });

  it("n'écrit que des liens sûrs", () => {
    const t = newText(0, 0, 100, 50);
    t.html = '<p><a href="javascript:alert(1)">x</a> <a href="https://ok.fr/?a=1&b=2">y</a></p>';
    const { svg } = pageToSvg(withNodes(px(), t), 0, { measure });
    expect(svg).not.toContain("javascript:");
    expect(svg).toContain("https://ok.fr/?a=1&amp;b=2");
  });

  it("émet le texte en <text>/<tspan> avec la police, la taille et le style", () => {
    const t = newText(5, 5, 200, 80, "<p>Bonjour <b>le</b> <i>monde</i></p>", {
      fontSize: 20,
      color: "#112233",
      fontFamily: "'Lora', serif",
    });
    const d = parseSvg(pageToSvg(withNodes(px(300, 100), t), 0, { measure }).svg);
    const spans = Array.from(d.querySelectorAll("tspan"));
    expect(spans.length).toBeGreaterThanOrEqual(3);
    expect(spans[0]!.getAttribute("font-family")).toBe("'Lora', serif");
    expect(spans[0]!.getAttribute("font-size")).toBe("20");
    expect(spans.some((s) => s.getAttribute("font-weight") === "700" && s.textContent === "le")).toBe(true);
    expect(spans.some((s) => s.getAttribute("font-style") === "italic")).toBe(true);
  });

  it("avertit des polices hors catalogue, une seule fois par police", () => {
    const a = newText(0, 0, 100, 30, "<p>a</p>", { fontFamily: "Comic Papyrus, cursive" });
    const b = newText(0, 40, 100, 30, "<p>b</p>", { fontFamily: "Comic Papyrus, cursive" });
    const c = newText(0, 70, 100, 30, "<p>c</p>", { fontFamily: "Inter, sans-serif" });
    const { warnings } = pageToSvg(withNodes(px(), a, b, c), 0, { measure });
    const fontWarn = warnings.filter((w) => w.includes("police"));
    expect(fontWarn).toHaveLength(1);
    expect(fontWarn[0]).toContain("Comic Papyrus");
    expect(isKnownFont("Inter")).toBe(true);
    expect(isKnownFont("sans-serif")).toBe(true);
    expect(isKnownFont("Comic Papyrus")).toBe(false);
  });

  it("signale les modes de fusion et pose filtres d'ombre et de flou", () => {
    const r = newRect(10, 10, 50, 50);
    r.blendMode = "multiply";
    r.effects = { shadow: { x: 4, y: 4, blur: 8, color: "#000000", opacity: 0.5 }, blur: 2 };
    r.opacity = 0.5;
    const { svg, warnings } = pageToSvg(withNodes(px(), r), 0);
    expect(warnings.some((w) => w.includes("fusion") && w.includes("multiply"))).toBe(true);
    const d = parseSvg(svg);
    const filter = d.querySelector("filter")!;
    expect(filter.querySelector("feGaussianBlur")).not.toBeNull();
    expect(filter.querySelector("feOffset")!.getAttribute("dx")).toBe("4");
    const g = d.querySelector("g[filter]")!;
    expect(g.getAttribute("filter")).toBe(`url(#${filter.getAttribute("id")})`);
    expect(g.getAttribute("opacity")).toBe("0.5");
    expect(g.getAttribute("style")).toBe("mix-blend-mode:multiply");
  });

  it("embarque les images en data URL, ignore les emplacements vides et signale les manquantes", () => {
    const asset: AssetRef = {
      id: "a".repeat(64),
      name: "photo",
      mime: "image/png",
      size: 10,
      width: 200,
      height: 100,
      kind: "image",
      alt: "Une photo",
    };
    const doc = px(100, 100);
    doc.assets.push(asset);
    const img = newImage(asset, 0, 0, 100, 100);
    const empty = newImage({ ...asset, id: "" }, 0, 0, 10, 10);
    const missing = newImage({ ...asset, id: "b".repeat(64), name: "perdue" }, 0, 0, 10, 10);
    doc.assets.push({ ...asset, id: "b".repeat(64), name: "perdue" });
    withNodes(doc, img, empty, missing);
    const { svg, warnings } = pageToSvg(doc, 0, { getAssetBytes: (h) => (h === asset.id ? PNG_1x1 : undefined) });
    const d = parseSvg(svg);
    const images = d.querySelectorAll("image");
    expect(images).toHaveLength(1);
    expect(images[0]!.getAttribute("xlink:href")).toMatch(/^data:image\/png;base64,iVBOR/);
    expect(d.querySelector("[aria-label='Une photo']")).not.toBeNull();
    expect(warnings.some((w) => w.includes("perdue"))).toBe(true);
    // cover : l'image entière dépasse la boîte (200×100 dans 100×100) et est découpée.
    expect(images[0]!.getAttribute("clip-path")).toMatch(/^url\(#elium-c\d+\)$/);
    expect(Number(images[0]!.getAttribute("width"))).toBeCloseTo(200);
  });

  it("sérialise tableaux, graphiques, formes et flèches sans erreur", () => {
    const table = newTable(0, 0, 2, 2);
    table.table.cells = [
      ["Titre", "B"],
      ["x", "y"],
    ];
    const chart = newChart(0, 150);
    const arrow = newShape("arrow", 0, 300, 200, 10);
    const heart = newShape("heart", 0, 330, 60, 60);
    const star = newShape("star", 70, 330, 60, 60);
    const doc = withNodes(px(500, 500), table, chart, arrow, heart, star);
    const { svg } = pageToSvg(doc, 0, { measure });
    const d = parseSvg(svg);
    expect(d.getElementsByTagName("parsererror")).toHaveLength(0);
    expect(Array.from(d.querySelectorAll("text")).some((t) => t.textContent === "Titre")).toBe(true);
    expect(d.querySelectorAll("rect").length).toBeGreaterThan(5);
    expect(d.querySelectorAll("polygon").length).toBeGreaterThanOrEqual(2); // étoile + tête de flèche
    expect(d.querySelector("path")).not.toBeNull();
  });

  it("n'écrit pas les nœuds masqués ni les groupes, et le fond transparent", () => {
    const hidden = newRect(0, 0, 10, 10);
    hidden.visible = false;
    const { svg } = pageToSvg(withNodes(px(), hidden), 0, { transparent: true });
    const d = parseSvg(svg);
    expect(d.querySelectorAll("g")).toHaveLength(0);
    expect(d.querySelectorAll("rect")).toHaveLength(0);
  });

  it("exportSvg retourne un Blob image/svg+xml et précharge les octets des images", async () => {
    const asset: AssetRef = {
      id: "c".repeat(64),
      name: "p",
      mime: "image/png",
      size: 1,
      width: 1,
      height: 1,
      kind: "image",
    };
    const doc = px();
    doc.assets.push(asset);
    withNodes(doc, newImage(asset, 0, 0, 50, 50));
    const env = fakeEnv({}, { [asset.id]: PNG_1x1 });
    const { blob, warnings } = await exportSvg(doc, 0, {}, env);
    expect(blob.type).toContain("image/svg+xml");
    const text = await new Promise<string>((res) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.readAsText(blob);
    });
    expect(text).toContain("data:image/png;base64,");
    expect(warnings).toEqual([]);
  });
});

// --- Tailles et raster ---------------------------------------------------------------------------

describe("tailles d'export", () => {
  it("calcule raster et PDF en px, en mm, avec fond perdu", () => {
    const card = createVisualDoc({ presetId: "business-card" }); // 85×55 mm, 300 dpi, fond perdu 3 mm
    expect(rasterSize(card.artboard, 1, false)).toEqual({ w: 1004, h: 650 });
    expect(rasterSize(card.artboard, 1, true)).toEqual({ w: 1075, h: 720 });
    const pt = pdfPageSizePt(card.artboard, true);
    expect(pt.w).toBeCloseTo((91 / 25.4) * 72, 3);
    expect(pdfRasterSize(card, 72, true)).toEqual({ w: Math.round((91 / 25.4) * 72), h: Math.round((61 / 25.4) * 72) });
    expect(pdfRasterSize(card, 300, false)).toEqual({ w: 1004, h: 650 });
    const web = px(960, 540);
    expect(pdfRasterSize(web, 96, false)).toEqual({ w: 960, h: 540 });
    expect(pdfRasterSize(web, 72, false)).toEqual({ w: 720, h: 405 });
  });

  it("refuse les tailles excessives avec un message français", () => {
    expect(() => assertExportSize({ w: 20000, h: 100 })).toThrow(ExportError);
    expect(() => assertExportSize({ w: 20000, h: 100 })).toThrow(/côté/);
    expect(() => assertExportSize({ w: 12000, h: 12000 })).toThrow(/Mpx/);
    expect(() => assertExportSize({ w: 0, h: 10 })).toThrow(/invalide/);
    expect(() => assertExportSize({ w: 4000, h: 4000 })).not.toThrow();
  });

  it("exportRaster refuse AVANT d'allouer un canevas", async () => {
    const doc = px(8000, 8000);
    const env = fakeEnv();
    const spy = vi.spyOn(env, "createCanvas" as never);
    await expect(exportRaster(doc, 0, { format: "png", scale: 3, transparent: false }, env)).rejects.toThrow(
      /trop grand/,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(env.canvases).toHaveLength(0);
    await expect(exportRaster(px(5000, 5000), 0, { format: "png", scale: 3, transparent: false }, env)).rejects.toThrow(
      /Mpx/,
    );
    await expect(exportRaster(px(), 5, { format: "png", scale: 1, transparent: false }, env)).rejects.toThrow(/page 6/);
  });
});

describe("exportRaster (canevas factice)", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "Path2D",
      class {
        constructor(public d: string) {}
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const find = (calls: Call[], op: string) => calls.filter((c) => c.op === op);

  it("dessine le fond puis les nœuds dans l'ordre, avec rotation, opacité et fusion", async () => {
    const a = newRect(0, 0, 40, 40, "#ff0000");
    const b = newRect(50, 50, 20, 20, "#00ff00");
    b.rotation = 90;
    b.opacity = 0.5;
    b.blendMode = "multiply";
    const doc = withNodes(px(100, 100), a, b);
    const env = fakeEnv();
    const blob = await exportRaster(doc, 0, { format: "png", scale: 2, transparent: false }, env);
    expect(blob.type).toBe("image/png");
    const main = env.canvases.find((c) => c.w === 200)!;
    expect(main.h).toBe(200);
    const sets = main.calls.filter((c) => c.op === "set:fillStyle").map((c) => c.args[0]);
    expect(sets).toEqual(["#ffffff", "#ff0000", "#00ff00"]);
    expect(find(main.calls, "fillRect")[0]!.args).toEqual([0, 0, 100, 100]);
    // matrice de base à l'échelle 2
    expect(find(main.calls, "setTransform").pop()!.args).toEqual([2, 0, 0, 2, 0, 0]);
    // rotation 90° uniquement pour le 2e nœud
    const rot = find(main.calls, "rotate");
    expect(rot).toHaveLength(1);
    expect(rot[0]!.args[0]).toBeCloseTo(Math.PI / 2);
    const iAlpha = main.calls.findIndex((c) => c.op === "set:globalAlpha" && c.args[0] === 0.5);
    const iBlend = main.calls.findIndex((c) => c.op === "set:globalCompositeOperation" && c.args[0] === "multiply");
    const iRot = main.calls.findIndex((c) => c.op === "rotate");
    const iGreen = main.calls.findIndex((c) => c.op === "set:fillStyle" && c.args[0] === "#00ff00");
    expect(iAlpha).toBeGreaterThan(-1);
    expect(iBlend).toBeGreaterThan(-1);
    expect(iRot).toBeGreaterThan(iAlpha);
    expect(iGreen).toBeGreaterThan(iRot);
  });

  it("n'emploie pas de fond en transparent, aplatit le JPEG et pose la qualité", async () => {
    const doc = withNodes(px(), newRect(0, 0, 10, 10));
    const envPng = fakeEnv();
    await exportRaster(doc, 0, { format: "png", scale: 1, transparent: true }, envPng);
    const png = envPng.canvases.find((c) => c.w === 100)!;
    expect(png.calls.some((c) => c.op === "fillRect")).toBe(false);
    expect(find(png.calls, "clearRect")).toHaveLength(1);

    const envJpg = fakeEnv();
    const blob = await exportRaster(
      doc,
      0,
      { format: "jpeg", scale: 1, transparent: true, background: "#123456", quality: 0.8 },
      envJpg,
    );
    expect(blob.type).toBe("image/jpeg");
    const jpg = envJpg.canvases.find((c) => c.w === 100)!;
    expect(jpg.calls.find((c) => c.op === "fillRect")).toBeDefined();
    expect(jpg.calls.find((c) => c.op === "set:fillStyle")!.args[0]).toBe("#123456");
  });

  it("dessine images (découpe, source/destination), formes et texte", async () => {
    const asset: AssetRef = {
      id: "d".repeat(64),
      name: "p",
      mime: "image/png",
      size: 1,
      width: 200,
      height: 100,
      kind: "image",
    };
    const doc = px(100, 100);
    doc.assets.push(asset);
    const img = newImage(asset, 0, 0, 100, 100);
    img.mask = { shape: "ellipse" };
    const empty = newImage({ ...asset, id: "" }, 0, 0, 10, 10);
    const t = newText(0, 0, 100, 50, "<p>Salut <b>toi</b></p>", { fontSize: 20 });
    const star = newShape("star", 0, 0, 50, 50);
    withNodes(doc, img, empty, t, star);
    const env = fakeEnv({ [asset.id]: { width: 200, height: 100 } });
    await exportRaster(doc, 0, { format: "png", scale: 1, transparent: false }, env);
    const calls = env.canvases.find((c) => c.w === 100 && c.calls.some((x) => x.op === "drawImage"))!.calls;
    expect(find(calls, "drawImage")).toHaveLength(1); // l'emplacement vide n'est pas dessiné
    expect(find(calls, "drawImage")[0]!.args.slice(1)).toEqual([50, 0, 100, 100, 0, 0, 100, 100]);
    expect(find(calls, "ellipse").length).toBeGreaterThan(0); // masque elliptique
    expect(find(calls, "clip").length).toBeGreaterThan(0);
    const texts = find(calls, "fillText").map((c) => c.args[0]);
    expect(texts.join("")).toContain("Salut");
    expect(find(calls, "lineTo").length).toBeGreaterThan(5); // polygone d'étoile
    // ordre : image avant texte avant étoile
    const order = (op: string, pred = (_: Call) => true) => calls.findIndex((c) => c.op === op && pred(c));
    expect(order("drawImage")).toBeLessThan(order("fillText"));
    expect(order("fillText")).toBeLessThan(order("closePath", (c) => calls.indexOf(c) > order("fillText")));
  });

  it("passe par un calque pour une ombre portée : calque dessiné, puis composité avec ombre", async () => {
    const r = newRect(10, 10, 30, 30, "#0000ff");
    r.effects = { shadow: { x: 3, y: 4, blur: 6, color: "#000000", opacity: 0.5 }, blur: 1 };
    r.opacity = 0.8;
    const env = fakeEnv();
    await exportRaster(withNodes(px(), r), 0, { format: "png", scale: 2, transparent: false }, env);
    expect(env.canvases.length).toBeGreaterThanOrEqual(3); // mesure + principal + calque
    const main = env.canvases.find((c) => c.w === 200)!;
    const di = main.calls.findIndex((c) => c.op === "drawImage");
    expect(di).toBeGreaterThan(-1);
    const before = main.calls.slice(0, di);
    expect(before.find((c) => c.op === "set:shadowColor")!.args[0]).toBe("rgba(0,0,0,0.5)");
    expect(before.find((c) => c.op === "set:shadowOffsetX")!.args[0]).toBe(6); // 3 px × échelle 2
    expect(before.find((c) => c.op === "set:shadowBlur")!.args[0]).toBe(12);
    expect(before.find((c) => c.op === "set:globalAlpha" && c.args[0] === 0.8)).toBeDefined();
  });

  it("avertit quand une image est introuvable (rendu non bloquant)", async () => {
    const asset: AssetRef = {
      id: "e".repeat(64),
      name: "perdue",
      mime: "image/png",
      size: 1,
      width: 10,
      height: 10,
      kind: "image",
    };
    const doc = px();
    doc.assets.push(asset);
    withNodes(doc, newImage(asset, 0, 0, 10, 10));
    const env = fakeEnv(); // aucun asset disponible
    const { renderPage } = await import("../src/visual/io/render-canvas");
    const ctx = fakeCtx([]);
    const res = await renderPage(ctx, doc, 0, { getAssetImage: (h) => env.getAssetImage(h) as never });
    expect(res.warnings.some((w) => w.includes("perdue"))).toBe(true);
  });
});

// --- PDF -----------------------------------------------------------------------------------------

describe("exportPdf", () => {
  it("produit un PDF à la taille physique exacte, une page par page demandée, avec titre", async () => {
    const doc = createVisualDoc({ presetId: "business-card", pages: 3 }); // 85×55 mm, fond perdu 3 mm
    const env = fakeEnv();
    const { bytes, warnings } = await exportPdf(
      doc,
      [0, 2],
      { dpi: 72, bleed: false, cropMarks: false, title: "Mes cartes" },
      env,
    );
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(2);
    const { width, height } = pdf.getPage(0).getSize();
    expect(width).toBeCloseTo((85 / 25.4) * 72, 2);
    expect(height).toBeCloseTo((55 / 25.4) * 72, 2);
    expect(pdf.getTitle()).toBe("Mes cartes");
    expect(warnings.some((w) => w.includes("Texte rastérisé à 72 dpi") && w.includes("vectoriel"))).toBe(true);
    // les canevas ont la taille du raster à 72 dpi
    expect(env.canvases.some((c) => c.w === Math.round((85 / 25.4) * 72))).toBe(true);
  });

  it("inclut le fond perdu dans la taille de page et trace 8 repères de coupe de 0,25 pt", async () => {
    const doc = createVisualDoc({ presetId: "business-card" });
    const withMarks = await exportPdf(doc, [0], { dpi: 150, bleed: true, cropMarks: true }, fakeEnv());
    const without = await exportPdf(doc, [0], { dpi: 150, bleed: true, cropMarks: false }, fakeEnv());
    const pdf = await PDFDocument.load(withMarks.bytes);
    const { width, height } = pdf.getPage(0).getSize();
    expect(width).toBeCloseTo((91 / 25.4) * 72, 2);
    expect(height).toBeCloseTo((61 / 25.4) * 72, 2);
    expect(withMarks.warnings.some((w) => w.includes("Repères"))).toBe(false);
    // le PDF avec repères contient du dessin vectoriel de plus
    expect(withMarks.bytes.length).toBeGreaterThan(without.bytes.length);
    const segs = cropMarkSegments(width, height, (3 / 25.4) * 72);
    expect(segs).toHaveLength(8);
    const b = (3 / 25.4) * 72;
    for (const s of segs) {
      for (const [x, y] of [
        [s.x1, s.y1],
        [s.x2, s.y2],
      ] as const) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(width);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThanOrEqual(height);
        // chaque extrémité reste dans la marge de fond perdu (ou sur la ligne de coupe)
        const inMargin = x <= b || x >= width - b || y <= b || y >= height - b;
        expect(inMargin).toBe(true);
      }
      // aucune marque n'entre dans la page rognée (1 pt de garde)
      const xs = [s.x1, s.x2];
      const ys = [s.y1, s.y2];
      const horizontal = s.y1 === s.y2;
      if (horizontal) expect(Math.max(...xs) <= b - 0.99 || Math.min(...xs) >= width - b + 0.99).toBe(true);
      else expect(Math.max(...ys) <= b - 0.99 || Math.min(...ys) >= height - b + 0.99).toBe(true);
    }
  });

  it("ignore bleed/repères sans fond perdu défini, et utilise un PNG si le fond est transparent", async () => {
    const doc = px(200, 100);
    doc.artboard.background = "transparent";
    const env = fakeEnv();
    const { bytes, warnings } = await exportPdf(doc, [0], { dpi: 72, bleed: true, cropMarks: true }, env);
    expect(warnings.some((w) => w.includes("fond perdu"))).toBe(true);
    expect(warnings.some((w) => w.includes("Repères de coupe ignorés"))).toBe(true);
    const pdf = await PDFDocument.load(bytes);
    const { width, height } = pdf.getPage(0).getSize();
    expect(width).toBeCloseTo(150, 2); // 200 px CSS = 150 pt
    expect(height).toBeCloseTo(75, 2);
  });

  it("refuse une résolution trop grande avant d'allouer, et une liste de pages invalide", async () => {
    const big = createVisualDoc({ presetId: "a3-portrait" });
    big.artboard.width = 2000; // 2 m à 300 dpi : impossible
    big.artboard.height = 2000;
    const env = fakeEnv();
    await expect(exportPdf(big, [0], { dpi: 300, bleed: false, cropMarks: false }, env)).rejects.toThrow(/trop grand/);
    expect(env.canvases).toHaveLength(0);
    await expect(exportPdf(px(), [], { dpi: 72, bleed: false, cropMarks: false }, env)).rejects.toThrow(/Aucune page/);
    await expect(exportPdf(px(), [3], { dpi: 72, bleed: false, cropMarks: false }, env)).rejects.toThrow(/page 4/);
  });
});
