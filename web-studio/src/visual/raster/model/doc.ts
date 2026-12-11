/**
 * Document Retouche : métadonnées JSON uniquement. Les pixels de chaque calque (et son masque) sont des assets
 * (PNG, adressés par sha256) du même visuel : stockés chiffrés, jamais de data URL dans le contenu. Le document
 * est porté par `VisualDoc.raster` avec `VisualDoc.mode === "retouch"` : même store `visuals`, même `.elium`.
 * La sélection n'est PAS persistée (état d'édition volatil).
 */
import type { AssetRef } from "../../model/assets";
import { VISUAL_DOC_VERSION, newId, type VisualDoc } from "../../model/doc";

export const RASTER_DOC_VERSION = 1;

export type RasterBlendMode = "normal" | "multiply" | "screen" | "overlay" | "darken" | "lighten" | "soft-light";
export const RASTER_BLEND_MODES: RasterBlendMode[] = [
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "soft-light",
];

export type AdjustmentType =
  | "brightness"
  | "contrast"
  | "exposure"
  | "levels"
  | "curves"
  | "hsl"
  | "saturation"
  | "white-balance"
  | "sharpen"
  | "blur"
  | "noise"
  | "threshold"
  | "posterize";

export const ADJUSTMENT_TYPES: AdjustmentType[] = [
  "brightness",
  "contrast",
  "exposure",
  "levels",
  "curves",
  "hsl",
  "saturation",
  "white-balance",
  "sharpen",
  "blur",
  "noise",
  "threshold",
  "posterize",
];

export interface AdjustmentParams {
  type: AdjustmentType;
  values: Record<string, number | number[] | string>;
}

export interface RasterLayer {
  id: string;
  name: string;
  kind: "raster" | "adjustment";
  visible: boolean;
  locked: boolean;
  /** 0..1 */
  opacity: number;
  blendMode: RasterBlendMode;
  /** Pixels du calque (asset PNG). Absent = calque vide. */
  assetId?: string;
  /** Masque (asset PNG, valeur dans le canal rouge). Absent = pas de masque. */
  maskAssetId?: string;
  /** Masque actif (false = masque conservé mais ignoré). */
  maskEnabled?: boolean;
  /** Décalage du calque dans le document (pixels). */
  offset?: { x: number; y: number };
  adjustment?: AdjustmentParams;
  /** Détouré au calque inférieur : l'effet ne s'applique que là où le calque du dessous est opaque. */
  clipped?: boolean;
  /** Étiquette de couleur dans le panneau des calques. */
  colorTag?: string;
}

export interface RasterDoc {
  version: typeof RASTER_DOC_VERSION;
  mode: "retouch";
  width: number;
  height: number;
  dpi: number;
  colorSpace: "srgb";
  layers: RasterLayer[];
  activeLayerId: string;
  /** Texte extrait par OCR (action explicite), indexé par la recherche. */
  ocr?: { text: string; lang: string; at: string };
  /** Provenance de l'image ouverte (nom, type) — jamais le contenu des métadonnées EXIF. */
  source?: { name: string; mime: string };
}

// --- Plafonds (cahier des charges) -------------------------------------------------------------

export const RASTER_LIMITS = {
  /** Mégapixels par calque. */
  maxMegapixels: 40,
  maxLayers: 16,
  /** Octets de pixels en mémoire par document (calques + masques), hors historique. */
  maxDocBytes: 512 * 1024 * 1024,
  /** Octets d'historique. */
  maxHistoryBytes: 256 * 1024 * 1024,
  /** Côté maximal d'un calque. */
  maxSide: 16384,
} as const;

export const megapixelsOf = (w: number, h: number) => (w * h) / 1_000_000;

/** Octets nécessaires à un calque plein (RGBA) — majorant : les tuiles vides ne coûtent rien. */
export const layerBytes = (w: number, h: number) => w * h * 4;

export class RasterLimitError extends Error {
  constructor(
    message: string,
    readonly code: "megapixels" | "layers" | "memory" | "side",
  ) {
    super(message);
    this.name = "RasterLimitError";
  }
}

