// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  acceptedImageTypes,
  exifOrientation,
  importImageFile,
  importImagesFromClipboard,
  importImagesFromDrop,
  orientationTransform,
  readImageSize,
  sniffImageType,
  stripJpegMetadata,
  stripPngMetadata,
  stripWebpMetadata,
  ImageImportError,
  type TranscodeFn,
  type TranscodeRequest,
} from "../src/visual/io/import";
import { sanitizeSvg, svgToNodes, SvgImportError } from "../src/visual/io/svg-import";
import { thumbSizeFor } from "../src/visual/io/thumb";
import { DEFAULT_LIMITS, hashBytes } from "../src/visual/model/assets";
import type { AssetRef } from "../src/visual/model/assets";
import type { EllipseNode, PathNode, RectNode, TextNode } from "../src/visual/model/nodes";

// --- Fabriques de fichiers synthétiques ---------------------------------------------------------

const u32be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16be = (n: number) => [(n >> 8) & 255, n & 255];
const u16le = (n: number) => [n & 255, (n >> 8) & 255];
const u32le = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const txt = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

function png(w: number, h: number, extra: number[][] = []): Uint8Array {
  const ihdr = [...u32be(w), ...u32be(h), 8, 6, 0, 0, 0];
  const chunk = (type: string, data: number[]) => [...u32be(data.length), ...txt(type), ...data, 0, 0, 0, 0];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", ihdr),
    ...extra.flat(),
    ...chunk("IEND", []),
  ]);
}

function exifSegment(orientation: number, withGps = false): number[] {
  const tiff = [
    0x49,
    0x49,
    0x2a,
    0,
    8,
    0,
    0,
    0,
    1,
    0,
    0x12,
    0x01,
    3,
    0,
    1,
    0,
    0,
    0,
    ...u16le(orientation),
    0,
    0,
    0,
    0,
    0,
    0,
  ];
  const body = [...txt("Exif"), 0, 0, ...tiff, ...(withGps ? txt("GPSLatitude") : [])];
  return [0xff, 0xe1, ...u16be(body.length + 2), ...body];
}

function jpeg(w: number, h: number, opts: { orientation?: number; gps?: boolean } = {}): Uint8Array {
  const exif = opts.orientation ? exifSegment(opts.orientation, opts.gps) : [];
  const icc = [0xff, 0xe2, ...u16be(2 + 4), ...txt("ICC!")];
  const sof = [0xff, 0xc0, ...u16be(17), 8, ...u16be(h), ...u16be(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return new Uint8Array([0xff, 0xd8, ...exif, ...icc, ...sof, 0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9]);
}

function webpLossy(w: number, h: number): Uint8Array {
  const data = [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(w), ...u16le(h), 0, 0];
  const vp8 = [...txt("VP8 "), ...u32le(data.length), ...data];
  return new Uint8Array([...txt("RIFF"), ...u32le(4 + vp8.length), ...txt("WEBP"), ...vp8]);
}

function webpLossless(w: number, h: number): Uint8Array {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  const data = [0x2f, ...u32le(bits >>> 0), 0, 0, 0];
  const vp8l = [...txt("VP8L"), ...u32le(data.length), ...data];
  return new Uint8Array([...txt("RIFF"), ...u32le(4 + vp8l.length), ...txt("WEBP"), ...vp8l]);
}

function webpExtended(w: number, h: number, withExif: boolean): Uint8Array {
  const flags = withExif ? 0x08 : 0;
  const vp8x = [...txt("VP8X"), ...u32le(10), flags, 0, 0, 0, ...u32le(w - 1).slice(0, 3), ...u32le(h - 1).slice(0, 3)];
  const exif = withExif ? [...txt("EXIF"), ...u32le(4), 1, 2, 3, 4] : [];
  const vp8 = [...txt("VP8 "), ...u32le(10), 0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(w), ...u16le(h)];
  const body = [...txt("WEBP"), ...vp8x, ...exif, ...vp8];
  return new Uint8Array([...txt("RIFF"), ...u32le(body.length), ...body]);
}

function tiff(w: number, h: number, be = false): Uint8Array {
  const u16 = be ? u16be : u16le;
  const u32 = be ? u32be : u32le;
  const entry = (tag: number, type: number, val: number) => [
    ...u16(tag),
    ...u16(type),
    ...u32(1),
    ...(type === 3 ? [...u16(val), 0, 0] : u32(val)),
  ];
  return new Uint8Array([
    ...(be ? [0x4d, 0x4d, 0, 0x2a] : [0x49, 0x49, 0x2a, 0]),
    ...u32(8),
    ...u16(2),
    ...entry(256, 4, w),
    ...entry(257, 3, h),
    ...u32(0),
  ]);
}

function avif(w: number, h: number): Uint8Array {
  const ftyp = [...u32be(20), ...txt("ftyp"), ...txt("avif"), ...u32be(0), ...txt("mif1")];
  const ispe = [...u32be(20), ...txt("ispe"), 0, 0, 0, 0, ...u32be(w), ...u32be(h)];
  return new Uint8Array([...ftyp, ...u32be(8 + ispe.length), ...txt("meta"), ...ispe]);
}

const svgBytes = (s: string) => new TextEncoder().encode(s);

// --- Détection du type ---------------------------------------------------------------------------

describe("sniffImageType", () => {
  it("reconnaît les formats par signature", () => {
    expect(sniffImageType(png(2, 2))).toBe("image/png");
    expect(sniffImageType(jpeg(2, 2))).toBe("image/jpeg");
    expect(sniffImageType(webpLossy(2, 2))).toBe("image/webp");
    expect(sniffImageType(tiff(2, 2))).toBe("image/tiff");
    expect(sniffImageType(tiff(2, 2, true))).toBe("image/tiff");
    expect(sniffImageType(avif(2, 2))).toBe("image/avif");
    expect(
      sniffImageType(svgBytes('<?xml version="1.0"?>\n<!-- x -->\n<svg xmlns="http://www.w3.org/2000/svg"/>')),
    ).toBe("image/svg+xml");
  });

  it("refuse GIF, exécutables, HEIC et texte quelconque", () => {
    expect(sniffImageType(svgBytes("GIF89a\u0001\u0000"))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0]))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))).toBeNull();
    const heic = new Uint8Array([
      ...u32be(24),
      ...txt("ftyp"),
      ...txt("heic"),
      ...u32be(0),
      ...txt("mif1"),
      ...txt("heic"),
    ]);
    expect(sniffImageType(heic)).toBeNull();
    expect(sniffImageType(svgBytes("<html><body>pas un svg</body></html>"))).toBeNull();
    expect(sniffImageType(new Uint8Array(0))).toBeNull();
  });
});

