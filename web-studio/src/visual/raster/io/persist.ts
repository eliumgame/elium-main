/**
 * Persistance d'une session Retouche dans un `VisualDoc` : chaque calque raster et chaque masque est encodé en PNG,
 * adressé par sha256 et rangé comme asset du visuel (chiffré au repos, puis ressource chiffrée du `.elium`). Le JSON
 * du document ne contient que des identifiants. Seuls les calques modifiés depuis le dernier instantané sont ré-encodés.
 */
import { hashBytes, type AssetRef } from "../../model/assets";
import type { VisualDoc } from "../../model/doc";
import { RasterSession } from "../engine/session";
import {
  RASTER_LIMITS,
  RasterDocError,
  assertRasterSize,
  rasterAssetIds,
  rasterOf,
  toVisualDoc,
  validateRasterDoc,
  type RasterDoc,
  type RasterLayer,
} from "../model/doc";
import { TileGrid } from "../model/tiles";
import { decodePng, encodePngRows, pngInfo } from "./png";

const rasterOfAny = (d: VisualDoc): RasterDoc | undefined => d.raster as RasterDoc | undefined;

export type PutAsset = (hash: string, bytes: Uint8Array) => Promise<void>;
export type GetAsset = (hash: string) => Promise<Uint8Array | undefined>;

interface Cached {
  revision: number;
  ref: AssetRef;
}

/** Mémoire entre deux instantanés : un calque inchangé n'est pas ré-encodé. */
export class SnapshotCache {
  readonly layers = new Map<string, Cached>();
  readonly masks = new Map<string, Cached>();
}

async function encodeGrid(
  g: TileGrid,
  name: string,
  dpi: number,
  signal?: { aborted: boolean },
): Promise<{ bytes: Uint8Array; ref: Omit<AssetRef, "id"> }> {
  const bytes = await encodePngRows(g.width, g.height, (y) => g.readRect({ x: 0, y, w: g.width, h: 1 }).data, {
    dpi,
    ...(signal ? { signal } : {}),
  });
  return {
    bytes,
    ref: { name, mime: "image/png", size: bytes.length, width: g.width, height: g.height, kind: "image" },
  };
}

/**
 * Écrit les pixels modifiés (assets) puis renvoie le `VisualDoc` correspondant à l'état courant. Les assets de
 * l'ancien état restent jusqu'au ramasse-miettes de l'enregistrement (aucune perte si on plante entre-temps).
 */
export async function snapshotSession(
  session: RasterSession,
  cache: SnapshotCache,
  put: PutAsset,
  signal?: { aborted: boolean },
  base?: VisualDoc,
): Promise<VisualDoc> {
  const refs = new Map<string, AssetRef>();
  const layers: RasterLayer[] = [];
  for (const l of session.doc.layers) {
    const out: RasterLayer = { ...l };
    delete out.assetId;
    delete out.maskAssetId;
    if (l.kind === "raster") {
      const g = session.grids.get(l.id);
      if (g && (g.tileCount > 0 || g.revision > 0)) {
        let c = cache.layers.get(l.id);
        if (!c || c.revision !== g.revision) {
          const rev = g.revision; // avant l'encodage : une retouche pendant l'encodage sera reprise au prochain instantané
          const { bytes, ref } = await encodeGrid(g, `${l.name}.png`, session.doc.dpi, signal);
          const id = await hashBytes(bytes);
          await put(id, bytes);
          c = { revision: rev, ref: { id, ...ref } };
          cache.layers.set(l.id, c);
        }
        out.assetId = c.ref.id;
        refs.set(c.ref.id, c.ref);
      }
    }
    const m = session.masks.get(l.id);
    if (m) {
      let c = cache.masks.get(l.id);
      if (!c || c.revision !== m.revision) {
        const rev = m.revision;
        const { bytes, ref } = await encodeGrid(m, `${l.name}-masque.png`, session.doc.dpi, signal);
        const id = await hashBytes(bytes);
        await put(id, bytes);
        c = { revision: rev, ref: { id, ...ref } };
        cache.masks.set(l.id, c);
      }
      out.maskAssetId = c.ref.id;
      refs.set(c.ref.id, c.ref);
    }
    layers.push(out);
  }
  const raster: RasterDoc = { ...session.doc, layers };
  const out = toVisualDoc(raster, [...refs.values()]);
  if (!base) return out;
  // Le même visuel peut aussi porter un design (Studio) : on le conserve, on ne remplace que la partie raster.
  const oldRaster = new Set(rasterAssetIds(rasterOfAny(base)));
  const kept = base.assets.filter((a) => !oldRaster.has(a.id) && !refs.has(a.id));
  return {
    ...base,
    mode: "retouch",
    raster,
    assets: [...kept, ...refs.values()],
    artboard: base.pages.some((p) => p.layers.length) ? base.artboard : out.artboard,
    pages: base.pages.length ? base.pages : out.pages,
  };
}

export interface LoadResult {
  session: RasterSession;
  /** Pré-rempli avec les assets déjà enregistrés : le premier instantané ne ré-encode rien. */
  cache: SnapshotCache;
  /** Calques dont les pixels sont introuvables ou illisibles (ils s'ouvrent vides, l'utilisateur est prévenu). */
  missing: string[];
}

/** Reconstruit une session depuis un `VisualDoc` en mode retouche. Lève RasterDocError si le document est inexploitable. */
export async function loadSession(doc: VisualDoc, get: GetAsset): Promise<LoadResult> {
  const raw = rasterOf(doc);
  if (!raw) throw new RasterDocError("Ce visuel n'est pas un document de retouche.");
  const rd = validateRasterDoc(raw);
  const session = new RasterSession(rd);
  const missing: string[] = [];
  const cache = new SnapshotCache();
  const refOf = (id: string) => doc.assets.find((a) => a.id === id);
  const read = async (hash: string, layerName: string): Promise<TileGrid | undefined> => {
    try {
      const bytes = await get(hash);
      if (!bytes) throw new Error("absent");
      const { width, height } = pngInfo(bytes);
      if (width !== rd.width || height !== rd.height) assertRasterSize(width, height);
      return TileGrid.fromPixmap(await decodePng(bytes, RASTER_LIMITS.maxMegapixels * 1_000_000));
    } catch {
      missing.push(layerName);
      return undefined;
    }
  };
  for (const l of rd.layers) {
    if (l.kind === "raster" && l.assetId) {
      const g = await read(l.assetId, l.name);
      if (g) {
        session.grids.set(l.id, g);
        const ref = refOf(l.assetId);
        if (ref) cache.layers.set(l.id, { revision: g.revision, ref });
      }
    }
    if (l.maskAssetId) {
      const m = await read(l.maskAssetId, `${l.name} (masque)`);
      if (m) {
        const mask = new TileGrid(m.width, m.height, [255, 255, 255, 255]);
        mask.writeRect({ x: 0, y: 0, w: m.width, h: m.height }, m.toPixmap());
        mask.clearDirty();
        session.masks.set(l.id, mask);
        const ref = refOf(l.maskAssetId);
        if (ref) cache.masks.set(l.id, { revision: mask.revision, ref });
      }
    }
  }
  return { session, missing, cache };
}
