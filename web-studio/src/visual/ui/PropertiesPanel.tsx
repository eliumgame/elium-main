/**
 * Panneau de propriétés : position/taille/rotation, remplissage, contour, texte, image, tableau, graphique,
 * effets, alignement. Les valeurs de géométrie s'affichent dans l'unité du document (px ou mm) ; le modèle
 * reste en px CSS. Les champs continus sont coalescés en un seul pas d'historique (`live` puis `endLive`).
 */
import {
  AlignCenter,
  AlignHorizontalDistributeCenter,
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignHorizontalJustifyStart,
  AlignJustify,
  AlignLeft,
  AlignRight,
  AlignVerticalDistributeCenter,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  AlignVerticalJustifyStart,
  Bold,
  FlipHorizontal,
  FlipVertical,
  Italic,
  Link2,
  List,
  ListOrdered,
  Strikethrough,
  Subscript,
  Superscript,
  Underline,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { BUILTIN_FONTS } from "../../ui/fonts";
import type { AlignMode } from "../../canvas-kit/geometry";
import { sanitizeRichHtml } from "../../canvas-kit/sanitize";
import { artboardPx, fromPx, toPx } from "../model/units";
import type { VisualDoc, VisualPage } from "../model/doc";
import {
  BLEND_MODES,
  type Fill,
  type ImageNode,
  type PathNode,
  type RectNode,
  type Stroke,
  type TextNode,
  type VisualNode,
} from "../model/nodes";
import { alignNodes, distributeNodes, flipNodes, matchSize } from "../model/ops";
import { execText, safeLink } from "../design/TextEditor";
import { ColorField, IconButton, NumberField, RangeField, Row, Section } from "./fields";

export interface PropertiesPanelProps {
  doc: VisualDoc;
  page: VisualPage;
  selected: VisualNode[];
  editingText: boolean;
  cropping: boolean;
  /** Applique un patch à chaque nœud sélectionné. `live` = geste continu (historique coalescé). */
  patch: (p: Partial<VisualNode> | ((n: VisualNode) => Partial<VisualNode>), live?: boolean) => void;
  endLive: () => void;
  applyDoc: (fn: (d: VisualDoc) => VisualDoc) => void;
  onReplaceImage: (id: string) => void;
  onToggleCrop: () => void;
}

const SOLID_BLACK = "#0f172a";

const fillKind = (f: Fill | undefined): "none" | "solid" | "linear" | "radial" => f?.type ?? "none";

function fillOf(kind: string, prev: Fill | undefined, brand: string[]): Fill {
  const c1 =
    prev && prev.type === "solid"
      ? prev.color
      : prev && "stops" in prev
        ? prev.stops[0]!.color
        : (brand[0] ?? "#bfdbfe");
  const c2 = prev && "stops" in prev ? prev.stops[prev.stops.length - 1]!.color : (brand[1] ?? "#2563eb");
  if (kind === "none") return { type: "none" };
  if (kind === "solid") return { type: "solid", color: c1 };
  const stops = [
    { offset: 0, color: c1 },
    { offset: 1, color: c2 },
  ];
  return kind === "linear"
    ? { type: "linear", angle: prev && prev.type === "linear" ? prev.angle : 90, stops }
    : { type: "radial", stops };
}

function FillEditor({
  label,
  fill,
  onChange,
  onEnd,
  swatches,
  allowNone = true,
}: {
  label: string;
  fill: Fill | undefined;
  onChange: (f: Fill, live: boolean) => void;
  onEnd: () => void;
  swatches: string[];
  allowNone?: boolean;
}) {
  const { t } = useI18n();
  const kind = fillKind(fill);
  return (
    <>
      <Row label={label}>
        <select
          value={kind}
          onChange={(e) => onChange(fillOf(e.target.value, fill, swatches), false)}
          aria-label={label}
        >
          {allowNone && <option value="none">{t("visual.props.fill_none")}</option>}
          <option value="solid">{t("visual.props.fill_solid")}</option>
          <option value="linear">{t("visual.props.fill_linear")}</option>
          <option value="radial">{t("visual.props.fill_radial")}</option>
        </select>
      </Row>
      {fill?.type === "solid" && (
        <Row label={t("visual.props.fill_color")}>
          <ColorField
            label={t("visual.props.fill_color")}
            value={fill.color}
            swatches={swatches}
            onLive={(c) => onChange({ type: "solid", color: c }, true)}
            onEnd={onEnd}
          />
        </Row>
      )}
      {fill && (fill.type === "linear" || fill.type === "radial") && (
        <>
          <Row label={t("visual.props.fill_color")}>
            <ColorField
              label={t("visual.props.fill_color")}
              value={fill.stops[0]!.color}
              onLive={(c) =>
                onChange({ ...fill, stops: [{ ...fill.stops[0]!, color: c }, ...fill.stops.slice(1)] }, true)
              }
              onEnd={onEnd}
            />
          </Row>
          <Row label={t("visual.props.fill_color2")}>
            <ColorField
              label={t("visual.props.fill_color2")}
              value={fill.stops[fill.stops.length - 1]!.color}
              onLive={(c) =>
                onChange(
                  { ...fill, stops: [...fill.stops.slice(0, -1), { ...fill.stops[fill.stops.length - 1]!, color: c }] },
                  true,
                )
              }
              onEnd={onEnd}
            />
          </Row>
          {fill.type === "linear" && (
            <RangeField
              label={t("visual.props.fill_angle")}
              value={fill.angle}
              min={0}
              max={360}
              step={5}
              onLive={(a) => onChange({ ...fill, angle: a }, true)}
              onEnd={onEnd}
              format={(v) => `${v}°`}
            />
          )}
        </>
      )}
    </>
  );
}

export default function PropertiesPanel(p: PropertiesPanelProps) {
  const { t } = useI18n();
  const { doc, page, selected: sel, patch, endLive, applyDoc } = p;
  const unit = doc.artboard.unit;
  const brand = doc.brand?.colors ?? [];
  const swatches = [...brand, "#0f172a", "#ffffff", "#2563eb", "#16a34a", "#dc2626", "#f59e0b"].slice(0, 10);
  const ids = sel.map((n) => n.id);

  if (!sel.length) {
    const size = artboardPx(doc.artboard);
    return (
      <div className="vs-props" aria-label={t("visual.panel.props")}>
        <p className="vs-hint">{t("visual.props.none")}</p>
        <Section title={t("visual.props.page")}>
          <Row label={t("visual.props.bg")}>
            <ColorField
              label={t("visual.props.bg")}
              value={page.background ?? doc.artboard.background}
              swatches={swatches}
              onLive={(c) =>
                applyDoc((d) => ({
                  ...d,
                  pages: d.pages.map((pg) => (pg.id === page.id ? { ...pg, background: c } : pg)),
                }))
              }
              onEnd={endLive}
            />
          </Row>
          <p className="vs-hint">
            {t("visual.props.artboard")} : {Math.round(fromPx(size.w, unit) * 10) / 10} ×{" "}
            {Math.round(fromPx(size.h, unit) * 10) / 10} {unit} · {doc.artboard.dpi} dpi
          </p>
          <p className="vs-hint">{t("visual.pages.format_note")}</p>
        </Section>
      </div>
    );
  }

  const first = sel[0]!;
  const same = <K extends keyof VisualNode>(k: K) => sel.every((n) => n[k] === first[k]);
  const single = sel.length === 1;
  const kinds = new Set(sel.map((n) => n.type));
  const onlyType = kinds.size === 1 ? first.type : undefined;
  const shapeLike = sel.every((n) => n.type === "rect" || n.type === "ellipse" || n.type === "path");
  const live = (v: Partial<VisualNode> | ((n: VisualNode) => Partial<VisualNode>)) => patch(v, true);
  const commit = (v: Partial<VisualNode> | ((n: VisualNode) => Partial<VisualNode>)) => patch(v, false);
  const geo = (k: "x" | "y" | "w" | "h", label: string) => (
    <NumberField
      label={label}
      value={fromPx(first[k] as number, unit)}
      unit={unit}
      min={k === "w" || k === "h" ? 0.1 : undefined}
      digits={unit === "mm" ? 2 : 1}
      onCommit={(v) => commit({ [k]: toPx(v, unit) } as Partial<VisualNode>)}
    />
  );
  const align = (mode: AlignMode, icon: React.ReactNode) => (
    <IconButton
      label={t(`visual.props.align_${mode}` as never)}
      onClick={() =>
        applyDoc((d) =>
          alignNodes(d, page.id, ids, mode, single ? { x: 0, y: 0, ...artboardPx(d.artboard) } : undefined),
        )
      }
    >
      {icon}
    </IconButton>
  );

  const textNodes = sel.filter((n): n is TextNode => n.type === "text");
  const t0 = textNodes[0];
  const patchText = (fn: (s: TextNode["style"]) => Partial<TextNode["style"]>, liveMode = false) =>
    patch(
      (n) => (n.type === "text" ? { style: { ...n.style, ...fn(n.style), textStyleId: undefined } } : {}),
      liveMode,
    );
  const fmt = (cmd: string, key: "bold" | "italic" | "underline" | "strike") => () => {
    if (p.editingText) execText(cmd);
    else patchText((s) => ({ [key]: !s[key] }));
  };
  const fontCss = t0?.style.fontFamily ?? "";
  const fontKnown = BUILTIN_FONTS.some((f) => f.css === fontCss);

  return (
    <div className="vs-props" aria-label={t("visual.panel.props")}>
      <div className="vs-props__head">
        {single ? (
          <input
            className="vs-name"
            aria-label={t("visual.props.name")}
            value={first.name}
            onChange={(e) => live({ name: e.target.value })}
            onBlur={endLive}
            onKeyDown={(e) => e.key === "Enter" && (e.currentTarget.blur(), endLive())}
          />
        ) : (
          <strong>{t("visual.props.multi", { n: sel.length })}</strong>
        )}
      </div>

      {/* Texte en premier : c'est ce qu'on règle le plus souvent */}
      {t0 && onlyType === "text" && (
        <Section title={t("visual.panel.props") + " — " + t("visual.type.text")}>
          {single && (doc.textStyles?.length ?? 0) > 0 && (
            <Row label={t("visual.text.style")}>
              <select
                aria-label={t("visual.text.style")}
                value={t0.style.textStyleId ?? ""}
                onChange={(e) => {
                  const ts = doc.textStyles?.find((s) => s.id === e.target.value);
                  if (ts) commit({ style: { ...ts.style, textStyleId: ts.id } } as Partial<VisualNode>);
                }}
              >
                <option value="">{t("visual.text.style_custom")}</option>
                {doc.textStyles!.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              {t0.style.textStyleId && (
                <button
                  type="button"
                  className="eb eb--sm eb--ghost"
                  onClick={() =>
                    applyDoc((d) => ({
                      ...d,
                      textStyles: d.textStyles?.map((s) =>
                        s.id === t0.style.textStyleId ? { ...s, style: { ...t0.style, textStyleId: undefined } } : s,
                      ),
                    }))
                  }
                >
                  {t("visual.text.style_update")}
                </button>
              )}
            </Row>
          )}
          <Row label={t("visual.text.font")}>
            <select
              aria-label={t("visual.text.font")}
              value={fontKnown ? fontCss : "__custom"}
              onChange={(e) => e.target.value !== "__custom" && patchText(() => ({ fontFamily: e.target.value }))}
            >
              {!fontKnown && <option value="__custom">{fontCss.split(",")[0]!.replace(/['"]/g, "")}</option>}
              {BUILTIN_FONTS.map((f) => (
                <option key={f.name} value={f.css}>
                  {f.name}
                </option>
              ))}
            </select>
          </Row>
          <div className="vs-inline">
            <NumberField
              label={t("visual.text.size")}
              value={t0.style.fontSize}
              min={4}
              max={999}
              unit="px"
              onCommit={(v) => patchText(() => ({ fontSize: v }))}
            />
            <ColorField
              label={t("visual.text.color")}
              value={t0.style.color}
              swatches={swatches.slice(0, 6)}
              onLive={(c) => (p.editingText ? execText("foreColor", c) : patchText(() => ({ color: c }), true))}
              onEnd={endLive}
            />
          </div>
          <div className="vs-tools" role="toolbar" aria-label={t("visual.panel.props")}>
            <IconButton
              keepFocus
              label={t("visual.text.bold")}
              shortcut="Ctrl+B"
              active={!!t0.style.bold}
              onClick={fmt("bold", "bold")}
            >
              <Bold size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.italic")}
              shortcut="Ctrl+I"
              active={!!t0.style.italic}
              onClick={fmt("italic", "italic")}
            >
              <Italic size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.underline")}
              shortcut="Ctrl+U"
              active={!!t0.style.underline}
              onClick={fmt("underline", "underline")}
            >
              <Underline size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.strike")}
              active={!!t0.style.strike}
              onClick={fmt("strikeThrough", "strike")}
            >
              <Strikethrough size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.sup")}
              disabled={!p.editingText}
              onClick={() => execText("superscript")}
            >
              <Superscript size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.sub")}
              disabled={!p.editingText}
              onClick={() => execText("subscript")}
            >
              <Subscript size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.ul")}
              disabled={!p.editingText}
              onClick={() => execText("insertUnorderedList")}
            >
              <List size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.ol")}
              disabled={!p.editingText}
              onClick={() => execText("insertOrderedList")}
            >
              <ListOrdered size={15} />
            </IconButton>
            <IconButton
              keepFocus
              label={t("visual.text.link")}
              disabled={!p.editingText}
              onClick={() => {
                const url = safeLink(window.prompt(t("visual.text.link_prompt")) ?? "");
                if (url) execText("createLink", url);
              }}
            >
              <Link2 size={15} />
            </IconButton>
          </div>
          <div className="vs-tools">
            {(["left", "center", "right", "justify"] as const).map((a) => (
              <IconButton
                key={a}
                label={t(`visual.text.align_${a}` as never)}
                active={t0.style.align === a}
                onClick={() => patchText(() => ({ align: a }))}
              >
                {a === "left" ? (
                  <AlignLeft size={15} />
                ) : a === "center" ? (
                  <AlignCenter size={15} />
                ) : a === "right" ? (
                  <AlignRight size={15} />
                ) : (
                  <AlignJustify size={15} />
                )}
              </IconButton>
            ))}
            <select
              aria-label={t("visual.text.valign_top")}
              value={t0.style.valign}
              onChange={(e) => patchText(() => ({ valign: e.target.value as TextNode["style"]["valign"] }))}
            >
              <option value="top">{t("visual.text.valign_top")}</option>
              <option value="middle">{t("visual.text.valign_middle")}</option>
              <option value="bottom">{t("visual.text.valign_bottom")}</option>
            </select>
          </div>
          <RangeField
            label={t("visual.text.line_height")}
            value={t0.style.lineHeight}
            min={0.8}
            max={3}
            step={0.05}
            onLive={(v) => patchText(() => ({ lineHeight: v }), true)}
            onEnd={endLive}
          />
          <RangeField
            label={t("visual.text.letter_spacing")}
            value={t0.style.letterSpacing}
            min={-5}
            max={30}
            step={0.5}
            onLive={(v) => patchText(() => ({ letterSpacing: v }), true)}
            onEnd={endLive}
            format={(v) => `${v} px`}
          />
          <Row label={t("visual.text.shadow")}>
            <input
              type="checkbox"
              aria-label={t("visual.text.shadow")}
              checked={!!t0.style.shadow}
              onChange={(e) =>
                patchText(() => ({
                  shadow: e.target.checked ? { x: 2, y: 2, blur: 4, color: "#000000", opacity: 0.35 } : undefined,
                }))
              }
            />
          </Row>
          <Row label={t("visual.text.stroke")}>
            <input
              type="checkbox"
              aria-label={t("visual.text.stroke")}
              checked={!!t0.style.stroke}
              onChange={(e) =>
                patchText(() => ({ stroke: e.target.checked ? { width: 1, color: "#000000" } : undefined }))
              }
            />
          </Row>
        </Section>
      )}

      <Section title={t("visual.props.position")}>
        <div className="vs-grid2">
          {geo("x", t("visual.props.x"))}
          {geo("y", t("visual.props.y"))}
          {geo("w", t("visual.props.w"))}
          {geo("h", t("visual.props.h"))}
        </div>
        <div className="vs-grid2">
          <NumberField
            label={t("visual.props.rotation")}
            value={same("rotation") ? first.rotation : 0}
            unit="°"
            min={-360}
            max={360}
            onCommit={(v) => commit({ rotation: v })}
          />
          <div className="vs-tools">
            <IconButton
              label={t("visual.props.flip_h")}
              onClick={() => applyDoc((d) => flipNodes(d, page.id, ids, "x"))}
            >
              <FlipHorizontal size={15} />
            </IconButton>
            <IconButton
              label={t("visual.props.flip_v")}
              onClick={() => applyDoc((d) => flipNodes(d, page.id, ids, "y"))}
            >
              <FlipVertical size={15} />
            </IconButton>
          </div>
        </div>
        <RangeField
          label={t("visual.props.opacity")}
          value={same("opacity") ? first.opacity : 1}
          min={0}
          max={1}
          step={0.01}
          onLive={(v) => live({ opacity: v })}
          onEnd={endLive}
          format={(v) => `${Math.round(v * 100)} %`}
        />
        <Row label={t("visual.props.blend")}>
          <select
            aria-label={t("visual.props.blend")}
            value={same("blendMode") ? first.blendMode : "normal"}
            onChange={(e) => commit({ blendMode: e.target.value as VisualNode["blendMode"] })}
          >
            {BLEND_MODES.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </Row>
      </Section>

      <Section title={t("visual.props.align")} open={sel.length > 1}>
        <div className="vs-tools">
          {align("left", <AlignHorizontalJustifyStart size={15} />)}
          {align("centerX", <AlignHorizontalJustifyCenter size={15} />)}
          {align("right", <AlignHorizontalJustifyEnd size={15} />)}
          {align("top", <AlignVerticalJustifyStart size={15} />)}
          {align("centerY", <AlignVerticalJustifyCenter size={15} />)}
          {align("bottom", <AlignVerticalJustifyEnd size={15} />)}
        </div>
        {sel.length > 1 && (
          <div className="vs-tools">
            <IconButton
              label={t("visual.props.distribute_x")}
              disabled={sel.length < 3}
              onClick={() => applyDoc((d) => distributeNodes(d, page.id, ids, "x"))}
            >
              <AlignHorizontalDistributeCenter size={15} />
            </IconButton>
            <IconButton
              label={t("visual.props.distribute_y")}
              disabled={sel.length < 3}
              onClick={() => applyDoc((d) => distributeNodes(d, page.id, ids, "y"))}
            >
              <AlignVerticalDistributeCenter size={15} />
            </IconButton>
            <button
              type="button"
              className="eb eb--sm eb--ghost"
              onClick={() => applyDoc((d) => matchSize(d, page.id, ids, "w"))}
            >
              {t("visual.props.same_w")}
            </button>
            <button
              type="button"
              className="eb eb--sm eb--ghost"
              onClick={() => applyDoc((d) => matchSize(d, page.id, ids, "h"))}
            >
              {t("visual.props.same_h")}
            </button>
          </div>
        )}
      </Section>

      {shapeLike && (
        <Section title={t("visual.props.fill")}>
          <FillEditor
            label={t("visual.props.fill")}
            fill={(first as RectNode).fill}
            swatches={swatches}
            onChange={(f, lv) => patch({ fill: f } as Partial<VisualNode>, lv)}
            onEnd={endLive}
          />
        </Section>
      )}
      {onlyType === "text" && (
        <Section title={t("visual.props.fill")} open={false}>
          <FillEditor
            label={t("visual.props.fill")}
            fill={t0!.fill}
            swatches={swatches}
            onChange={(f, lv) => patch({ fill: f.type === "none" ? undefined : f } as Partial<VisualNode>, lv)}
            onEnd={endLive}
          />
        </Section>
      )}

      {shapeLike && (
        <Section title={t("visual.props.stroke")} open={!!(first as RectNode).stroke}>
          {(() => {
            const st = (first as RectNode).stroke;
            const setStroke = (s: Partial<Stroke> | undefined, lv = false) =>
              patch(
                (n) =>
                  ({
                    stroke:
                      s === undefined
                        ? undefined
                        : { color: "#0f172a", width: 2, ...("stroke" in n ? (n as RectNode).stroke : undefined), ...s },
                  }) as Partial<VisualNode>,
                lv,
              );
            return (
              <>
                <Row label={t("visual.props.stroke_width")}>
                  <NumberField
                    label={t("visual.props.stroke_width")}
                    value={st?.width ?? 0}
                    min={0}
                    max={100}
                    unit="px"
                    onCommit={(v) => (v <= 0 ? setStroke(undefined) : setStroke({ width: v }))}
                  />
                </Row>
                {st && (
                  <>
                    <Row label={t("visual.props.stroke_color")}>
                      <ColorField
                        label={t("visual.props.stroke_color")}
                        value={st.color}
                        swatches={swatches.slice(0, 6)}
                        onLive={(c) => setStroke({ color: c }, true)}
                        onEnd={endLive}
                      />
                    </Row>
                    <Row label={t("visual.props.stroke_dash")}>
                      <select
                        aria-label={t("visual.props.stroke_dash")}
                        value={st.dash ?? "solid"}
                        onChange={(e) => setStroke({ dash: e.target.value as Stroke["dash"] })}
                      >
                        <option value="solid">{t("visual.props.dash_solid")}</option>
                        <option value="dashed">{t("visual.props.dash_dashed")}</option>
                        <option value="dotted">{t("visual.props.dash_dotted")}</option>
                      </select>
                    </Row>
                    {first.type === "path" &&
                      ((first as PathNode).shape === "line" || (first as PathNode).shape === "arrow") && (
                        <>
                          {(["startArrow", "endArrow"] as const).map((k) => (
                            <Row
                              key={k}
                              label={t(k === "startArrow" ? "visual.props.arrow_start" : "visual.props.arrow_end")}
                            >
                              <select
                                aria-label={t(
                                  k === "startArrow" ? "visual.props.arrow_start" : "visual.props.arrow_end",
                                )}
                                value={st[k] ?? "none"}
                                onChange={(e) => setStroke({ [k]: e.target.value } as Partial<Stroke>)}
                              >
                                <option value="none">{t("visual.props.arrow_none")}</option>
                                <option value="arrow">{t("visual.props.arrow_arrow")}</option>
                                <option value="dot">{t("visual.props.arrow_dot")}</option>
                              </select>
                            </Row>
                          ))}
                        </>
                      )}
                  </>
                )}
                {first.type === "rect" && (
                  <NumberField
                    label={t("visual.props.radius")}
                    value={(first as RectNode).radius}
                    min={0}
                    max={500}
                    unit="px"
                    onCommit={(v) => commit({ radius: v } as Partial<VisualNode>)}
                  />
                )}
                {first.type === "path" && (first as PathNode).shape === "roundRect" && (
                  <NumberField
                    label={t("visual.props.radius")}
                    value={(first as PathNode).radius ?? 12}
                    min={0}
                    max={50}
                    unit="%"
                    onCommit={(v) => commit({ radius: v } as Partial<VisualNode>)}
                  />
                )}
              </>
            );
          })()}
        </Section>
      )}

      {single && first.type === "image" && <ImageSection node={first} {...p} commit={commit} live={live} />}
      {single && first.type === "table" && (
        <Section title={t("visual.type.table")}>
          <div className="vs-grid2">
            <NumberField
              label={t("visual.table.rows")}
              value={first.table.rows}
              min={1}
              max={40}
              digits={0}
              onCommit={(v) => resizeTable(first.id, "rows", v, patch)}
            />
            <NumberField
              label={t("visual.table.cols")}
              value={first.table.cols}
              min={1}
              max={20}
              digits={0}
              onCommit={(v) => resizeTable(first.id, "cols", v, patch)}
            />
          </div>
          <NumberField
            label={t("visual.text.size")}
            value={first.fontSize}
            min={6}
            max={120}
            unit="px"
            onCommit={(v) => commit({ fontSize: v } as Partial<VisualNode>)}
          />
          <div className="vs-cells" role="group" aria-label={t("visual.type.table")}>
            {first.table.cells.slice(0, 12).map((row, r) => (
              <div key={r} className="vs-cells__row">
                {row.slice(0, 8).map((cell, c) => (
                  <input
                    key={c}
                    aria-label={`${r + 1}, ${c + 1}`}
                    value={cell}
                    onChange={(e) =>
                      live({
                        table: {
                          ...first.table,
                          cells: first.table.cells.map((rw, ri) =>
                            ri === r ? rw.map((cv, ci) => (ci === c ? e.target.value : cv)) : rw,
                          ),
                        },
                      } as Partial<VisualNode>)
                    }
                    onBlur={endLive}
                  />
                ))}
              </div>
            ))}
          </div>
        </Section>
      )}
      {single && first.type === "chart" && (
        <Section title={t("visual.type.chart")}>
          <Row label={t("visual.chart.kind")}>
            <select
              aria-label={t("visual.chart.kind")}
              value={first.chart.kind}
              onChange={(e) =>
                commit({
                  chart: { ...first.chart, kind: e.target.value as "bar" | "line" | "pie" },
                } as Partial<VisualNode>)
              }
            >
              <option value="bar">{t("visual.chart.bar")}</option>
              <option value="line">{t("visual.chart.line")}</option>
              <option value="pie">{t("visual.chart.pie")}</option>
            </select>
          </Row>
          <textarea
            className="vs-chart-data"
            aria-label={t("visual.type.chart")}
            rows={5}
            value={first.chart.labels.map((l, i) => `${l};${first.chart.values[i] ?? 0}`).join("\n")}
            onChange={(e) => {
              const rows = e.target.value.split("\n").map((ln) => ln.split(";"));
              live({
                chart: {
                  ...first.chart,
                  labels: rows.map((r) => r[0] ?? ""),
                  values: rows.map((r) => Number((r[1] ?? "0").replace(",", ".")) || 0),
                },
              } as Partial<VisualNode>);
            }}
            onBlur={endLive}
          />
        </Section>
      )}

      <Section title={t("visual.props.effects")} open={false}>
        <Row label={t("visual.props.shadow")}>
          <input
            type="checkbox"
            aria-label={t("visual.props.shadow")}
            checked={!!first.effects?.shadow}
            onChange={(e) =>
              commit((n) => ({
                effects: {
                  ...n.effects,
                  shadow: e.target.checked ? { x: 4, y: 6, blur: 12, color: "#000000", opacity: 0.3 } : undefined,
                },
              }))
            }
          />
        </Row>
        {first.effects?.shadow && (
          <>
            <div className="vs-grid2">
              <NumberField
                label={t("visual.props.shadow_x")}
                value={first.effects.shadow.x}
                onCommit={(v) =>
                  commit((n) => ({ effects: { ...n.effects, shadow: { ...n.effects!.shadow!, x: v } } }))
                }
              />
              <NumberField
                label={t("visual.props.shadow_y")}
                value={first.effects.shadow.y}
                onCommit={(v) =>
                  commit((n) => ({ effects: { ...n.effects, shadow: { ...n.effects!.shadow!, y: v } } }))
                }
              />
            </div>
            <NumberField
              label={t("visual.props.shadow_blur")}
              value={first.effects.shadow.blur}
              min={0}
              max={200}
              onCommit={(v) =>
                commit((n) => ({ effects: { ...n.effects, shadow: { ...n.effects!.shadow!, blur: v } } }))
              }
            />
          </>
        )}
        <NumberField
          label={t("visual.props.blur")}
          value={first.effects?.blur ?? 0}
          min={0}
          max={100}
          unit="px"
          onCommit={(v) => commit((n) => ({ effects: { ...n.effects, blur: v || undefined } }))}
        />
        <Row label={t("visual.props.outline")}>
          <input
            type="checkbox"
            aria-label={t("visual.props.outline")}
            checked={!!first.effects?.outline}
            onChange={(e) =>
              commit((n) => ({
                effects: { ...n.effects, outline: e.target.checked ? { width: 2, color: SOLID_BLACK } : undefined },
              }))
            }
          />
        </Row>
      </Section>
    </div>
  );
}

/** Redimensionne les lignes/colonnes d'un tableau en conservant le contenu existant. */
function resizeTable(id: string, dim: "rows" | "cols", n: number, patch: PropertiesPanelProps["patch"]) {
  patch((node) => {
    if (node.id !== id || node.type !== "table") return {};
    const tb = node.table;
    const rows = dim === "rows" ? n : tb.rows;
    const cols = dim === "cols" ? n : tb.cols;
    const cells = Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => tb.cells[r]?.[c] ?? ""),
    );
    return { table: { ...tb, rows, cols, cells }, h: Math.max(node.h, rows * 36) } as Partial<VisualNode>;
  });
}

function ImageSection({
  node,
  doc,
  commit,
  live,
  endLive,
  onReplaceImage,
  onToggleCrop,
  cropping,
}: PropertiesPanelProps & {
  node: ImageNode;
  commit: (v: Partial<VisualNode>) => void;
  live: (v: Partial<VisualNode>) => void;
}) {
  const { t } = useI18n();
  const asset = doc.assets.find((a) => a.id === node.assetId);
  const crop = node.crop;
  return (
    <Section title={t("visual.type.image")}>
      <div className="vs-tools">
        <button type="button" className="eb eb--sm eb--outline" onClick={() => onReplaceImage(node.id)}>
          {node.assetId ? t("visual.image.replace") : t("visual.image.add")}
        </button>
        {node.assetId && (
          <button
            type="button"
            className={`eb eb--sm ${cropping ? "eb--primary" : "eb--outline"}`}
            aria-pressed={cropping}
            onClick={onToggleCrop}
          >
            {cropping ? t("visual.image.crop_done") : t("visual.image.crop")}
          </button>
        )}
      </div>
      {cropping && crop && asset && (
        <RangeField
          label="Zoom"
          value={1 / crop.w}
          min={1}
          max={5}
          step={0.05}
          onLive={(z) => {
            const w = 1 / z;
            const h = crop.h * (w / crop.w);
            const cx = crop.x + crop.w / 2;
            const cy = crop.y + crop.h / 2;
            live({
              crop: { w, h, x: Math.min(1 - w, Math.max(0, cx - w / 2)), y: Math.min(1 - h, Math.max(0, cy - h / 2)) },
            } as Partial<VisualNode>);
          }}
          onEnd={endLive}
          format={(v) => `${Math.round(v * 100)} %`}
        />
      )}
      <Row label={t("visual.image.fit")}>
        <select
          aria-label={t("visual.image.fit")}
          value={node.fit}
          onChange={(e) => commit({ fit: e.target.value as ImageNode["fit"], crop: undefined } as Partial<VisualNode>)}
        >
          <option value="cover">{t("visual.image.fit_cover")}</option>
          <option value="contain">{t("visual.image.fit_contain")}</option>
          <option value="fill">{t("visual.image.fit_fill")}</option>
        </select>
      </Row>
      <Row label={t("visual.image.mask")}>
        <select
          aria-label={t("visual.image.mask")}
          value={node.mask?.shape ?? "rect"}
          onChange={(e) =>
            commit({
              mask:
                e.target.value === "rect"
                  ? undefined
                  : { shape: e.target.value as "roundRect" | "ellipse", radius: 12 },
            } as Partial<VisualNode>)
          }
        >
          <option value="rect">{t("visual.image.mask_rect")}</option>
          <option value="roundRect">{t("visual.image.mask_round")}</option>
          <option value="ellipse">{t("visual.image.mask_ellipse")}</option>
        </select>
      </Row>
      <Row label={t("visual.image.decorative")}>
        <input
          type="checkbox"
          aria-label={t("visual.image.decorative")}
          checked={!!node.decorative}
          onChange={(e) => commit({ decorative: e.target.checked } as Partial<VisualNode>)}
        />
      </Row>
      {!node.decorative && (
        <div className="vs-row vs-row--wide">
          <label htmlFor="vs-alt">{t("visual.image.alt")}</label>
          <textarea
            id="vs-alt"
            rows={2}
            value={node.alt ?? ""}
            onChange={(e) =>
              live({ alt: sanitizeRichHtml(e.target.value).replace(/<[^>]+>/g, "") } as Partial<VisualNode>)
            }
            onBlur={endLive}
          />
          <small>{t("visual.image.alt_hint")}</small>
        </div>
      )}
    </Section>
  );
}
