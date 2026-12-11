/**
 * Nouvelle retouche : formats prédéfinis (écran, photo, A4 300 dpi, scan, carré) ou taille personnalisée bornée par les
 * plafonds du moteur (message en direct), résolution, fond (blanc, transparent, couleur) et ouverture d'une image
 * existante (sélecteur de fichier ou glisser-déposer dans la fenêtre).
 *
 * Exporte aussi `useModal`, le petit utilitaire d'accessibilité partagé par les dialogues de ce dossier
 * (focus initial, piège de focus, Échap, retour du focus).
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useI18n, type MessageKey } from "../../../i18n";
import { RASTER_LIMITS, assertRasterSize, layerBytes, megapixelsOf } from "../model/doc";
import "./raster-io.css";

/** « #rrggbb » → [r, g, b] (blanc si invalide). */
export const hexToRgb = (hex: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [255, 255, 255];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Accessibilité d'un dialogue modal : focus sur le premier champ (ou `[data-autofocus]`) à l'ouverture, Tab piégé dans
 * la fenêtre, Échap ferme (sauf `busy`), le focus revient à l'élément qui avait ouvert le dialogue.
 */
export function useModal(onClose: () => void, busy = false) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const root = ref.current;
    const target = root?.querySelector<HTMLElement>("[data-autofocus]") ?? root?.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus();
    return () => {
      if (previous && typeof previous.focus === "function") previous.focus();
    };
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (!busy) onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const root = ref.current;
    if (!root) return;
    const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.tabIndex >= 0);
    if (!items.length) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !root.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !root.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  };
  return { ref, onKeyDown };
}

interface Preset {
  id: string;
  label: MessageKey;
  width: number;
  height: number;
  dpi: number;
}
const PRESETS: Preset[] = [
  { id: "screen", label: "raster.io.new.preset_screen", width: 1920, height: 1080, dpi: 72 },
  { id: "photo", label: "raster.io.new.preset_photo", width: 3000, height: 2000, dpi: 72 },
  { id: "a4", label: "raster.io.new.preset_a4", width: 2480, height: 3508, dpi: 300 },
  { id: "scan", label: "raster.io.new.preset_scan", width: 2480, height: 3508, dpi: 300 },
  { id: "square", label: "raster.io.new.preset_square", width: 1080, height: 1080, dpi: 72 },
];
const DPIS = [72, 96, 150, 300, 600];
const ACCEPT =
  ".png,.jpg,.jpeg,.webp,.tif,.tiff,.avif,.heic,.heif,image/png,image/jpeg,image/webp,image/tiff,image/avif,image/heic,image/heif";

type Bg = "white" | "transparent" | "color";

