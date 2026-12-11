/**
 * Certificate signing dialogs (Acrobat's « Signer avec un certificat » /
 * « Certifier », and Préférences › Signatures › Identités).
 */
import { useEffect, useRef, useState } from "react";
import { Download, KeyRound, Plus, ShieldCheck, Trash2, Upload } from "lucide-react";
import { Modal } from "../../ui/components";
import type { PadesSignOptions, SignatureLook, SignerMaterial } from "../ops/pades";
import {
  addP12Id,
  addSelfId,
  addTrusted,
  listIds,
  listTrusted,
  removeId,
  removeTrusted,
  type DigitalId,
  type TrustedIdentity,
} from "./identities";
import { loadPdfPrefs, savePdfPrefs } from "./prefs";
import { SignaturePad, type SignatureImage } from "./SignaturePad";

export const SIGN_REASONS = [
  "Je suis l'auteur de ce document",
  "J'ai relu ce document",
  "J'approuve ce document",
  "J'accepte les termes définis par ce document",
  "Je certifie l'exactitude de ce document",
];

export interface SignChoice {
  material: SignerMaterial;
  options: Pick<
    PadesSignOptions,
    "reason" | "location" | "contactInfo" | "look" | "certify" | "lockDocument" | "tsaUrl"
  >;
  /** Apparence visible choisie dans la boîte (la position exacte est calculée par l'espace de travail). */
  appearance: {
    mode: "none" | "text" | "draw";
    /** Dessin de la signature (PNG), si « Dessin ». */
    png?: Uint8Array;
    ratio?: number;
    anchor: "bottom-right" | "bottom-left" | "top-right" | "top-left";
    withText: boolean;
  };
}

