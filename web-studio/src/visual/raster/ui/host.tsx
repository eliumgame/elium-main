/**
 * Contexte partagé de l'éditeur Retouche : la session, les notifications, l'exécution d'opérations longues
 * (progression + annulation, hors fil principal) et la couleur de premier plan. Les panneaux l'utilisent
 * via `useRasterHost()` ; ils se redessinent quand la session change (`useSessionVersion`).
 */
import { createContext, useContext, useEffect, useState } from "react";
import type { RasterSession, SessionEvent } from "../engine/session";
import type { AdjustmentType } from "../model/doc";

export interface JobHandle {
  signal: { aborted: boolean };
  progress: (fraction: number) => void;
}

export interface RasterHost {
  session: RasterSession;
  /** Message court annoncé aux lecteurs d'écran et affiché dans la barre d'état. */
  notify: (message: string) => void;
  /**
   * Exécute une opération longue avec une fenêtre de progression et un bouton « Annuler ».
   * Renvoie `undefined` si l'utilisateur annule ; une erreur est notifiée (et renvoie `undefined`) au lieu d'être levée.
   */
  runJob: <T>(label: string, fn: (job: JobHandle) => Promise<T>) => Promise<T | undefined>;
  /** Couleur de premier plan / d'arrière-plan (RVB 0..255). */
  fg: [number, number, number];
  bg: [number, number, number];
  setFg: (c: [number, number, number]) => void;
  setBg: (c: [number, number, number]) => void;
  /** Rectangle visible du document (coordonnées image) : sert d'aperçu aux filtres. */
  visibleRect: () => { x: number; y: number; w: number; h: number };
  /** Cible de la peinture : les pixels du calque actif ou son masque (noir = cacher, blanc = révéler). */
  editTarget: "layer" | "mask";
  setEditTarget: (t: "layer" | "mask") => void;
  /** Ouvre le panneau Réglages (nouveau calque de réglage de ce type, ou édition du calque de réglage `layerId`). */
  openAdjust: (type?: AdjustmentType, layerId?: string) => void;
  /** Enregistre tout de suite (ex. après un caviardage : plus aucune trace des anciens pixels). */
  persistNow: () => Promise<void>;
}

export const RasterHostContext = createContext<RasterHost | null>(null);

export function useRasterHost(): RasterHost {
  const h = useContext(RasterHostContext);
  if (!h) throw new Error("useRasterHost : hors de RetouchView.");
  return h;
}

/** Numéro de version de la session, incrémenté (au plus une fois par image) à chaque changement. */
export function useSessionVersion(
  session: RasterSession,
  kinds: SessionEvent["kind"][] = ["pixels", "structure", "selection"],
): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    let raf = 0;
    const off = session.subscribe((e) => {
      if (!kinds.includes(e.kind)) return;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setV((x) => x + 1);
      });
    });
    return () => {
      off();
      if (raf) cancelAnimationFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  return v;
}