export default function NewRetouchDialog({
  onCreate,
  onOpenFile,
  onCancel,
}: {
  onCreate: (o: { width: number; height: number; dpi: number; background: [number, number, number, number] }) => void;
  onOpenFile: (file: File) => void;
  onCancel: () => void;
}) {
  const { t, fmt } = useI18n();
  const [presetId, setPresetId] = useState("screen");
  const [w, setW] = useState(1920);
  const [h, setH] = useState(1080);
  const [dpi, setDpi] = useState(72);
  const [bgKind, setBgKind] = useState<Bg>("white");
  const [color, setColor] = useState("#ffffff");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const { ref, onKeyDown } = useModal(onCancel);

  const choose = (id: string) => {
    setPresetId(id);
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setW(p.width);
    setH(p.height);
    setDpi(p.dpi);
    if (id === "scan") setBgKind("white");
  };

  let error: string | undefined;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) error = t("raster.io.new.invalid");
  else {
    try {
      assertRasterSize(w, h);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  const submit = () => {
    if (error) return;
    const background: [number, number, number, number] =
      bgKind === "transparent" ? [0, 0, 0, 0] : bgKind === "white" ? [255, 255, 255, 255] : [...hexToRgb(color), 255];
    onCreate({ width: w, height: h, dpi, background });
  };

  const info = !error
    ? t("raster.io.new.info", {
        mpx: fmt.number(megapixelsOf(w, h), { maximumFractionDigits: 1 }),
        mem: fmt.bytes(layerBytes(w, h)),
      })
    : undefined;

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer?.files?.[0];
    if (f) onOpenFile(f);
  };

  return (
    <div className="ri-back" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        ref={ref}
        className={`ri-modal${dragging ? " ri-modal--drop" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ri-new-title"
        onKeyDown={(e) => {
          onKeyDown(e);
          if (
            e.key === "Enter" &&
            (e.target as HTMLElement).tagName === "INPUT" &&
            (e.target as HTMLInputElement).type !== "file"
          ) {
            e.preventDefault();
            submit();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
      >
        <h2 id="ri-new-title">{t("raster.io.new.title")}</h2>
        {dragging && (
          <p className="ri-info" role="status">
            {t("raster.io.new.drop")}
          </p>
        )}
        <div className="ri-form">
          <label>
            {t("raster.io.new.preset")}
            <select value={presetId} onChange={(e) => choose(e.target.value)}>
              {PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {t("raster.io.new.preset_option", { name: t(p.label), w: p.width, h: p.height })}
                </option>
              ))}
              <option value="custom">{t("raster.io.new.preset_custom")}</option>
            </select>
          </label>
          {presetId === "scan" && <p className="ri-hint">{t("raster.io.new.scan_hint")}</p>}
          <div className="ri-grid2">
            <label>
              {t("raster.io.new.width")}
              <input
                type="number"
                min={1}
                max={RASTER_LIMITS.maxSide}
                value={w}
                aria-invalid={!!error}
                onChange={(e) => {
                  setW(Number(e.target.value));
                  setPresetId("custom");
                }}
              />
            </label>
            <label>
              {t("raster.io.new.height")}
              <input
                type="number"
                min={1}
                max={RASTER_LIMITS.maxSide}
                value={h}
                aria-invalid={!!error}
                onChange={(e) => {
                  setH(Number(e.target.value));
                  setPresetId("custom");
                }}
              />
            </label>
          </div>
          {info && <p className="ri-hint">{info}</p>}
          {error && (
            <p className="ri-error" role="alert">
              {error}
            </p>
          )}
          <div className="ri-grid2">
            <label>
              {t("raster.io.new.dpi")}
              <select value={DPIS.includes(dpi) ? dpi : 72} onChange={(e) => setDpi(Number(e.target.value))}>
                {DPIS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("raster.io.new.background")}
              <select value={bgKind} onChange={(e) => setBgKind(e.target.value as Bg)}>
                <option value="white">{t("raster.io.new.bg_white")}</option>
                <option value="transparent">{t("raster.io.new.bg_transparent")}</option>
                <option value="color">{t("raster.io.new.bg_color")}</option>
              </select>
            </label>
          </div>
          {bgKind === "color" && (
            <label>
              {t("raster.io.new.bg_color_label")}
              <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
            </label>
          )}
          <div className="ri-sep" aria-hidden="true">
            {t("raster.io.new.or")}
          </div>
          <div className="ri-field">
            <input
              ref={fileInput}
              className="ri-sr"
              type="file"
              accept={ACCEPT}
              tabIndex={-1}
              aria-label={t("raster.io.new.open")}
              data-testid="ri-new-file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) onOpenFile(f);
              }}
            />
            <button type="button" className="eb eb--sm eb--outline" onClick={() => fileInput.current?.click()}>
              {t("raster.io.new.open")}
            </button>
            <p className="ri-hint">{t("raster.io.new.open_hint")}</p>
          </div>
        </div>
        <div className="ri-foot">
          <button type="button" className="eb eb--sm eb--ghost" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="eb eb--sm eb--primary" onClick={submit} disabled={!!error}>
            {t("raster.io.new.create")}
          </button>
        </div>
      </div>
    </div>
  );
}
