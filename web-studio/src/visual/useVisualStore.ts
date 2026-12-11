/**
 * useVisualStore — état d'un visuel ouvert dans l'éditeur : undo/redo (100 pas, gestes coalescés par
 * `checkpoint` + `setQuiet`), persistance à deux niveaux et reprise après incident.
 *
 *  - REPRISE  : copie écrite ~800 ms après chaque modification dans `recovery` (jamais dans
 *               `drafts-store`, qui perdrait calques et images). Ne remplace pas le document.
 *  - ENREGISTRÉ : `flush()` (Ctrl+S, fermeture, perte de focus, filet toutes les 30 s) écrit le document,
 *               purge les assets orphelins et efface la copie de reprise.
 *
 * Sécurités contre la perte de données (cf. deck-store) :
 *  - un document chiffré indéchiffrable met `loadError` : plus aucune écriture, jamais de « vide » écrasant ;
 *  - tant que l'utilisateur n'a pas tranché « Restaurer / Ignorer », ni reprise ni enregistrement ne partent
 *    (ils écraseraient la copie qu'on propose de restaurer) ;
 *  - un nouveau visuel resté vierge n'est pas enregistré.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { VaultSecret } from "../crypto/local-vault";
import { reportError } from "../ui/crash-log";
import { useUndoable } from "../ui/useUndoable";
import { type AssetRef, assertAssetAllowed, hashBytes } from "./model/assets";
import { createVisualDoc, type VisualDoc } from "./model/doc";
import { addAsset } from "./model/ops";
import { createAssetLoader, type AssetLoader } from "./format/resources";
import {
  assetHashes,
  clearRecovery,
  getAsset,
  loadVisual,
  putAsset,
  putThumb,
  readRecovery,
  saveVisual,
  visualStore,
  writeRecovery,
} from "./visual-store";

export type SaveState = "saved" | "dirty" | "saving" | "error";

export interface VisualPersist {
  id: string;
  /** Élément pas encore enregistré : un visuel resté vierge n'est pas créé. */
  isNew?: boolean;
  onSaved?: (doc: VisualDoc, size: number) => void;
}

export interface RecoveryOffer {
  doc: VisualDoc;
  at: string;
}

export interface UseVisualStoreOptions {
  initial?: VisualDoc;
  secret?: VaultSecret;
  persist?: VisualPersist;
  /** Vignette à l'enregistrement (rendu de la 1re page). Échec silencieux : la vignette est régénérable. */
  makeThumb?: (doc: VisualDoc) => Promise<{ bytes: Uint8Array; mime: string } | undefined>;
  /** Délai d'écriture de la reprise (ms). */
  recoveryDelay?: number;
  /** Filet d'enregistrement périodique (ms). 0 = désactivé. */
  commitEvery?: number;
}

/** Un visuel « vierge » : une seule page, aucun calque, aucun asset. */
export function isVisualPristine(doc: VisualDoc): boolean {
  return doc.pages.length <= 1 && doc.pages.every((p) => p.layers.length === 0) && doc.assets.length === 0;
}

/** Décision pure d'écriture (testable) : voir le commentaire d'en-tête. */
export function shouldPersistVisual(s: {
  loaded: boolean;
  loadError: boolean;
  pendingRecovery: boolean;
  isNew: boolean;
  savedOnce: boolean;
  pristine: boolean;
}): boolean {
  if (!s.loaded || s.loadError || s.pendingRecovery) return false;
  if (s.isNew && !s.savedOnce && s.pristine) return false;
  return true;
}