/** Vérifie qu'on peut créer/ouvrir un calque de cette taille ; lève une erreur explicite sinon (jamais de plantage). */
export function assertRasterSize(width: number, height: number): void {
  if (!(width >= 1 && height >= 1)) throw new RasterLimitError("Dimensions d'image invalides.", "side");
  if (Math.max(width, height) > RASTER_LIMITS.maxSide)
    throw new RasterLimitError(`Image trop grande : ${RASTER_LIMITS.maxSide} px maximum par côté.`, "side");
  if (megapixelsOf(width, height) > RASTER_LIMITS.maxMegapixels)
    throw new RasterLimitError(
      `Image trop grande : ${megapixelsOf(width, height).toFixed(1)} Mpx (maximum ${RASTER_LIMITS.maxMegapixels} Mpx). Réduisez-la avant de l'ouvrir.`,
      "megapixels",
    );
}

/** Peut-on ajouter un calque raster de plus ? Propose l'aplatissement sinon. */
export function assertCanAddLayer(doc: RasterDoc, extraBytes = layerBytes(doc.width, doc.height)): void {
  if (doc.layers.length >= RASTER_LIMITS.maxLayers)
    throw new RasterLimitError(
      `Limite de ${RASTER_LIMITS.maxLayers} calques atteinte : fusionnez ou aplatissez des calques.`,
      "layers",
    );
  const used = estimateDocBytes(doc);
  if (used + extraBytes > RASTER_LIMITS.maxDocBytes)
    throw new RasterLimitError(
      "Mémoire du document insuffisante : aplatissez les calques ou réduisez l'image.",
      "memory",
    );
}

/** Estimation haute de la mémoire de pixels d'un document (calques raster + masques). */
export function estimateDocBytes(doc: RasterDoc): number {
  const per = layerBytes(doc.width, doc.height);
  let n = 0;
  for (const l of doc.layers) {
    if (l.kind === "raster") n += per;
    if (l.maskAssetId) n += per / 4; // un masque coûte 1 octet utile par pixel, alloué en RGBA par tuile
  }
  return n;
}

// --- Fabriques ----------------------------------------------------------------------------------

export function newRasterLayer(name: string, over: Partial<RasterLayer> = {}): RasterLayer {
  return {
    id: newId("l"),
    name,
    kind: "raster",
    visible: true,
    locked: false,
    opacity: 1,
    blendMode: "normal",
    ...over,
  };
}

export function newAdjustmentLayer(adj: AdjustmentParams, name: string): RasterLayer {
  return {
    id: newId("l"),
    name,
    kind: "adjustment",
    visible: true,
    locked: false,
    opacity: 1,
    blendMode: "normal",
    adjustment: adj,
  };
}

export interface NewRasterOptions {
  width: number;
  height: number;
  dpi?: number;
  /** Couleur du calque de fond ; absent = fond transparent. */
  background?: string;
  name?: string;
}

export function createRasterDoc(o: NewRasterOptions): RasterDoc {
  assertRasterSize(o.width, o.height);
  const layer = newRasterLayer(o.name ?? "Arrière-plan");
  return {
    version: RASTER_DOC_VERSION,
    mode: "retouch",
    width: Math.round(o.width),
    height: Math.round(o.height),
    dpi: Math.min(1200, Math.max(1, Math.round(o.dpi ?? 72))),
    colorSpace: "srgb",
    layers: [layer],
    activeLayerId: layer.id,
  };
}

/** Enveloppe un document raster dans un `VisualDoc` (même store, même format .elium). */
export function toVisualDoc(raster: RasterDoc, assets: AssetRef[]): VisualDoc {
  return {
    version: VISUAL_DOC_VERSION,
    mode: "retouch",
    artboard: { width: raster.width, height: raster.height, unit: "px", dpi: raster.dpi, background: "#ffffff" },
    pages: [{ id: "page-retouche", name: "Retouche", layers: [] }],
    assets,
    raster,
  };
}

export function rasterOf(doc: VisualDoc): RasterDoc | undefined {
  return doc.mode === "retouch" && doc.raster ? (doc.raster as RasterDoc) : undefined;
}

/** Ids d'assets référencés par un document raster (ramasse-miettes des ressources). */
export function rasterAssetIds(r: RasterDoc | undefined): string[] {
  const out: string[] = [];
  for (const l of r?.layers ?? []) {
    if (l.assetId) out.push(l.assetId);
    if (l.maskAssetId) out.push(l.maskAssetId);
  }
  return out;
}

// --- Validation -------------------------------------------------------------------------------

export class RasterDocError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RasterDocError";
  }
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const num = (v: unknown, d: number, lo = -Infinity, hi = Infinity) => (isNum(v) ? Math.min(hi, Math.max(lo, v)) : d);
const str = (v: unknown, d: string, max = 200) => (typeof v === "string" ? v.slice(0, max) : d);
const ID_RE = /^[0-9a-f]{64}$/;