function certName(der: Uint8Array): Promise<string> {
  return import("../ops/der").then(({ parseCertificate }) => parseCertificate(der).commonName);
}

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** « Nouvel identifiant numérique » form (self-signed). */
function NewIdForm({ author, onDone }: { author: string; onDone: (id: DigitalId | null) => void }) {
  const [name, setName] = useState(author);
  const [org, setOrg] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const create = async () => {
    setBusy(true);
    setError("");
    try {
      const { createSelfSignedId } = await import("../ops/digital-id");
      const { key, cert } = await createSelfSignedId({
        name: name.trim(),
        organization: org.trim() || undefined,
        email: email.trim() || undefined,
      });
      onDone(await addSelfId(name.trim(), key, cert.der));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <fieldset className="pdfx-form__set">
      <legend>Nouvel identifiant numérique auto-signé</legend>
      <label className="pdfx-form__row">
        <span>Nom</span>
        <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </label>
      <label className="pdfx-form__row">
        <span>Organisation</span>
        <input value={org} onChange={(e) => setOrg(e.target.value)} />
      </label>
      <label className="pdfx-form__row">
        <span>Adresse e-mail</span>
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <p className="pdfx-form__note">
        Clé RSA 2048 bits gardée par ce navigateur, sans possibilité d'export. Les destinataires verront une identité «
        non vérifiée » tant qu'ils n'auront pas approuvé votre certificat (exportable depuis Identités).
      </p>
      {error && <p className="pdfx-form__error">{error}</p>}
      <div className="pdfx-form__actions">
        <button className="eb eb--outline eb--sm" onClick={() => onDone(null)} disabled={busy}>
          Annuler
        </button>
        <button className="eb eb--primary eb--sm" onClick={create} disabled={busy || !name.trim()}>
          {busy ? "Création…" : "Créer"}
        </button>
      </div>
    </fieldset>
  );
}

export const ELIUM_TSA_URL = "https://tsa.nmty.fr/tsr";

/** Où poser une signature visible qui n'a pas de champ préparé. */
export type SignAnchor = "bottom-right" | "bottom-left" | "top-right" | "top-left";
export type SignAppearanceMode = "none" | "text" | "draw";

const ANCHORS: [SignAnchor, string][] = [
  ["top-left", "Haut gauche"],
  ["top-right", "Haut droite"],
  ["bottom-left", "Bas gauche"],
  ["bottom-right", "Bas droite"],
];

export function SignDialog({
  author,
  placement,
  hasField,
  pageLabel,
  canCertify,
  initialCertify = false,
  onConfirm,
  onClose,
}: {
  author: string;
  /** Où va la signature, en toutes lettres. */
  placement: string;
  /** Un champ de signature préparé a été cliqué : la position est la sienne. */
  hasField: boolean;
  /** Page courante, pour la signature visible hors champ. */
  pageLabel: string;
  /** Le document n'a encore aucune signature : il peut être certifié. */
  canCertify: boolean;
  /** Ouvert depuis « Certifier ». */
  initialCertify?: boolean;
  onConfirm: (c: SignChoice) => void;
  onClose: () => void;
}) {
  const prefs = loadPdfPrefs().signature ?? {};
  const [ids, setIds] = useState<DigitalId[] | null>(null);
  const [chosen, setChosen] = useState<string>(prefs.lastId ?? "");
  const [creating, setCreating] = useState(false);
  const [password, setPassword] = useState("");
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [remember, setRemember] = useState(true);
  const [mode, setMode] = useState<"approve" | 1 | 2 | 3>(initialCertify && canCertify ? 2 : "approve");
  const [reason, setReason] = useState(prefs.reason ?? "");
  const [location, setLocation] = useState(prefs.location ?? "");
  const [contact, setContact] = useState(prefs.contact ?? "");
  const [look, setLook] = useState<SignatureLook>(
    prefs.look ?? { name: true, date: true, reason: true, location: true, labels: true, dn: false },
  );
  const [appearance, setAppearance] = useState<SignAppearanceMode>(hasField ? "text" : "none");
  const [textWithDrawing, setTextWithDrawing] = useState(true);
  const [drawn, setDrawn] = useState<SignatureImage | null>(null);
  const [anchor, setAnchor] = useState<SignAnchor>("bottom-right");
  const [lock, setLock] = useState(false);
  const [useTsa, setUseTsa] = useState(prefs.useTsa ?? true);
  // L'ancien défaut (freetsa.org) est remplacé par la TSA Elium ; une adresse personnalisée est conservée.
  const [tsaUrl, setTsaUrl] = useState(
    prefs.tsaUrl && !/freetsa\.org/i.test(prefs.tsaUrl) ? prefs.tsaUrl : ELIUM_TSA_URL,
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void listIds().then((l) => {
      setIds(l);
      if (!l.some((i) => i.id === chosen)) setChosen(l[0]?.id ?? (l.length ? "" : "file"));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const id = ids?.find((i) => i.id === chosen);
  const needsPassword = chosen === "file" ? !!file : id?.kind === "p12";
  const elium = tsaUrl === ELIUM_TSA_URL;
  const showText = appearance === "text" || (appearance === "draw" && textWithDrawing);
  const needsDrawing = appearance === "draw" && !drawn;

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      let material: SignerMaterial;
      if (chosen === "file") {
        if (!file) throw new Error("Choisissez un fichier de certificat (.p12, .pfx).");
        const { loadPkcs12 } = await import("../ops/pades");
        material = await loadPkcs12(file.bytes, password);
        if (remember) {
          const saved = await addP12Id(material.cert.commonName, file.name, file.bytes, material.cert.der);
          savePdfPrefs({ signature: { ...loadPdfPrefs().signature, lastId: saved.id } });
        }
      } else if (id?.kind === "p12") {
        const { loadPkcs12 } = await import("../ops/pades");
        material = await loadPkcs12(id.p12, password);
      } else if (id?.kind === "self") {
        const { materialOf } = await import("../ops/digital-id");
        material = materialOf(id.key, id.cert);
      } else {
        throw new Error("Choisissez un identifiant numérique.");
      }
      if (appearance === "draw" && !drawn) throw new Error("Dessinez, saisissez ou importez votre signature.");
      savePdfPrefs({
        signature: {
          ...loadPdfPrefs().signature,
          ...(chosen !== "file" ? { lastId: chosen } : {}),
          reason,
          location,
          contact,
          look,
          text: showText,
          useTsa,
          tsaUrl,
        },
      });
      const png = appearance === "draw" && drawn ? await pngBytes(drawn.src) : undefined;
      onConfirm({
        material,
        options: {
          reason: reason.trim() || undefined,
          location: location.trim() || undefined,
          contactInfo: contact.trim() || undefined,
          look: showText ? look : false,
          certify: mode === "approve" ? undefined : mode,
          lockDocument: lock || undefined,
          tsaUrl: useTsa && tsaUrl.trim() ? tsaUrl.trim() : undefined,
        },
        appearance: { mode: appearance, png, ratio: drawn?.ratio, anchor, withText: showText },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const toggle = (k: keyof SignatureLook) => setLook((l) => ({ ...l, [k]: !l[k] }));
  const certifying = mode !== "approve";
  const canGo = !busy && !creating && !!ids && (!!id || (chosen === "file" && !!file)) && !needsDrawing;

  return (
    <Modal
      title={certifying ? "Certifier le document" : "Signature protégée"}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="eb eb--outline eb--sm" onClick={onClose}>
            Annuler
          </button>
          <button className="eb eb--primary eb--sm" disabled={!canGo} onClick={confirm}>
            <ShieldCheck size={14} /> {busy ? "Signature…" : certifying ? "Certifier" : "Signer"}
          </button>
        </>
      }
    >
      <div className="pdfx-sign">
        <header className="pdfx-sign__hero">
          <span className="pdfx-sign__hero-icon" aria-hidden="true">
            <ShieldCheck size={22} />
          </span>
          <div>
            <strong>Signature numérique protégée</strong>
            <p>Votre certificat scelle le document : toute modification après la signature est détectée. {placement}</p>
          </div>
        </header>

        <section className="pdfx-sign__step" aria-labelledby="sign-s1">
          <h3 id="sign-s1">
            <span>1</span> Qui signe ?
          </h3>
          {ids === null && <p className="pdfx-form__note">Chargement…</p>}
          <div className="pdfx-sign__ids" role="radiogroup" aria-label="Identifiant numérique">
            {ids?.map((i) => (
              <label key={i.id} className={`pdfx-sign__id${chosen === i.id ? " is-on" : ""}`}>
                <input type="radio" name="sign-id" checked={chosen === i.id} onChange={() => setChosen(i.id)} />
                <KeyRound size={16} aria-hidden="true" />
                <span>
                  <b>{i.name}</b>
                  <em>{i.kind === "self" ? "Identité Elium (auto-signée)" : i.fileName}</em>
                </span>
              </label>
            ))}
            <label className={`pdfx-sign__id${chosen === "file" ? " is-on" : ""}`}>
              <input type="radio" name="sign-id" checked={chosen === "file"} onChange={() => setChosen("file")} />
              <Upload size={16} aria-hidden="true" />
              <span>
                <b>Fichier de certificat</b>
                <em>.p12 ou .pfx</em>
              </span>
            </label>
          </div>
          {chosen === "file" && (
            <div className="pdfx-form__row">
              <span>{file ? file.name : "Aucun fichier"}</span>
              <button className="eb eb--outline eb--sm" onClick={() => fileInput.current?.click()}>
                <Upload size={14} /> Choisir…
              </button>
              <input
                ref={fileInput}
                type="file"
                accept=".p12,.pfx"
                hidden
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) setFile({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
                }}
              />
            </div>
          )}
          {needsPassword && (
            <label className="pdfx-form__row">
              <span>Mot de passe du certificat</span>
              <input
                type="password"
                value={password}
                autoFocus
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && canGo && void confirm()}
              />
            </label>
          )}
          {chosen === "file" && (
            <label className="pdfx-check">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              Mémoriser ce certificat dans ce navigateur (son mot de passe sera redemandé)
            </label>
          )}
          {creating ? (
            <NewIdForm
              author={author}
              onDone={(created) => {
                setCreating(false);
                if (created) {
                  setIds((l) => [...(l ?? []), created]);
                  setChosen(created.id);
                }
              }}
            />
          ) : (
            <button className="eb eb--ghost eb--sm" onClick={() => setCreating(true)}>
              <Plus size={14} /> Créer une identité Elium
            </button>
          )}
        </section>

        <section className="pdfx-sign__step" aria-labelledby="sign-s2">
          <h3 id="sign-s2">
            <span>2</span> Apparence sur la page
          </h3>
          <div className="pdfx-segment pdfx-segment--wide" role="radiogroup" aria-label="Apparence de la signature">
            {(
              [
                ["none", "Invisible"],
                ["text", "Texte"],
                ["draw", "Dessin"],
              ] as [SignAppearanceMode, string][]
            ).map(([k, label]) => (
              <button
                key={k}
                role="radio"
                aria-checked={appearance === k}
                className={appearance === k ? "is-on" : ""}
                onClick={() => setAppearance(k)}
              >
                {label}
              </button>
            ))}
          </div>
          {appearance === "none" && (
            <p className="pdfx-form__note">
              La signature est valide mais ne s'affiche pas sur la page. Choisissez « Texte » ou « Dessin » pour la
              rendre visible.
            </p>
          )}
          {appearance === "draw" && (
            <>
              <SignaturePad onChange={setDrawn} initialName={author} />
              <label className="pdfx-check">
                <input
                  type="checkbox"
                  checked={textWithDrawing}
                  onChange={(e) => setTextWithDrawing(e.target.checked)}
                />
                Ajouter le texte de signature à côté du dessin
              </label>
            </>
          )}
          {showText && (
            <div className="pdfx-form__inline" role="group" aria-label="Contenu du texte">
              {(
                [
                  ["name", "Nom"],
                  ["date", "Date"],
                  ["reason", "Motif"],
                  ["location", "Lieu"],
                  ["dn", "Nom distinctif"],
                  ["labels", "Libellés"],
                ] as [keyof SignatureLook, string][]
              ).map(([k, label]) => (
                <label key={k} className="pdfx-check">
                  <input type="checkbox" checked={!!look[k]} onChange={() => toggle(k)} />
                  {label}
                </label>
              ))}
            </div>
          )}
          {appearance !== "none" && !hasField && (
            <div className="pdfx-sign__anchors" role="radiogroup" aria-label={`Position sur la page ${pageLabel}`}>
              <span>Position sur la page {pageLabel}</span>
              <div>
                {ANCHORS.map(([k, label]) => (
                  <button
                    key={k}
                    role="radio"
                    aria-checked={anchor === k}
                    className={`pdfx-sign__anchor pdfx-sign__anchor--${k}${anchor === k ? " is-on" : ""}`}
                    onClick={() => setAnchor(k)}
                    title={label}
                    aria-label={label}
                  >
                    <i />
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="pdfx-sign__step" aria-labelledby="sign-s3">
          <h3 id="sign-s3">
            <span>3</span> Horodatage
          </h3>
          <label className={`pdfx-sign__tsa${useTsa ? " is-on" : ""}`}>
            <input type="checkbox" checked={useTsa} onChange={(e) => setUseTsa(e.target.checked)} />
            <span>
              <b>{elium ? "Horodatage Elium" : "Horodatage personnalisé"}</b>
              <em>
                {useTsa
                  ? `Date certifiée par ${tsaUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "")} (RFC 3161)`
                  : "Désactivé : la date de signature n'est pas prouvée par un tiers"}
              </em>
            </span>
          </label>
        </section>

        <details className="pdfx-sign__more">
          <summary>Options avancées</summary>
          <label className="pdfx-form__row">
            <span>Type</span>
            <select
              value={String(mode)}
              onChange={(e) =>
                setMode(e.target.value === "approve" ? "approve" : (Number(e.target.value) as 1 | 2 | 3))
              }
            >
              <option value="approve">Signature d'approbation</option>
              {canCertify && <option value="1">Certifier : aucune modification autorisée</option>}
              {canCertify && <option value="2">Certifier : remplissage de formulaires et signatures</option>}
              {canCertify && <option value="3">Certifier : formulaires, signatures et commentaires</option>}
            </select>
          </label>
          <label className="pdfx-form__row">
            <span>Motif</span>
            <input list="pdfx-sign-reasons" value={reason} onChange={(e) => setReason(e.target.value)} />
            <datalist id="pdfx-sign-reasons">
              {SIGN_REASONS.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
          </label>
          <label className="pdfx-form__row">
            <span>Lieu</span>
            <input value={location} onChange={(e) => setLocation(e.target.value)} />
          </label>
          <label className="pdfx-form__row">
            <span>Contact</span>
            <input value={contact} onChange={(e) => setContact(e.target.value)} />
          </label>
          <label className="pdfx-check">
            <input type="checkbox" checked={lock} onChange={(e) => setLock(e.target.checked)} />
            Verrouiller le document après la signature
          </label>
          <label className="pdfx-form__row">
            <span>Serveur d'horodatage</span>
            <input value={tsaUrl} onChange={(e) => setTsaUrl(e.target.value)} placeholder={ELIUM_TSA_URL} />
          </label>
          {tsaUrl !== ELIUM_TSA_URL && (
            <button className="eb eb--ghost eb--sm" onClick={() => setTsaUrl(ELIUM_TSA_URL)}>
              Revenir à la TSA Elium
            </button>
          )}
        </details>

        {error && (
          <p className="pdfx-form__error" role="alert">
            {error}
          </p>
        )}
        <p className="pdfx-form__note">
          La signature est ajoutée à la fin du fichier : les signatures déjà présentes restent valides. Vous choisirez
          ensuite où enregistrer le document signé.
        </p>
      </div>
    </Modal>
  );
}

/** Data URL PNG → octets. */
async function pngBytes(dataUrl: string): Promise<Uint8Array> {
  const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl);
  if (!m) throw new Error("Image de signature invalide.");
  return Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0));
}

/** Digital IDs and trusted identities. */
export function IdentitiesDialog({ author, onClose }: { author: string; onClose: () => void }) {
  const [tab, setTab] = useState<"ids" | "trusted">("ids");
  const [ids, setIds] = useState<DigitalId[]>([]);
  const [trusted, setTrusted] = useState<TrustedIdentity[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const refresh = () => {
    void listIds().then(setIds);
    void listTrusted().then(setTrusted);
  };
  useEffect(refresh, []);

  const exportCert = async (name: string, der: Uint8Array) => {
    const { certificatePem } = await import("../ops/digital-id");
    download(`${name.replace(/[\\/:*?"<>|]+/g, "_")}.cer`, certificatePem(der), "application/pkix-cert");
  };

  return (
    <Modal
      title="Identités et certificats approuvés"
      onClose={onClose}
      footer={
        <button className="eb eb--primary eb--sm" onClick={onClose}>
          Fermer
        </button>
      }
    >
      <div className="pdfx-form">
        <div className="pdfx-segment pdfx-segment--wide">
          <button className={tab === "ids" ? "is-on" : ""} onClick={() => setTab("ids")}>
            Mes identifiants numériques
          </button>
          <button className={tab === "trusted" ? "is-on" : ""} onClick={() => setTab("trusted")}>
            Identités approuvées
          </button>
        </div>
        {tab === "ids" ? (
          <>
            {!ids.length && <p className="pdfx-form__note">Aucun identifiant enregistré dans ce navigateur.</p>}
            <ul className="pdfx-idlist">
              {ids.map((i) => (
                <li key={i.id}>
                  <KeyRound size={14} />
                  <span>
                    {i.name} <em className="pdfx-muted">{i.kind === "self" ? "auto-signé" : i.fileName}</em>
                  </span>
                  <button
                    className="eb eb--ghost eb--sm"
                    title="Exporter le certificat"
                    onClick={() => exportCert(i.name, i.cert)}
                  >
                    <Download size={14} />
                  </button>
                  <button
                    className="eb eb--ghost eb--sm"
                    title="Supprimer"
                    onClick={async () => {
                      if (
                        !confirm(
                          `Supprimer l'identifiant « ${i.name} » ? ${i.kind === "self" ? "Sa clé sera perdue." : ""}`,
                        )
                      )
                        return;
                      await removeId(i.id);
                      refresh();
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
            {creating ? (
              <NewIdForm
                author={author}
                onDone={() => {
                  setCreating(false);
                  refresh();
                }}
              />
            ) : (
              <button className="eb eb--outline eb--sm" onClick={() => setCreating(true)}>
                <Plus size={14} /> Nouvel identifiant auto-signé
              </button>
            )}
          </>
        ) : (
          <>
            <p className="pdfx-form__note">
              Une signature dont la chaîne de certificats aboutit à l'une de ces identités est affichée comme approuvée.
              Vos propres identifiants le sont aussi.
            </p>
            <ul className="pdfx-idlist">
              {trusted.map((t) => (
                <li key={t.id}>
                  <ShieldCheck size={14} />
                  <span>{t.name}</span>
                  <button className="eb eb--ghost eb--sm" title="Exporter" onClick={() => exportCert(t.name, t.cert)}>
                    <Download size={14} />
                  </button>
                  <button
                    className="eb eb--ghost eb--sm"
                    title="Retirer"
                    onClick={async () => {
                      await removeTrusted(t.id);
                      refresh();
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
            <button className="eb eb--outline eb--sm" onClick={() => input.current?.click()}>
              <Upload size={14} /> Importer un certificat (.cer, .crt, .pem)…
            </button>
            <input
              ref={input}
              type="file"
              accept=".cer,.crt,.pem,.der"
              hidden
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                setError("");
                try {
                  const { readCertificateFile } = await import("../ops/digital-id");
                  const der = readCertificateFile(new Uint8Array(await f.arrayBuffer()));
                  await addTrusted(await certName(der), der);
                  refresh();
                } catch {
                  setError("Ce fichier n'est pas un certificat X.509.");
                }
              }}
            />
          </>
        )}
        {error && <p className="pdfx-form__error">{error}</p>}
      </div>
    </Modal>
  );
}