describe("readImageSize", () => {
  it("lit les dimensions dans l'en-tête de chaque format", () => {
    expect(readImageSize(png(640, 480))).toEqual({ width: 640, height: 480 });
    expect(readImageSize(jpeg(4000, 3000))).toEqual({ width: 4000, height: 3000 });
    expect(readImageSize(jpeg(300, 200, { orientation: 6 }))).toEqual({ width: 300, height: 200 });
    expect(readImageSize(webpLossy(321, 123))).toEqual({ width: 321, height: 123 });
    expect(readImageSize(webpLossless(1000, 777))).toEqual({ width: 1000, height: 777 });
    expect(readImageSize(webpExtended(2000, 1500, true))).toEqual({ width: 2000, height: 1500 });
    expect(readImageSize(tiff(1200, 800))).toEqual({ width: 1200, height: 800 });
    expect(readImageSize(tiff(1200, 800, true))).toEqual({ width: 1200, height: 800 });
    expect(readImageSize(avif(3000, 2000))).toEqual({ width: 3000, height: 2000 });
  });

  it("lit les dimensions d'un SVG (width/height, viewBox, ou les deux)", () => {
    expect(readImageSize(svgBytes('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"/>'))).toEqual({
      width: 120,
      height: 60,
    });
    expect(readImageSize(svgBytes('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12"/>'))).toEqual({
      width: 24,
      height: 12,
    });
    expect(
      readImageSize(svgBytes('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="400"/>')),
    ).toEqual({ width: 400, height: 200 });
    expect(readImageSize(svgBytes('<svg xmlns="http://www.w3.org/2000/svg" stroke-width="3"/>'))).toBeNull();
  });

  it("renvoie null pour un fichier tronqué ou inconnu", () => {
    expect(readImageSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    expect(readImageSize(new Uint8Array([1, 2, 3, 4, 5, 6]))).toBeNull();
  });
});

describe("exifOrientation et métadonnées", () => {
  it("lit l'orientation EXIF d'un JPEG synthétique", () => {
    expect(exifOrientation(jpeg(10, 10))).toBe(1);
    for (const o of [2, 3, 5, 6, 8]) expect(exifOrientation(jpeg(10, 10, { orientation: o }))).toBe(o);
    expect(exifOrientation(png(2, 2))).toBe(1);
  });

  it("retire l'EXIF/GPS d'un JPEG en gardant ICC et pixels", () => {
    const j = jpeg(10, 10, { orientation: 1, gps: true });
    const clean = stripJpegMetadata(j);
    expect(clean.length).toBeLessThan(j.length);
    expect(new TextDecoder("latin1").decode(clean)).not.toContain("GPSLatitude");
    expect(new TextDecoder("latin1").decode(clean)).toContain("ICC!");
    expect(readImageSize(clean)).toEqual({ width: 10, height: 10 });
    const noExif = jpeg(10, 10);
    expect(stripJpegMetadata(noExif)).toBe(noExif);
  });

  it("retire eXIf des PNG et EXIF des WebP, sans rien changer sinon", () => {
    const exifChunk = [...u32be(4), ...txt("eXIf"), 1, 2, 3, 4, 0, 0, 0, 0];
    const p = png(4, 4, [exifChunk]);
    const cleanP = stripPngMetadata(p);
    expect(cleanP.length).toBe(p.length - exifChunk.length);
    expect(readImageSize(cleanP)).toEqual({ width: 4, height: 4 });
    const plain = png(4, 4);
    expect(stripPngMetadata(plain)).toBe(plain);

    const w = webpExtended(50, 40, true);
    const cleanW = stripWebpMetadata(w);
    expect(cleanW.length).toBe(w.length - 12);
    expect(new TextDecoder("latin1").decode(cleanW)).not.toContain("EXIF");
    expect(cleanW[20]! & 0x08).toBe(0);
    expect(new DataView(cleanW.buffer, cleanW.byteOffset).getUint32(4, true)).toBe(cleanW.length - 8);
    expect(readImageSize(cleanW)).toEqual({ width: 50, height: 40 });
    const nw = webpLossy(5, 5);
    expect(stripWebpMetadata(nw)).toBe(nw);
  });

  it("orientationTransform redresse un coin de façon cohérente", () => {
    // Orientation 6 (rotation 90° horaire) : le coin haut-gauche source passe en haut-droite.
    const [a, b, c, d, e, f] = orientationTransform(6, 300, 200);
    expect([a * 0 + c * 0 + e, b * 0 + d * 0 + f]).toEqual([200, 0]);
    // 300×200 → 200×300 : le coin bas-droite source (300,200) arrive en bas-gauche (0,300).
    expect([a * 300 + c * 200 + e, b * 300 + d * 200 + f]).toEqual([0, 300]);
    expect(orientationTransform(1, 10, 10)).toEqual([1, 0, 0, 1, 0, 0]);
  });
});

// --- Flux d'import (décodeur factice) ------------------------------------------------------------

function fakeDecoder(calls: TranscodeRequest[] = []): TranscodeFn {
  return async (req) => {
    calls.push(req);
    const bytes = new Uint8Array([9, 8, 7, req.orientation]);
    if (req.target) return { bytes, mime: req.outMime, width: req.target.width, height: req.target.height };
    const swap = req.orientation >= 5;
    return { bytes, mime: req.outMime, width: swap ? 200 : 300, height: swap ? 300 : 200 };
  };
}

describe("importImageFile", () => {
  it("laisse une image raisonnable identique octet pour octet (sha256 de l'original)", async () => {
    const calls: TranscodeRequest[] = [];
    const bytes = png(800, 600);
    const r = await importImageFile(
      { name: "a.png", type: "image/png", bytes },
      [],
      DEFAULT_LIMITS,
      fakeDecoder(calls),
    );
    expect(calls).toHaveLength(0);
    expect(Array.from(r.bytes)).toEqual(Array.from(bytes));
    expect(r.asset).toEqual({
      id: await hashBytes(bytes),
      name: "a.png",
      mime: "image/png",
      size: bytes.length,
      width: 800,
      height: 600,
      kind: "image",
    });
    expect(r.warnings).toEqual([]);
  });

  it("réduit une photo à 2560 px et calcule le sha256 des octets stockés", async () => {
    const calls: TranscodeRequest[] = [];
    const r = await importImageFile(
      { name: "photo.jpg", bytes: jpeg(4000, 3000) },
      [],
      DEFAULT_LIMITS,
      fakeDecoder(calls),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.target).toEqual({ width: 2560, height: 1920 });
    expect(calls[0]!.outMime).toBe("image/jpeg");
    expect(calls[0]!.quality).toBe(0.9);
    expect(r.asset.width).toBe(2560);
    expect(r.asset.height).toBe(1920);
    expect(r.asset.id).toBe(await hashBytes(new Uint8Array([9, 8, 7, 1])));
    expect(r.asset.size).toBe(4);
    expect(r.warnings).toContain("Image réduite de 4000×3000 à 2560×1920.");
  });

  it("réduit un WebP en WebP et un PNG en PNG ; TIFF/AVIF sont toujours transcodés", async () => {
    const calls: TranscodeRequest[] = [];
    const dec = fakeDecoder(calls);
    await importImageFile({ name: "w.webp", bytes: webpLossy(5000, 2500) }, [], DEFAULT_LIMITS, dec);
    await importImageFile({ name: "p.png", bytes: png(2600, 100) }, [], DEFAULT_LIMITS, dec);
    const t = await importImageFile({ name: "scan.tiff", bytes: tiff(1000, 700) }, [], DEFAULT_LIMITS, dec);
    const tBig = await importImageFile({ name: "scan2.tif", bytes: tiff(6000, 4000) }, [], DEFAULT_LIMITS, dec);
    const a = await importImageFile({ name: "x.avif", bytes: avif(1000, 700) }, [], DEFAULT_LIMITS, dec);
    expect(calls.map((c) => c.outMime)).toEqual(["image/webp", "image/png", "image/png", "image/jpeg", "image/webp"]);
    expect(calls[0]!.target).toEqual({ width: 2560, height: 1280 });
    expect(calls[2]!.target).toBeUndefined();
    expect(calls[2]!.pngIfAlpha).toBe(true);
    expect(calls[4]!.pngIfAlpha).toBe(true);
    expect(t.asset.mime).toBe("image/png");
    expect(t.asset.name).toBe("scan.png");
    expect(tBig.asset.name).toBe("scan2.jpg");
    expect(a.asset.name).toBe("x.webp");
  });

  it("réoriente un JPEG EXIF (orientation 6) : décodeur appelé avec l'orientation, dimensions du résultat", async () => {
    const calls: TranscodeRequest[] = [];
    const r = await importImageFile(
      { name: "tel.jpg", bytes: jpeg(300, 200, { orientation: 6, gps: true }) },
      [],
      DEFAULT_LIMITS,
      fakeDecoder(calls),
    );
    expect(calls[0]!.orientation).toBe(6);
    expect(calls[0]!.target).toBeUndefined();
    expect(r.asset.width).toBe(200);
    expect(r.asset.height).toBe(300);
  });

  it("retire le GPS d'un JPEG déjà droit sans le recompresser", async () => {
    const calls: TranscodeRequest[] = [];
    const r = await importImageFile(
      { name: "d.jpg", bytes: jpeg(300, 200, { orientation: 1, gps: true }) },
      [],
      DEFAULT_LIMITS,
      fakeDecoder(calls),
    );
    expect(calls).toHaveLength(0);
    expect(new TextDecoder("latin1").decode(r.bytes)).not.toContain("GPSLatitude");
    expect(r.asset.width).toBe(300);
  });

  it("refuse un faux .png qui est un exécutable", async () => {
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0, 0xff, 0xff]);
    await expect(importImageFile({ name: "photo.png", type: "image/png", bytes: exe }, [])).rejects.toThrow(
      /n'est pas une image reconnue/,
    );
    await expect(importImageFile({ name: "photo.png", type: "image/png", bytes: exe }, [])).rejects.toBeInstanceOf(
      ImageImportError,
    );
    await expect(
      importImageFile({ name: "a.gif", bytes: svgBytes("GIF89a\u0001\u0000\u0001\u0000") }, []),
    ).rejects.toThrow(/GIF/);
    await expect(importImageFile({ name: "vide.png", bytes: new Uint8Array(0) }, [])).rejects.toThrow(/vide/);
  });

  it("accepte pour ce qu'il est un SVG qui se dit PNG, assaini, avec avertissements", async () => {
    const evil =
      '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" onload="alert(1)"><script>alert(2)</script><rect width="40" height="20" fill="#f00"/></svg>';
    const r = await importImageFile({ name: "logo.png", type: "image/png", bytes: svgBytes(evil) }, []);
    expect(r.asset.mime).toBe("image/svg+xml");
    expect(r.asset.width).toBe(40);
    const out = new TextDecoder().decode(r.bytes);
    expect(out).not.toMatch(/script|onload|alert/);
    expect(out).toContain("<rect");
    expect(r.asset.id).toBe(await hashBytes(r.bytes));
    expect(r.warnings.some((w) => /se présente comme PNG/.test(w))).toBe(true);
    expect(r.warnings.some((w) => /éléments actifs/.test(w))).toBe(true);
  });

  it("refuse une image de plus de 40 Mpx d'après l'en-tête, sans décoder", async () => {
    const calls: TranscodeRequest[] = [];
    await expect(
      importImageFile({ name: "geante.png", bytes: png(7000, 6000) }, [], DEFAULT_LIMITS, fakeDecoder(calls)),
    ).rejects.toThrow(/42\.0 Mpx.*40 Mpx/);
    await expect(
      importImageFile({ name: "geante.jpg", bytes: jpeg(9000, 5000) }, [], DEFAULT_LIMITS, fakeDecoder(calls)),
    ).rejects.toThrow(/Mpx/);
    expect(calls).toHaveLength(0);
  });

  it("applique le nombre d'assets et la taille de projet, mais dédoublonne les images déjà présentes", async () => {
    const bytes = png(10, 10);
    const id = await hashBytes(bytes);
    const mk = (i: number): AssetRef => ({
      id: String(i).padStart(64, "0"),
      name: "x",
      mime: "image/png",
      size: 1,
      width: 1,
      height: 1,
      kind: "image",
    });
    const full = Array.from({ length: 100 }, (_, i) => mk(i));
    await expect(importImageFile({ name: "n.png", bytes }, full)).rejects.toThrow(/100 images/);
    const dup = [...full.slice(1), { ...mk(0), id }];
    await expect(importImageFile({ name: "n.png", bytes }, dup)).resolves.toBeTruthy();
    await expect(
      importImageFile({ name: "n.png", bytes }, [], { ...DEFAULT_LIMITS, maxProjectBytes: 10 }),
    ).rejects.toThrow(/trop lourd|dépasserait|Mio/);
  });

  it("signale un en-tête illisible", async () => {
    const trunc = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    await expect(importImageFile({ name: "t.png", bytes: trunc }, [])).rejects.toThrow(/dimensions/);
  });
});

