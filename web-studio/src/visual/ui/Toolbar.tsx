/**
 * Barre supérieure (nom, onglets de mode, annuler/rétablir, zoom, aides d'affichage, gabarit, export) et rail
 * d'outils vertical. Chaque bouton d'icône porte un `aria-label` ; l'outil actif est exposé par `aria-pressed`.
 */
import {
  BarChart3,
  Circle,
  Download,
  Grid3x3,
  HelpCircle,
  Home,
  Hand,
  ImageIcon,
  Magnet,
  Minus,
  MousePointer2,
  Pencil,
  Redo2,
  Ruler,
  Save,
  Shapes,
  Square,
  Table2,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
  Maximize,
} from "lucide-react";
import { useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { SHAPE_KINDS, type ShapeKind } from "../../canvas-kit/shapes";
import type { Tool } from "../design/Canvas";
import type { SaveState } from "../useVisualStore";
import { IconButton } from "./fields";

const TOOLS: Array<{ id: Tool; icon: React.ReactNode; key?: string }> = [
  { id: "select", icon: <MousePointer2 size={18} />, key: "V" },
  { id: "hand", icon: <Hand size={18} />, key: "H" },
  { id: "text", icon: <Type size={18} />, key: "T" },
  { id: "rect", icon: <Square size={18} />, key: "R" },
  { id: "ellipse", icon: <Circle size={18} />, key: "O" },
  { id: "line", icon: <Minus size={18} />, key: "L" },
  { id: "shape", icon: <Shapes size={18} /> },
  { id: "image", icon: <ImageIcon size={18} /> },
  { id: "table", icon: <Table2 size={18} /> },
  { id: "chart", icon: <BarChart3 size={18} /> },
];

const SHAPE_LABEL: Record<ShapeKind, string> = {
  rect: "rect",
  roundRect: "round",
  ellipse: "ellipse",
  triangle: "triangle",
  line: "line",
  arrow: "arrow",
  diamond: "diamond",
  star: "star",
  pentagon: "pentagon",
  hexagon: "hexagon",
  chevron: "chevron",
  cloud: "cloud",
  heart: "heart",
};

export function ToolRail({
  tool,
  onTool,
  shapeKind,
  onShape,
}: {
  tool: Tool;
  onTool: (t: Tool) => void;
  shapeKind: ShapeKind;
  onShape: (k: ShapeKind) => void;
}) {
  const { t } = useI18n();
  const [menu, setMenu] = useState(false);
  const shapeBtn = useRef<HTMLDivElement>(null);
  return (
    <div className="vs-rail" role="toolbar" aria-orientation="vertical" aria-label={t("visual.tools")}>
      {TOOLS.map((x) => (
        <div key={x.id} className="vs-rail__item" ref={x.id === "shape" ? shapeBtn : undefined}>
          <IconButton
            label={t(`visual.tool.${x.id}` as never)}
            shortcut={x.key}
            active={tool === x.id}
            onClick={() => {
              if (x.id === "shape") setMenu((m) => !m);
              else setMenu(false);
              onTool(x.id);
            }}
          >
            {x.icon}
          </IconButton>
          {x.id === "shape" && menu && (
            <div
              className="vs-popover"
              role="menu"
              aria-label={t("visual.tool.shape")}
              onKeyDown={(e) => e.key === "Escape" && setMenu(false)}
            >
              {SHAPE_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="menuitemradio"
                  aria-checked={shapeKind === k}
                  className={`vs-popover__item${shapeKind === k ? " is-on" : ""}`}
                  onClick={() => {
                    onShape(k);
                    onTool("shape");
                    setMenu(false);
                  }}
                >
                  {t(`visual.shape.${SHAPE_LABEL[k]}` as never)}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export interface TopBarProps {
  title: string;
  onRename?: () => void;
  onHome?: () => void;
  saveState: SaveState;
  onSave: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomFit: () => void;
  onZoom100: () => void;
  grid: boolean;
  onGrid: () => void;
  rulers: boolean;
  onRulers: () => void;
  snap: boolean;
  onSnap: () => void;
  onShortcuts: () => void;
  onExport: () => void;
  /** Contenu supplémentaire à droite (Drive, etc.). */
  extra?: React.ReactNode;
  /** Onglets de mode (Studio / Retouche) fournis par le shell. */
  tabs?: React.ReactNode;
  /** Masque grille, règles et aimantation (modes sans objets à aligner : Retouche). */
  hideAids?: boolean;
}

export function TopBar(p: TopBarProps) {
  const { t } = useI18n();
  const stateLabel = t(`visual.save_state.${p.saveState}` as never);
  return (
    <header className="vs-top">
      {p.onHome && (
        <button type="button" className="eb eb--sm eb--ghost" onClick={p.onHome}>
          <Home size={14} /> {t("visual.home")}
        </button>
      )}
      <div className="vs-top__title">
        <strong>{p.title}</strong>
        {p.onRename && (
          <IconButton label={t("visual.rename")} onClick={p.onRename}>
            <Pencil size={14} />
          </IconButton>
        )}
      </div>
      {p.tabs}
      <div className="vs-top__group" role="group" aria-label={t("visual.undo") + " / " + t("visual.redo")}>
        <IconButton label={t("visual.undo")} shortcut="Ctrl+Z" disabled={!p.canUndo} onClick={p.onUndo}>
          <Undo2 size={16} />
        </IconButton>
        <IconButton label={t("visual.redo")} shortcut="Ctrl+Maj+Z" disabled={!p.canRedo} onClick={p.onRedo}>
          <Redo2 size={16} />
        </IconButton>
      </div>
      <div className="vs-top__group" role="group" aria-label={t("visual.zoom_level")}>
        <IconButton label={t("visual.zoom_out")} onClick={p.onZoomOut}>
          <ZoomOut size={16} />
        </IconButton>
        <button
          type="button"
          className="vs-zoom"
          onClick={p.onZoom100}
          aria-label={t("visual.zoom_100")}
          title={t("visual.zoom_100")}
        >
          {Math.round(p.zoom * 100)} %
        </button>
        <IconButton label={t("visual.zoom_in")} onClick={p.onZoomIn}>
          <ZoomIn size={16} />
        </IconButton>
        <IconButton label={t("visual.zoom_fit")} shortcut="Ctrl+0" onClick={p.onZoomFit}>
          <Maximize size={16} />
        </IconButton>
      </div>
      <div className="vs-top__group" role="group" aria-label={t("visual.panels")}>
        {!p.hideAids && (
          <>
            <IconButton label={t("visual.grid")} shortcut="G" active={p.grid} onClick={p.onGrid}>
              <Grid3x3 size={16} />
            </IconButton>
            <IconButton label={t("visual.rulers")} active={p.rulers} onClick={p.onRulers}>
              <Ruler size={16} />
            </IconButton>
            <IconButton label={t("visual.snap")} active={p.snap} onClick={p.onSnap}>
              <Magnet size={16} />
            </IconButton>
          </>
        )}
        <IconButton label={t("visual.shortcuts")} shortcut="?" onClick={p.onShortcuts}>
          <HelpCircle size={16} />
        </IconButton>
      </div>
      <span className="vs-top__grow" />
      <span className={`vs-save vs-save--${p.saveState}`} role="status" aria-live="polite">
        {stateLabel}
      </span>
      <button type="button" className="eb eb--sm eb--outline" onClick={p.onSave}>
        <Save size={14} /> {t("visual.save")}
      </button>
      {p.extra}
      <button type="button" className="eb eb--sm eb--primary" onClick={p.onExport}>
        <Download size={14} /> {t("visual.export")}
      </button>
    </header>
  );
}