export function useVisualStore(opts: UseVisualStoreOptions = {}) {
  const { initial, secret, persist, makeThumb, recoveryDelay = 800, commitEvery = 30_000 } = opts;
  const persistRef = useRef(persist);
  persistRef.current = persist;
  const secretRef = useRef(secret);
  secretRef.current = secret;
  const makeThumbRef = useRef(makeThumb);
  makeThumbRef.current = makeThumb;
  const persistId = persist?.id;

  const u = useUndoable<VisualDoc>(initial ?? createVisualDoc());
  const doc = u.value;
  const docRef = useRef(doc);
  docRef.current = doc;

  const [loaded, setLoaded] = useState(!!initial || !persistId);
  const loadedRef = useRef(!!initial || !persistId);
  const [loadError, setLoadError] = useState<string | undefined>();
  const loadErrorRef = useRef<string | undefined>(undefined);
  loadErrorRef.current = loadError;
  const [recovery, setRecovery] = useState<RecoveryOffer | undefined>();
  const recoveryRef = useRef<RecoveryOffer | undefined>(undefined);
  recoveryRef.current = recovery;
  const savedOnce = useRef(false);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const savedVersion = useRef<number>(u.version);
  /** Dernier document écrit (identité) : voir flush. */
  const savedDoc = useRef<VisualDoc | undefined>(undefined);
  const [assetsVersion, setAssetsVersion] = useState(0);

  // --- Chargement + détection d'une copie de reprise -------------------------------------------
  useEffect(() => {
    if (initial || !persistId) return;
    let cancelled = false;
    loadedRef.current = false;
    setLoaded(false);
    setLoadError(undefined);
    (async () => {
      try {
        const stored = await loadVisual(persistId, secretRef.current);
        const info = stored ? await visualStore.info(persistId) : undefined;
        const rec = await readRecovery(persistId, info?.updatedAt, secretRef.current);
        if (cancelled) return;
        if (stored) {
          docRef.current = stored;
          u.reset(stored);
          savedOnce.current = true;
        }
        if (rec && JSON.stringify(rec.doc) !== JSON.stringify(stored ?? null)) setRecovery(rec);
        loadedRef.current = true;
        setLoaded(true);
      } catch (err) {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial, persistId]);

  // Après chargement/reset, la version « enregistrée » est celle de l'état courant.
  useEffect(() => {
    if (loaded && !loadError) savedVersion.current = u.version;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  const dirty = u.version !== savedVersion.current && doc !== savedDoc.current;
  useEffect(() => {
    setSaveState((s) => (s === "saving" ? s : dirty ? "dirty" : s === "error" ? s : "saved"));
  }, [dirty]);

  const allowed = useCallback(
    () =>
      !!persistRef.current &&
      shouldPersistVisual({
        loaded: loadedRef.current,
        loadError: !!loadErrorRef.current,
        pendingRecovery: !!recoveryRef.current,
        isNew: !!persistRef.current.isNew,
        savedOnce: savedOnce.current,
        pristine: isVisualPristine(docRef.current),
      }),
    [],
  );

  // --- Reprise (débouncée) -----------------------------------------------------------------------
  useEffect(() => {
    if (!dirty || !persistId) return;
    const t = setTimeout(() => {
      if (!allowed()) return;
      writeRecovery(persistId, docRef.current, secretRef.current).catch((e) => reportError("visual-recovery", e));
    }, recoveryDelay);
    return () => clearTimeout(t);
  }, [doc, dirty, persistId, allowed, recoveryDelay]);

  // --- Enregistrement ------------------------------------------------------------------------------
  const isDirty = () => versionRef.current !== savedVersion.current && docRef.current !== savedDoc.current;
  const flush = useCallback(async (): Promise<number | undefined> => {
    const p = persistRef.current;
    if (!p) return undefined;
    // Retouche : les pixels vivent hors du document ; on les fige (assets) juste avant d'écrire.
    const pre = await beforeFlushRef.current?.();
    if (pre) docRef.current = pre.doc;
    if (!allowed()) return undefined;
    const snapshot = docRef.current;
    const version = versionRef.current;
    setSaveState("saving");
    try {
      const size = await saveVisual(p.id, snapshot, secretRef.current);
      savedOnce.current = true;
      // « Enregistré » = le document courant EST celui qui vient d'être écrit (identité) ou le stamp n'a pas bougé.
      // Pour Retouche, le crochet publie le document par setQuiet : son stamp n'est connu qu'au rendu suivant, donc le
      // stamp capturé avant l'écriture peut être périmé ; l'identité, elle, ne ment pas.
      savedDoc.current = snapshot;
      if (versionRef.current === version) savedVersion.current = version;
      setSaveState(isDirty() ? "dirty" : "saved");
      p.onSaved?.(snapshot, size);
      const mk = makeThumbRef.current;
      if (mk) {
        mk(snapshot)
          .then((t) => (t ? putThumb(p.id, t.bytes, t.mime, secretRef.current) : undefined))
          .catch(() => undefined);
      }
      return size;
    } catch (err) {
      reportError("visual-save", err);
      setSaveState("error");
      return undefined;
    }
  }, [allowed]);
  const versionRef = useRef(u.version);
  versionRef.current = u.version;
  /**
   * Crochet « avant écriture » (Retouche) : fige l'état hors-document et renvoie le document à écrire.
   * `changed` = vrai si le crochet vient de publier ce document par `setQuiet` (une seule fois, sans await ensuite).
   */
  const beforeFlushRef = useRef<(() => Promise<{ doc: VisualDoc; changed: boolean } | undefined>) | null>(null);
  const setBeforeFlush = useCallback((fn: (() => Promise<{ doc: VisualDoc; changed: boolean } | undefined>) | null) => {
    beforeFlushRef.current = fn;
  }, []);
  const flushRef = useRef(flush);
  flushRef.current = flush;

  // Filet périodique + perte de focus + fermeture : le document est enregistré sans geste explicite.
  useEffect(() => {
    if (!persistId) return;
    const tick = commitEvery > 0 ? setInterval(() => void flushRef.current(), commitEvery) : undefined;
    const onHide = () => {
      if (document.visibilityState === "hidden") void flushRef.current();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);
    return () => {
      if (tick) clearInterval(tick);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onHide);
      void flushRef.current(); // fermeture de l'éditeur
    };
  }, [persistId, commitEvery]);

  // --- Reprise : décisions de l'utilisateur ----------------------------------------------------
  const restoreRecovery = useCallback(() => {
    const r = recoveryRef.current;
    if (!r) return;
    recoveryRef.current = undefined;
    setRecovery(undefined);
    docRef.current = r.doc;
    u.set(r.doc); // un pas d'historique : « Annuler » revient à la version enregistrée
  }, [u]);
  const ignoreRecovery = useCallback(() => {
    recoveryRef.current = undefined;
    setRecovery(undefined);
    if (persistRef.current) void clearRecovery(persistRef.current.id);
  }, []);

  // --- Assets --------------------------------------------------------------------------------------
  const loaderRef = useRef<AssetLoader | null>(null);
  if (!loaderRef.current || (loaderRef.current as { __id?: string }).__id !== (persistId ?? "")) {
    loaderRef.current?.dispose();
    const l = createAssetLoader(persistId ?? "_", () => secretRef.current) as AssetLoader & { __id?: string };
    l.__id = persistId ?? "";
    loaderRef.current = l;
  }
  useEffect(() => () => loaderRef.current?.dispose(), []);

  /** Octets des assets d'un visuel non persisté (ouverture d'un .elium sans élément) — gardés en mémoire. */
  const memoryAssets = useRef(new Map<string, Uint8Array>());

  /** Enregistre les octets d'un asset déjà préparé (import) et l'ajoute au document. */
  const addAssetBytes = useCallback(
    async (asset: AssetRef, bytes: Uint8Array): Promise<void> => {
      const hash = asset.id || (await hashBytes(bytes));
      assertAssetAllowed(docRef.current.assets, { ...asset, id: hash });
      if (persistRef.current) await putAsset(persistRef.current.id, hash, bytes, secretRef.current);
      else memoryAssets.current.set(hash, bytes);
      u.set((d) => addAsset(d, { ...asset, id: hash }));
      setAssetsVersion((v) => v + 1);
    },
    [u],
  );

  /** Écrit les octets d'un asset SANS toucher au document ni aux plafonds du Studio (pixels de Retouche). */
  const putAssetBytes = useCallback(async (hash: string, bytes: Uint8Array): Promise<void> => {
    if (persistRef.current) await putAsset(persistRef.current.id, hash, bytes, secretRef.current);
    else memoryAssets.current.set(hash, bytes);
  }, []);

  const readAsset = useCallback(async (hash: string): Promise<Uint8Array | undefined> => {
    const mem = memoryAssets.current.get(hash);
    if (mem) return mem;
    const p = persistRef.current;
    return p ? getAsset(p.id, hash, secretRef.current) : undefined;
  }, []);

  const memUrls = useRef(new Map<string, string>());
  useEffect(() => {
    const urls = memUrls.current;
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  /** URL d'affichage d'un asset (chargement paresseux, cache LRU). */
  const assetUrl = useCallback(async (hash: string, mime: string): Promise<string | undefined> => {
    const mem = memoryAssets.current.get(hash);
    if (mem) {
      let url = memUrls.current.get(hash);
      if (!url) {
        url = URL.createObjectURL(new Blob([mem as unknown as BlobPart], { type: mime }));
        memUrls.current.set(hash, url);
      }
      return url;
    }
    return loaderRef.current!.url(hash, mime);
  }, []);

  const storedAssetHashes = useCallback(
    async () => (persistId ? assetHashes(persistId) : [...memoryAssets.current.keys()]),
    [persistId],
  );

  /** Remplace tout le document (gabarit, import) en un seul pas d'historique. */
  const replaceDoc = useCallback((next: VisualDoc) => u.set(next), [u]);

  return useMemo(
    () => ({
      doc,
      loading: !loaded && !loadError,
      loadError,
      recovery,
      restoreRecovery,
      ignoreRecovery,
      set: u.set,
      setQuiet: u.setQuiet,
      checkpoint: u.checkpoint,
      undo: u.undo,
      redo: u.redo,
      canUndo: u.canUndo,
      canRedo: u.canRedo,
      dirty,
      saveState,
      flush,
      getDoc: () => docRef.current,
      replaceDoc,
      addAssetBytes,
      putAssetBytes,
      setBeforeFlush,
      readAsset,
      assetUrl,
      storedAssetHashes,
      assetsVersion,
      persisted: !!persistId,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc, loaded, loadError, recovery, u.canUndo, u.canRedo, dirty, saveState, assetsVersion, persistId, flush],
  );
}

export type VisualStore = ReturnType<typeof useVisualStore>;
