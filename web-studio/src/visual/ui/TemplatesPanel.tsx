/**
 * Galerie de gabarits : intégrés (JSON locaux) et personnels (« Enregistrer comme gabarit »). Aperçu = rendu réduit
 * de la première page. Les couleurs de marque du visuel courant sont appliquées à l'insertion.
 */
import { Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import type { AssetUrlFn } from "../design/NodeView";
import { TEMPLATES, type Template, type TemplateCategory, type UserTemplate } from "../templates";
import { PageThumb } from "./PagesPanel";

const CATS: Array<TemplateCategory | "all"> = [
  "all",
  "attestation",
  "affiche",
  "reseaux",
  "badge",
  "carte",
  "presentation",
];
const noAssets: AssetUrlFn = async () => undefined;

export default function TemplatesPanel({
  mine,
  onUse,
  onDeleteMine,
  onSaveCurrent,
}: {
  mine: UserTemplate[];
  onUse: (t: Template) => void;
  onDeleteMine: (id: string) => void;
  onSaveCurrent: () => void;
}) {
  const { t } = useI18n();
  const [cat, setCat] = useState<TemplateCategory | "all">("all");
  const builtin = useMemo(() => TEMPLATES.filter((x) => cat === "all" || x.category === cat), [cat]);

  const card = (tpl: Template, deletable: boolean) => (
    <li key={tpl.id} className="vs-tpl">
      <button
        type="button"
        className="vs-tpl__btn"
        onClick={() => onUse(tpl)}
        aria-label={t("visual.templates.use", { name: tpl.name })}
        title={tpl.description}
      >
        <PageThumb doc={tpl.doc} page={tpl.doc.pages[0]!} assetUrl={noAssets} width={118} />
        <span className="vs-tpl__name">{tpl.name}</span>
      </button>
      {deletable && (
        <button
          type="button"
          className="vs-layer__btn vs-tpl__del"
          aria-label={`${t("visual.templates.delete")} — ${tpl.name}`}
          onClick={() => onDeleteMine(tpl.id)}
        >
          <Trash2 size={14} />
        </button>
      )}
    </li>
  );

  return (
    <div className="vs-templates">
      <p className="vs-hint">{t("visual.templates.intro")}</p>
      <button type="button" className="eb eb--sm eb--outline" onClick={onSaveCurrent}>
        {t("visual.save_template")}
      </button>
      <div className="vs-chips" role="group" aria-label={t("visual.panel.templates")}>
        {CATS.map((c) => (
          <button
            key={c}
            type="button"
            className={`vs-chip${cat === c ? " is-on" : ""}`}
            aria-pressed={cat === c}
            onClick={() => setCat(c)}
          >
            {t(`visual.templates.cat.${c}` as never)}
          </button>
        ))}
      </div>
      <h3 className="vs-h3">{t("visual.templates.builtin")}</h3>
      <ul className="vs-tpl-grid">{builtin.map((x) => card(x, false))}</ul>
      <h3 className="vs-h3">{t("visual.templates.mine")}</h3>
      {mine.length ? (
        <ul className="vs-tpl-grid">{mine.map((x) => card(x, true))}</ul>
      ) : (
        <p className="vs-hint">{t("visual.templates.empty_mine")}</p>
      )}
    </div>
  );
}
