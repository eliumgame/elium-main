/**
 * OCR explicite : l'utilisateur choisit la langue et lance la reconnaissance (jamais automatique, entièrement locale).
 * Le texte reconnu est rangé dans le document (donc indexé par la recherche) ; il peut être copié ou effacé.
 */
import { useRef, useState } from "react";
import { useI18n, type MessageKey } from "../../../i18n";
import { OCR_LANGUAGES, clearOcr, runOcr, type OcrLanguage } from "../io/ocr";
import { useRasterHost, useSessionVersion } from "./host";
import { useModal } from "./NewRetouchDialog";
import "./raster-io.css";

const LANG_KEY: Record<string, MessageKey> = {
  fra: "raster.io.ocr.lang_fra",
  eng: "raster.io.ocr.lang_eng",
  deu: "raster.io.ocr.lang_deu",
  spa: "raster.io.ocr.lang_spa",
  ita: "raster.io.ocr.lang_ita",
  por: "raster.io.ocr.lang_por",
  nld: "raster.io.ocr.lang_nld",
};

export default function OcrDialog({ onClose }: { onClose: () => void }) {
  const { t, fmt } = useI18n();
  const host = useRasterHost();
  const { session } = host;
  useSessionVersion(session, ["structure"]);
  const existing = session.doc.ocr;
  const [lang, setLang] = useState<OcrLanguage>(() =>
    existing && OCR_LANGUAGES.some((l) => l.code === existing.lang) ? (existing.lang as OcrLanguage) : "fra",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [, setTick] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const { ref, onKeyDown } = useModal(onClose, busy);

  const langName = (code: string) => (LANG_KEY[code] ? t(LANG_KEY[code]!) : code);
  const text = session.doc.ocr?.text;
  const hasResult = text !== undefined;

  const run = async () => {
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    const res = await host.runJob(t("raster.io.ocr.job", { lang: langName(lang) }), async (job) => {
      try {
        return await runOcr(session, { language: lang, onProgress: (r) => job.progress(r), signal: job.signal });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(
          /absent|missing|not found/i.test(msg)
            ? t("raster.io.ocr.err_model", { lang: langName(lang) })
            : t("raster.io.ocr.err_generic", { error: msg }),
        );
        return undefined;
      }
    });
    setBusy(false);
    setTick((n) => n + 1);
    if (res !== undefined) {
      setInfo(res.trim() ? t("raster.io.ocr.done") : t("raster.io.ocr.empty"));
      host.notify(t("raster.io.ocr.done"));
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text ?? "");
      setInfo(t("raster.io.ocr.copied"));
      host.notify(t("raster.io.ocr.copied"));
    } catch {
      area.current?.focus();
      area.current?.select();
      setInfo(t("raster.io.ocr.copy_failed"));
    }
  };

  const clear = () => {
    clearOcr(session);
    setError(undefined);
    setInfo(t("raster.io.ocr.cleared"));
    host.notify(t("raster.io.ocr.cleared"));
    setTick((n) => n + 1);
  };

  const titleId = "ri-ocr-title";
  return (
    <div className="ri-back" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div
        ref={ref}
        className="ri-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId}>{t("raster.io.ocr.title")}</h2>
        <div className="ri-form">
          <p className="ri-info">{t("raster.io.ocr.intro")}</p>
          <label>
            {t("raster.io.ocr.language")}
            <select
              value={lang}
              disabled={busy}
              onChange={(e) => setLang(e.target.value as OcrLanguage)}
              data-autofocus
            >
              {OCR_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {langName(l.code)}
                </option>
              ))}
            </select>
          </label>
          <div className="ri-row">
            <button type="button" className="eb eb--sm eb--primary" onClick={() => void run()} disabled={busy}>
              {hasResult ? t("raster.io.ocr.rerun") : t("raster.io.ocr.run")}
            </button>
          </div>
          {error && (
            <p className="ri-error" role="alert">
              {error}
            </p>
          )}
          {info && (
            <p className="ri-info" role="status">
              {info}
            </p>
          )}
          {hasResult && (
            <>
              {session.doc.ocr && (
                <p className="ri-info">
                  {t("raster.io.ocr.existing", {
                    date: fmt.dateTime(session.doc.ocr.at),
                    lang: langName(session.doc.ocr.lang),
                  })}
                </p>
              )}
              <label>
                {t("raster.io.ocr.result")}
                <textarea ref={area} readOnly value={text} rows={8} />
              </label>
              {text === "" && <p className="ri-hint">{t("raster.io.ocr.empty")}</p>}
              <div className="ri-row">
                <button type="button" className="eb eb--sm eb--outline" onClick={() => void copy()} disabled={!text}>
                  {t("common.copy")}
                </button>
                <button type="button" className="eb eb--sm eb--outline" onClick={clear} disabled={busy}>
                  {t("raster.io.ocr.clear")}
                </button>
              </div>
              <p className="ri-hint">{t("raster.io.ocr.saved_note")}</p>
            </>
          )}
        </div>
        <div className="ri-foot">
          <button type="button" className="eb eb--sm eb--ghost" onClick={onClose} disabled={busy}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