describe("collage et dépôt", () => {
  const f = (name: string, type: string) => new File([new Uint8Array([1])], name, { type });
  it("ne garde que les images", () => {
    const files = [
      f("a.png", "image/png"),
      f("b.pdf", "application/pdf"),
      f("c.exe", "application/x-msdownload"),
      f("d.tiff", ""),
      f("e.txt", "text/plain"),
    ];
    const drop = importImagesFromDrop({ dataTransfer: { files } } as unknown as DragEvent);
    expect(drop.map((x) => x.name)).toEqual(["a.png", "d.tiff"]);
    const clip = importImagesFromClipboard({
      clipboardData: {
        files: [],
        items: [
          { kind: "file", getAsFile: () => f("capture.png", "image/png") },
          { kind: "string", getAsFile: () => null },
        ],
      },
    } as unknown as ClipboardEvent);
    expect(clip.map((x) => x.name)).toEqual(["capture.png"]);
    expect(importImagesFromDrop({ dataTransfer: null } as unknown as DragEvent)).toEqual([]);
    expect(acceptedImageTypes).toContain("image/avif");
    expect(acceptedImageTypes).toContain(".tiff");
  });
});

// --- SVG : assainissement ------------------------------------------------------------------------

const NS = 'xmlns="http://www.w3.org/2000/svg"';

