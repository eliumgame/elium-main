/**
 * Client du Worker Retouche. `runPixelOp` exécute une opération nommée du registre sur un Pixmap :
 *  - dans un Worker quand c'est possible (le fil principal ne gèle jamais) ; annulation = arrêt immédiat du worker ;
 *  - sinon sur le fil principal, en tranches (le registre rend la main via `tick`), avec annulation coopérative.
 * Le Pixmap d'entrée est COPIÉ avant transfert : l'appelant garde ses pixels (utile pour l'aperçu et l'historique).
 */
import { PIXEL_OPS } from "../filters/registry";
import { JobAborted, type Pixmap } from "./pixmap";

export interface RunOptions {
  onProgress?: (fraction: number) => void;
  signal?: { aborted: boolean };
}

let nextId = 1;

function canUseWorker(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof window !== "undefined" &&
    !(globalThis as { __ELIUM_NO_WORKER__?: boolean }).__ELIUM_NO_WORKER__
  );
}

export async function runPixelOp(
  op: string,
  src: Pixmap,
  params: Record<string, unknown> = {},
  opts: RunOptions = {},
): Promise<Pixmap> {
  if (opts.signal?.aborted) throw new JobAborted();
  if (!canUseWorker()) {
    const fn = PIXEL_OPS[op];
    if (!fn) throw new Error(`Opération inconnue : ${op}`);
    return fn(src, params, { progress: opts.onProgress, signal: opts.signal });
  }
  return new Promise<Pixmap>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    } catch {
      const fn = PIXEL_OPS[op];
      if (!fn) return reject(new Error(`Opération inconnue : ${op}`));
      try {
        return resolve(fn(src, params, { progress: opts.onProgress, signal: opts.signal }));
      } catch (e) {
        return reject(e);
      }
    }
    const id = nextId++;
    const watch = setInterval(() => {
      if (opts.signal?.aborted) {
        clearInterval(watch);
        worker.terminate();
        reject(new JobAborted());
      }
    }, 50);
    const finish = () => {
      clearInterval(watch);
      worker.terminate();
    };
    worker.onmessage = (e: MessageEvent) => {
      const m = e.data as {
        id: number;
        progress?: number;
        done?: boolean;
        error?: string;
        width?: number;
        height?: number;
        buffer?: ArrayBuffer;
      };
      if (m.id !== id) return;
      if (m.progress !== undefined) opts.onProgress?.(m.progress);
      else if (m.error) {
        finish();
        reject(new Error(m.error));
      } else if (m.done) {
        finish();
        resolve({ width: m.width!, height: m.height!, data: new Uint8ClampedArray(m.buffer!) });
      }
    };
    worker.onerror = (e) => (finish(), reject(new Error(e.message || "Erreur du worker de retouche.")));
    const copy = new Uint8ClampedArray(src.data); // copie : l'appelant conserve ses pixels
    worker.postMessage({ id, op, params, width: src.width, height: src.height, buffer: copy.buffer }, [copy.buffer]);
  });
}
