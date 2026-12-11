/// <reference lib="webworker" />
/**
 * Worker Retouche : exécute une opération de pixels nommée hors du fil principal. Le tampon est transféré (pas copié).
 * L'annulation est coopérative : le client termine le worker (le calcul s'arrête net, rien n'est appliqué).
 */
import { PIXEL_OPS } from "../filters/registry";
import type { Pixmap } from "./pixmap";

interface Request {
  id: number;
  op: string;
  params: Record<string, unknown>;
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

self.onmessage = (e: MessageEvent<Request>) => {
  const { id, op, params, width, height, buffer } = e.data;
  try {
    const fn = PIXEL_OPS[op];
    if (!fn) throw new Error(`Opération inconnue : ${op}`);
    const src: Pixmap = { width, height, data: new Uint8ClampedArray(buffer) };
    let last = 0;
    const out = fn(src, params, {
      progress: (f) => {
        const now = performance.now();
        if (now - last > 80 || f >= 1) {
          last = now;
          (self as unknown as Worker).postMessage({ id, progress: f });
        }
      },
    });
    const outBuf = out.data.buffer as ArrayBuffer;
    (self as unknown as Worker).postMessage({ id, done: true, width: out.width, height: out.height, buffer: outBuf }, [
      outBuf,
    ]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