/** Normalise un document raster lu depuis le disque : rejette l'inexploitable, borne le reste, ne fait confiance à rien. */
export function validateRasterDoc(raw: unknown): RasterDoc {
  if (!raw || typeof raw !== "object") throw new RasterDocError("Retouche illisible : document raster absent.");
  const d = raw as Partial<Record<keyof RasterDoc, unknown>>;
  const width = Math.round(num(d.width, 0));
  const height = Math.round(num(d.height, 0));
  try {
    assertRasterSize(width, height);
  } catch (e) {
    throw new RasterDocError(`Retouche illisible : ${(e as Error).message}`);
  }
  const rawLayers = Array.isArray(d.layers) ? (d.layers as unknown[]) : [];
  if (!rawLayers.length) throw new RasterDocError("Retouche illisible : aucun calque.");
  const seen = new Set<string>();
  const layers: RasterLayer[] = [];
  for (const rl of rawLayers.slice(0, RASTER_LIMITS.maxLayers)) {
    if (!rl || typeof rl !== "object") continue;
    const l = rl as Partial<Record<keyof RasterLayer, unknown>>;
    let id = str(l.id, "", 80);
    while (!id || seen.has(id)) id = newId("l");
    seen.add(id);
    const kind = l.kind === "adjustment" ? "adjustment" : "raster";
    const layer: RasterLayer = {
      id,
      name: str(l.name, "Calque", 200),
      kind,
      visible: l.visible !== false,
      locked: l.locked === true,
      opacity: num(l.opacity, 1, 0, 1),
      blendMode: RASTER_BLEND_MODES.includes(l.blendMode as RasterBlendMode)
        ? (l.blendMode as RasterBlendMode)
        : "normal",
    };
    if (typeof l.assetId === "string" && ID_RE.test(l.assetId)) layer.assetId = l.assetId;
    if (typeof l.maskAssetId === "string" && ID_RE.test(l.maskAssetId)) layer.maskAssetId = l.maskAssetId;
    if (l.maskEnabled === false) layer.maskEnabled = false;
    if (l.clipped === true) layer.clipped = true;
    if (typeof l.colorTag === "string") layer.colorTag = str(l.colorTag, "", 32);
    const off = l.offset as { x?: unknown; y?: unknown } | undefined;
    if (off && (isNum(off.x) || isNum(off.y)))
      layer.offset = { x: Math.round(num(off.x, 0, -1e5, 1e5)), y: Math.round(num(off.y, 0, -1e5, 1e5)) };
    if (kind === "adjustment") {
      const a = l.adjustment as Partial<AdjustmentParams> | undefined;
      if (!a || !ADJUSTMENT_TYPES.includes(a.type as AdjustmentType)) continue; // réglage inconnu : calque écarté
      const values: AdjustmentParams["values"] = {};
      for (const [k, v] of Object.entries(a.values ?? {}).slice(0, 64)) {
        if (isNum(v)) values[k.slice(0, 40)] = v;
        else if (typeof v === "string") values[k.slice(0, 40)] = v.slice(0, 200);
        else if (Array.isArray(v) && v.length <= 1024 && v.every(isNum)) values[k.slice(0, 40)] = v as number[];
      }
      layer.adjustment = { type: a.type as AdjustmentType, values };
    }
    layers.push(layer);
  }
  if (!layers.length) throw new RasterDocError("Retouche illisible : aucun calque exploitable.");
  const active =
    typeof d.activeLayerId === "string" && layers.some((l) => l.id === d.activeLayerId)
      ? (d.activeLayerId as string)
      : layers[layers.length - 1]!.id;
  const out: RasterDoc = {
    version: RASTER_DOC_VERSION,
    mode: "retouch",
    width,
    height,
    dpi: Math.round(num(d.dpi, 72, 1, 1200)),
    colorSpace: "srgb",
    layers,
    activeLayerId: active,
  };
  const ocr = d.ocr as { text?: unknown; lang?: unknown; at?: unknown } | undefined;
  if (ocr && typeof ocr.text === "string")
    out.ocr = { text: ocr.text.slice(0, 2_000_000), lang: str(ocr.lang, "fra", 20), at: str(ocr.at, "", 40) };
  const src = d.source as { name?: unknown; mime?: unknown } | undefined;
  if (src && typeof src.name === "string") out.source = { name: str(src.name, "", 200), mime: str(src.mime, "", 100) };
  return out;
}