describe("sanitizeSvg", () => {
  it("retire script, gestionnaires on*, foreignObject", () => {
    const out = sanitizeSvg(
      `<svg ${NS} viewBox="0 0 10 10" onload="alert(1)"><script>alert(1)</script><rect width="5" height="5" onclick="x()"/><foreignObject><div>html</div></foreignObject></svg>`,
    );
    expect(out).not.toMatch(/script|onload|onclick|foreignObject|alert|html/i);
    expect(out).toContain("<rect");
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain("viewBox");
  });

  it("retire les href javascript:, externes et data:text/html", () => {
    const out = sanitizeSvg(
      `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink">` +
        `<a href="javascript:alert(1)"><rect width="5" height="5"/></a>` +
        `<a xlink:href="https://evil.example/x"><rect width="5" height="5"/></a>` +
        `<image href="http://evil.example/x.png" width="5" height="5"/>` +
        `<image href="data:text/html;base64,PHNjcmlwdD4=" width="5" height="5"/>` +
        `<use href="http://evil.example/sprite.svg#a"/>` +
        `</svg>`,
    );
    expect(out).not.toMatch(/javascript|evil\.example|text\/html|<image|<use/i);
  });

  it("garde une image data:image/png et un <use> local", () => {
    const out = sanitizeSvg(
      `<svg ${NS}><defs><circle id="c" r="3"/></defs><use href="#c"/><image href="data:image/png;base64,iVBORw0KGgo=" width="5" height="5"/></svg>`,
    );
    expect(out).toContain("<use");
    expect(out).toContain("data:image/png;base64");
    expect(out).toContain('href="#c"');
  });

  it("neutralise @import et url(http…) dans <style> et dans style=", () => {
    const a = sanitizeSvg(
      `<svg ${NS}><style>@import url(https://evil.example/a.css); rect{fill:red}</style><rect width="5" height="5"/></svg>`,
    );
    expect(a).not.toMatch(/@import|evil\.example/);
    const b = sanitizeSvg(
      `<svg ${NS}><style>rect{fill:url(http://evil.example/p.png)}</style><rect width="5" height="5"/></svg>`,
    );
    expect(b).not.toMatch(/evil\.example/);
    const c = sanitizeSvg(
      `<svg ${NS}><rect width="5" height="5" style="fill:url(https://evil.example/x)"/><rect width="5" height="5" fill="url(http://evil.example/y)"/></svg>`,
    );
    expect(c).not.toMatch(/evil\.example/);
    const ok = sanitizeSvg(`<svg ${NS}><style>.a{fill:#f00}</style><rect class="a" width="5" height="5"/></svg>`);
    expect(ok).toContain(".a{fill:#f00}");
  });

  it("garde les dégradés référencés localement", () => {
    const out = sanitizeSvg(
      `<svg ${NS}><defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs><rect width="5" height="5" fill="url(#g)"/></svg>`,
    );
    expect(out).toContain("linearGradient");
    expect(out).toContain("url(#g)");
  });

  it("supprime le DOCTYPE et refuse les entités XML", () => {
    expect(() =>
      sanitizeSvg(
        `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg ${NS}><text>&xxe;</text></svg>`,
      ),
    ).toThrow(SvgImportError);
    const out = sanitizeSvg(
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg ${NS}><rect width="1" height="1"/></svg>`,
    );
    expect(out).not.toContain("DOCTYPE");
    expect(out).toContain("<rect");
  });

  it("lève une erreur française pour un SVG invalide, vide, ou trop gros", () => {
    expect(() => sanitizeSvg("pas du xml")).toThrow(/SVG invalide/);
    expect(() => sanitizeSvg(`<svg ${NS}><rect></svg>`)).toThrow(/SVG invalide/);
    expect(() => sanitizeSvg(`<html xmlns="http://www.w3.org/1999/xhtml"/>`)).toThrow(/SVG/);
    expect(() => sanitizeSvg("  ")).toThrow(/vide/);
    expect(() => sanitizeSvg(`<svg ${NS}><!--${"x".repeat(5 * 1024 * 1024)}--></svg>`)).toThrow(/5 Mo/);
  });
});

// --- SVG → nœuds ---------------------------------------------------------------------------------

const T = { x: 0, y: 0, w: 100, h: 100 };

describe("svgToNodes", () => {
  it("convertit rect, cercle et ellipse avec géométrie, couleurs, contour et opacité", () => {
    const { nodes, warnings } = svgToNodes(
      `<svg ${NS} viewBox="0 0 50 50">` +
        `<rect x="5" y="10" width="20" height="10" rx="3" fill="#ff0000" stroke="#00ff00" stroke-width="2" opacity="0.5"/>` +
        `<circle cx="30" cy="30" r="10" fill="blue" fill-opacity="0.5"/>` +
        `<ellipse cx="25" cy="40" rx="5" ry="2" fill="none" stroke="#000"/>` +
        `</svg>`,
      T,
    );
    expect(warnings).toEqual([]);
    expect(nodes).toHaveLength(3);
    const r = nodes[0] as RectNode;
    expect(r.type).toBe("rect");
    expect([r.x, r.y, r.w, r.h]).toEqual([10, 20, 40, 20]); // échelle x2
    expect(r.radius).toBe(6);
    expect(r.fill).toEqual({ type: "solid", color: "#ff0000" });
    expect(r.stroke).toMatchObject({ color: "#00ff00", width: 4 });
    expect(r.opacity).toBe(0.5);
    const c = nodes[1] as EllipseNode;
    expect(c.type).toBe("ellipse");
    expect([c.x, c.y, c.w, c.h]).toEqual([40, 40, 40, 40]);
    expect(c.fill).toEqual({ type: "solid", color: "rgba(0, 0, 255, 0.5)" });
    const e = nodes[2] as EllipseNode;
    expect(e.fill).toEqual({ type: "none" });
    expect(e.stroke?.color).toBe("#000000");
    expect([e.w, e.h]).toEqual([20, 8]);
  });

  it("ajuste le viewBox dans la cible en conservant les proportions (centré)", () => {
    const { nodes } = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 50"><rect width="100" height="50" fill="#123456"/></svg>`,
      { x: 10, y: 20, w: 200, h: 200 },
    );
    const r = nodes[0] as RectNode;
    expect([r.x, r.y, r.w, r.h]).toEqual([10, 70, 200, 100]);
  });

  it("applique les transformations de groupe (translate/scale/rotate/matrix)", () => {
    const { nodes } = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 100">` +
        `<g transform="translate(10 20) scale(2)"><rect x="5" y="5" width="10" height="10" fill="#111111"/></g>` +
        `<g transform="rotate(90 50 50)"><rect x="40" y="0" width="20" height="10" fill="#222222"/></g>` +
        `<g transform="matrix(1 0 0 1 30 30)"><circle cx="0" cy="0" r="5" fill="#333333"/></g>` +
        `</svg>`,
      T,
    );
    const a = nodes[0] as RectNode;
    expect([a.x, a.y, a.w, a.h]).toEqual([20, 30, 20, 20]);
    const b = nodes[1] as RectNode;
    expect(b.rotation).toBe(90);
    // Centre (50,5) tourné de 90° autour de (50,50) → (95,50) ; boîte 20×10 centrée dessus.
    expect([b.x + b.w / 2, b.y + b.h / 2]).toEqual([95, 50]);
    expect([b.w, b.h]).toEqual([20, 10]);
    const c = nodes[2] as EllipseNode;
    expect([c.x, c.y, c.w, c.h]).toEqual([25, 25, 10, 10]);
  });

  it("transforme un tracé : d + viewBox, boîte exacte, arcs et relatifs", () => {
    const { nodes, warnings } = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 100"><path d="M10 10 h30 v20 z" fill="#abcdef" stroke="#000" stroke-width="1"/></svg>`,
      T,
    );
    expect(warnings).toEqual([]);
    const p = nodes[0] as PathNode;
    expect(p.type).toBe("path");
    expect([p.x, p.y, p.w, p.h]).toEqual([10, 10, 30, 20]);
    expect(p.viewBox).toEqual({ w: 30, h: 20 });
    expect(p.d).toBe("M0 0 L30 0 L30 20 Z");
    expect(p.shape).toBeUndefined();
    const arc = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 100"><path d="M10 50 A40 40 0 0 1 90 50" fill="none" stroke="#000"/></svg>`,
      T,
    ).nodes[0] as PathNode;
    expect(arc.x).toBeCloseTo(10, 1);
    expect(arc.w).toBeCloseTo(80, 1);
    expect(arc.y).toBeCloseTo(10, 1); // sommet de l'arc (extremum de Bézier)
    expect(arc.h).toBeCloseTo(40, 1);
    expect(arc.d).toMatch(/^M0 40 C/);
  });

  it("convertit polygone, polyligne et ligne en tracés ; une ligne sans contour est ignorée", () => {
    const { nodes } = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 100"><polygon points="10,10 50,10 30,40" fill="#f00"/><polyline points="0,0 10,10" fill="none" stroke="#000"/><line x1="0" y1="50" x2="100" y2="50" stroke="#00f" stroke-width="4"/><line x1="0" y1="0" x2="5" y2="5"/></svg>`,
      T,
    );
    expect(nodes).toHaveLength(3);
    expect((nodes[0] as PathNode).d).toBe("M0 0 L40 0 L20 30 Z");
    const line = nodes[2] as PathNode;
    expect([line.x, line.w]).toEqual([0, 100]);
    expect(line.h).toBe(1); // ligne horizontale : boîte de 1 px d'épaisseur
    expect(line.d).toBe("M0 0.5 L100 0.5");
    expect(line.fill).toEqual({ type: "none" });
    expect(line.stroke).toMatchObject({ color: "#0000ff", width: 4 });
  });

  it("convertit un texte simple (position, taille, couleur, ancrage, lignes)", () => {
    const { nodes } = svgToNodes(
      `<svg ${NS} viewBox="0 0 200 100"><text x="100" y="50" font-size="20" font-family="Arial" font-weight="bold" fill="#ff8800" text-anchor="middle">Bonjour &amp; <tspan x="100" dy="24">monde</tspan></text></svg>`,
      { x: 0, y: 0, w: 200, h: 100 },
    );
    const t = nodes[0] as TextNode;
    expect(t.type).toBe("text");
    expect(t.html).toBe("<p>Bonjour &amp;</p><p>monde</p>");
    expect(t.style.fontSize).toBe(20);
    expect(t.style.color).toBe("#ff8800");
    expect(t.style.bold).toBe(true);
    expect(t.style.align).toBe("center");
    expect(t.style.fontFamily).toContain("Arial");
    expect(t.x + t.w / 2).toBeCloseTo(100, 5); // centré sur l'ancre
    expect(t.y).toBeCloseTo(50 - 20 * 0.93, 5);
  });

  it("résout les styles : classes <style>, attribut style, héritage depuis <g>, currentColor, defs/use", () => {
    const { nodes } = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 100"><style>.k{fill:#112233}</style>` +
        `<defs><rect id="r" width="10" height="10"/></defs>` +
        `<g fill="#ff0000" stroke="#00ff00" stroke-width="3" color="#0000ff">` +
        `<rect class="k" width="10" height="10"/>` +
        `<rect width="10" height="10" style="fill:currentColor;stroke:none"/>` +
        `<use href="#r" x="50" y="60"/>` +
        `</g></svg>`,
      T,
    );
    expect(nodes).toHaveLength(3);
    expect((nodes[0] as RectNode).fill).toEqual({ type: "solid", color: "#112233" });
    expect((nodes[0] as RectNode).stroke?.color).toBe("#00ff00");
    expect((nodes[1] as RectNode).fill).toEqual({ type: "solid", color: "#0000ff" });
    expect((nodes[1] as RectNode).stroke).toBeUndefined();
    const u = nodes[2] as RectNode;
    expect([u.x, u.y]).toEqual([50, 60]);
    expect(u.fill).toEqual({ type: "solid", color: "#ff0000" });
  });

  it("convertit un dégradé simple et prévient pour ce qui n'est pas convertible", () => {
    const { nodes, warnings } = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 100"><defs>` +
        `<linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff0000"/><stop offset="100%" stop-color="#0000ff"/></linearGradient>` +
        `<pattern id="p" width="4" height="4"><rect width="2" height="2"/></pattern>` +
        `<filter id="f"><feGaussianBlur stdDeviation="2"/></filter></defs>` +
        `<rect width="50" height="50" fill="url(#g)"/>` +
        `<rect x="50" width="50" height="50" fill="url(#p)" stroke="#000"/>` +
        `<rect y="50" width="50" height="50" fill="#0f0" filter="url(#f)"/>` +
        `<image href="data:image/png;base64,iVBORw0KGgo=" width="5" height="5"/>` +
        `</svg>`,
      T,
    );
    expect((nodes[0] as RectNode).fill).toEqual({
      type: "linear",
      angle: 180,
      stops: [
        { offset: 0, color: "#ff0000" },
        { offset: 1, color: "#0000ff" },
      ],
    });
    expect((nodes[1] as RectNode).fill).toEqual({ type: "none" });
    expect(nodes).toHaveLength(3);
    expect(warnings.join("|")).toMatch(/motif/);
    expect(warnings.join("|")).toMatch(/filtre/);
    expect(warnings.join("|")).toMatch(/image intégrée/);
  });

  it("bake une transformation inclinée dans un tracé", () => {
    const { nodes } = svgToNodes(
      `<svg ${NS} viewBox="0 0 100 100"><rect width="20" height="20" fill="#000" transform="skewX(45)"/></svg>`,
      T,
    );
    const p = nodes[0] as PathNode;
    expect(p.type).toBe("path");
    expect(p.w).toBeCloseTo(40, 3);
    expect(p.h).toBeCloseTo(20, 3);
  });

  it("garde tel quel un tracé de plus de 5000 segments, sans planter", () => {
    const d = "M0 0 " + Array.from({ length: 5200 }, (_, i) => `L${(i % 100) + 1} ${Math.floor(i / 100)}`).join(" ");
    const { nodes, warnings } = svgToNodes(`<svg ${NS} viewBox="0 0 100 100"><path d="${d}" fill="#000"/></svg>`, {
      x: 10,
      y: 10,
      w: 200,
      h: 200,
    });
    expect(nodes).toHaveLength(1);
    const p = nodes[0] as PathNode;
    expect(p.d).toBe(d);
    expect(p.viewBox).toEqual({ w: 100, h: 100 });
    expect([p.x, p.y, p.w, p.h]).toEqual([10, 10, 200, 200]);
    expect(warnings.join("|")).toMatch(/Tracé complexe/);
  });

  it("ignore un tracé invalide avec avertissement, sans lever", () => {
    const { nodes, warnings } = svgToNodes(
      `<svg ${NS} viewBox="0 0 10 10"><path d="Q Q Q" fill="#000"/><rect width="5" height="5"/></svg>`,
      T,
    );
    expect(nodes).toHaveLength(1);
    expect(warnings.join("|")).toMatch(/invalide/);
  });

  it("n'exécute ni ne convertit rien d'actif, et lève sur un SVG invalide", () => {
    const { nodes } = svgToNodes(
      `<svg ${NS} viewBox="0 0 10 10"><script>x</script><rect width="5" height="5" onclick="x()"/></svg>`,
      T,
    );
    expect(nodes).toHaveLength(1);
    expect(() => svgToNodes("<svg", T)).toThrow(/SVG invalide/);
    expect(() => svgToNodes(`<svg ${NS}/>`, { x: 0, y: 0, w: 0, h: 10 })).toThrow(/zone/);
  });
});

// --- Miniatures ----------------------------------------------------------------------------------

describe("thumbSizeFor", () => {
  it("met le côté long à max, sans jamais agrandir", () => {
    expect(thumbSizeFor(1024, 512, 256)).toEqual({ width: 256, height: 128 });
    expect(thumbSizeFor(512, 1024, 256)).toEqual({ width: 128, height: 256 });
    expect(thumbSizeFor(100, 50, 256)).toEqual({ width: 100, height: 50 });
    expect(thumbSizeFor(256, 256, 256)).toEqual({ width: 256, height: 256 });
    expect(thumbSizeFor(10000, 1, 256)).toEqual({ width: 256, height: 1 });
    expect(thumbSizeFor(0, 0, 256)).toEqual({ width: 1, height: 1 });
  });
});
