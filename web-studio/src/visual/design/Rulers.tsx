/**
 * Règles horizontale et verticale. L'origine (0) est le coin haut-gauche de la page ; unité px ou mm.
 * Dessinées en SVG dans le repère écran : elles ne dépendent que du zoom et du décalage de la vue.
 */
import { memo } from "react";
import { mmToPx, type Unit } from "../model/units";
import { rulerStep, type View } from "./viewport";

export const RULER_SIZE = 20;

function ticks(len: number, offset: number, zoom: number, unit: Unit) {
  const unitPx = unit === "mm" ? mmToPx(1) : 1;
  const step = rulerStep(zoom, unitPx);
  const minor = step / 5;
  const first = Math.floor((0 - offset) / (zoom * unitPx) / minor) * minor;
  const last = (len - offset) / (zoom * unitPx);
  const out: Array<{ pos: number; major: boolean; label: string }> = [];
  for (let v = first; v <= last + minor; v += minor) {
    const rounded = Math.round(v / minor) * minor;
    const major = Math.abs(rounded / step - Math.round(rounded / step)) < 1e-6;
    out.push({
      pos: offset + rounded * unitPx * zoom,
      major,
      label: major ? String(Math.round(rounded * 100) / 100) : "",
    });
    if (out.length > 600) break;
  }
  return out;
}

function RulersImpl({ view, width, height, unit }: { view: View; width: number; height: number; unit: Unit }) {
  const hx = ticks(width, view.x, view.zoom, unit);
  const vy = ticks(height, view.y, view.zoom, unit);
  return (
    <div className="vs-rulers" aria-hidden="true">
      <svg className="vs-ruler vs-ruler--h" width={width} height={RULER_SIZE}>
        {hx.map((t, i) => (
          <g key={i}>
            <line x1={t.pos} x2={t.pos} y1={t.major ? 6 : 14} y2={RULER_SIZE} />
            {t.label && (
              <text x={t.pos + 3} y={11}>
                {t.label}
              </text>
            )}
          </g>
        ))}
      </svg>
      <svg className="vs-ruler vs-ruler--v" width={RULER_SIZE} height={height}>
        {vy.map((t, i) => (
          <g key={i}>
            <line y1={t.pos} y2={t.pos} x1={t.major ? 6 : 14} x2={RULER_SIZE} />
            {t.label && (
              <text transform={`translate(11 ${t.pos + 3}) rotate(-90)`} textAnchor="end">
                {t.label}
              </text>
            )}
          </g>
        ))}
      </svg>
      <div className="vs-ruler__corner">{unit}</div>
    </div>
  );
}

export const Rulers = memo(RulersImpl);
