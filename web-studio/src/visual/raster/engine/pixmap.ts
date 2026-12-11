/**
 * Pixmap : tampon RGBA 8 bits, NON prémultiplié, sRGB — le seul format de pixels du moteur Retouche.
 * Pur (aucun DOM) : utilisable sous Node (tests) et dans un Worker.
 */
export interface Pixmap {
  width: number;
  height: number;
  /** width × height × 4 octets, ordre R, G, B, A. */
  data: Uint8ClampedArray;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Rappel de progression (0..1) et annulation coopérative pour les opérations longues. */
export interface Job {
  progress?: (fraction: number) => void;
  signal?: { aborted: boolean };
}

export class JobAborted extends Error {
  constructor() {
    super("Opération annulée");
    this.name = "JobAborted";
  }
}

/** À appeler régulièrement dans une boucle longue (par ligne ou par bloc) : lève JobAborted si annulé. */
export function tick(job: Job | undefined, fraction: number): void {
  if (job?.signal?.aborted) throw new JobAborted();
  job?.progress?.(fraction);
}

export function createPixmap(width: number, height: number, fill?: [number, number, number, number]): Pixmap {
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill)
    for (let i = 0; i < data.length; i += 4) {
      data[i] = fill[0];
      data[i + 1] = fill[1];
      data[i + 2] = fill[2];
      data[i + 3] = fill[3];
    }
  return { width, height, data };
}

export function clonePixmap(p: Pixmap): Pixmap {
  return { width: p.width, height: p.height, data: new Uint8ClampedArray(p.data) };
}

export const pixelIndex = (p: Pixmap, x: number, y: number) => (y * p.width + x) * 4;

export function getPixel(p: Pixmap, x: number, y: number): [number, number, number, number] {
  const i = pixelIndex(p, x, y);
  return [p.data[i]!, p.data[i + 1]!, p.data[i + 2]!, p.data[i + 3]!];
}

export function setPixel(p: Pixmap, x: number, y: number, c: [number, number, number, number]): void {
  const i = pixelIndex(p, x, y);
  p.data[i] = c[0];
  p.data[i + 1] = c[1];
  p.data[i + 2] = c[2];
  p.data[i + 3] = c[3];
}

/** Copie d'une sous-région (hors limites = transparent). */
export function cropPixmap(p: Pixmap, r: Rect): Pixmap {
  const out = createPixmap(r.w, r.h);
  for (let y = 0; y < r.h; y++) {
    const sy = r.y + y;
    if (sy < 0 || sy >= p.height) continue;
    for (let x = 0; x < r.w; x++) {
      const sx = r.x + x;
      if (sx < 0 || sx >= p.width) continue;
      const si = (sy * p.width + sx) * 4;
      const di = (y * r.w + x) * 4;
      out.data[di] = p.data[si]!;
      out.data[di + 1] = p.data[si + 1]!;
      out.data[di + 2] = p.data[si + 2]!;
      out.data[di + 3] = p.data[si + 3]!;
    }
  }
  return out;
}
