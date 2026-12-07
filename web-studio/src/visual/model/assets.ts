/**
 * Elium Studio — ressources (images). Dans le document : uniquement des références (`AssetRef`),
 * jamais d'octets ni de base64. Les octets vivent dans le magasin d'assets (IndexedDB, chiffré au
 * repos) puis dans `resources/` du `.elium`, dédupliqués par sha256.
 */

export type AssetKind = "image";

export interface AssetRef {
  /** sha256 hexadécimal des octets d'origine (adresse de contenu, déduplication). */
  id: string;
  name: string;
  mime: string;
  /** Taille en octets des données stockées. */
  size: number;
  width: number;
  height: number;
  kind: AssetKind;
  /** Texte alternatif par défaut proposé à l'insertion. */
  alt?: string;
}

export interface VisualLimits {
  /** Mégapixels maximum par image. */
  maxMegapixels: number;
  /** Nombre maximum d'assets par projet. */
  maxAssets: number;
  /** Octets maximum par projet (somme des assets). */
  maxProjectBytes: number;
}

export const DEFAULT_LIMITS: VisualLimits = {
  maxMegapixels: 40,
  maxAssets: 100,
  maxProjectBytes: 256 * 1024 * 1024,
};

const LIMITS_KEY = "elium_visual_limits";

/** Limites effectives : valeurs par défaut, surchargées par les réglages locaux (jamais au-dessus de x4). */
export function getLimits(storage: Pick<Storage, "getItem"> | undefined = safeStorage()): VisualLimits {
  try {
    const raw = storage?.getItem(LIMITS_KEY);
    if (!raw) return DEFAULT_LIMITS;
    const p = JSON.parse(raw) as Partial<VisualLimits>;
    const pick = (v: unknown, d: number) => (typeof v === "number" && v > 0 && v <= d * 4 ? v : d);
    return {
      maxMegapixels: pick(p.maxMegapixels, DEFAULT_LIMITS.maxMegapixels),
      maxAssets: pick(p.maxAssets, DEFAULT_LIMITS.maxAssets),
      maxProjectBytes: pick(p.maxProjectBytes, DEFAULT_LIMITS.maxProjectBytes),
    };
  } catch {
    return DEFAULT_LIMITS;
  }
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export class AssetLimitError extends Error {}

/** Vérifie qu'un nouvel asset respecte les limites ; lève une erreur française explicite sinon. */
export function assertAssetAllowed(
  existing: AssetRef[],
  candidate: { id: string; size: number; width: number; height: number },
  limits: VisualLimits = getLimits(),
): void {
  const mp = (candidate.width * candidate.height) / 1_000_000;
  if (mp > limits.maxMegapixels)
    throw new AssetLimitError(
      `Cette image fait ${mp.toFixed(1)} Mpx : la limite est de ${limits.maxMegapixels} Mpx par image. Réduisez-la avant de l'insérer.`,
    );
  if (existing.some((a) => a.id === candidate.id)) return; // déjà présente : dédupliquée, ne coûte rien
  if (existing.length >= limits.maxAssets)
    throw new AssetLimitError(`Ce visuel contient déjà ${limits.maxAssets} images, le maximum autorisé.`);
  const used = existing.reduce((s, a) => s + a.size, 0);
  if (used + candidate.size > limits.maxProjectBytes)
    throw new AssetLimitError(
      `Ajouter cette image dépasserait ${Math.round(limits.maxProjectBytes / 1048576)} Mio pour ce visuel.`,
    );
}

/** sha256 hexadécimal (Web Crypto). */
export async function hashBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const ASSET_ID_RE = /^[0-9a-f]{64}$/;

/** Types MIME d'image acceptés à l'import (le décodage réel est vérifié ensuite). */
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml", "image/avif", "image/tiff"];

/** Type MIME d'après l'extension, quand le navigateur n'en donne pas (TIFF, AVIF sous Windows…). */
export function mimeFromName(name: string): string | undefined {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  return (
    {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      svg: "image/svg+xml",
      avif: "image/avif",
      tif: "image/tiff",
      tiff: "image/tiff",
    } as Record<string, string>
  )[ext];
}
