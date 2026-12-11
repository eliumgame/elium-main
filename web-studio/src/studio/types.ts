/** The orchestration contract shared by every view and panel. */
import type {
  EliumFile,
  EliumParapheur,
  EliumProfile,
  EliumSignature,
  ProseMirrorNode,
  SignatureVerdict,
  PageSettings,
  EliumDocStyle,
  EliumWatermark,
} from "../format/types";
import type { IntegrityVerdict } from "../format/elium-package";
import type { JournalVerdict } from "../format/journal";
import type { EliumIdentity } from "../sign/keys";
import type { SealVerdict } from "../sign/seal";
import type { SealPinCheck } from "../sign/seal-pinning";
import type { TrustedContact, TrustOptions } from "../sign/trust-book";
import type { RecipientPublic } from "../crypto/recipient-key-store";
import type { SignatureDraft } from "../sign/SignatureCreator";
import type { VaultSecret } from "../crypto/local-vault";

export type StudioMode =
  | "home"
  | "studio"
  | "viewer"
  | "sheet"
  | "slides"
  | "visual"
  | "pdf"
  | "drive-cloud"
  | "documentation"
  | "detector"
  | "passport";
export type ExportKind = "html" | "md" | "text" | "pdf" | "report" | "docx";
export type PanelId =
  "signatures" | "parapheur" | "comments" | "security" | "tracking" | "versions" | "export" | "info";

export interface Studio {
  file: EliumFile;
  editable: boolean;
  identity: EliumIdentity | null;
  /** Carnet local de clés de confiance (name→clé). */
  trustBook: TrustedContact[];
  /** sigId → nom du contact attribué (clé de la preuve reconnue au carnet). */
  attributions: Record<string, string>;
  /** Nom du scelleur si sa clé figure au carnet, sinon null. */
  sealAttribution: string | null;
  verdicts: Record<string, SignatureVerdict>;
  integrity: IntegrityVerdict | null;
  journalVerdict: JournalVerdict | null;
  sealVerdict: SealVerdict | null;
  sealPin: SealPinCheck | null;
  selectedSig: string | null;
  busy: boolean;
  versionSecret?: VaultSecret; // document password and/or keyfile — encrypts local version snapshots at rest
  vaultSecret?: VaultSecret; // app-wide local vault password (opt-in) — encrypts the Parapheur circuit at rest
  recipients: string[]; // P-256 public keys (hex) this doc will be encrypted FOR on save
  recipientPublic: RecipientPublic | null; // this user's own recipient key (to receive)

  setTitle(title: string): void;
  /** Approuver une clé (de sceau ou de preuve) sous un nom dans le carnet. */
  trustContact(name: string, publicKeyHex: string, opts?: TrustOptions): Promise<void>;
  /** Retirer une clé du carnet. */
  untrustContact(publicKeyHex: string): void;
  generateIdentity(): Promise<void>;
  changeProfile(profile: EliumProfile): Promise<void>;
  setAccessExpiry(iso: string | null): void;
  setEncryptMetadata(on: boolean): void;
  setRecipients(publicHexes: string[]): void;
  generateRecipientKey(): Promise<void>;
  forgetRecipientKey(): void;
  updatePage(patch: Partial<PageSettings>): void;
  /** Replace the document's own named styles. */
  updateStyles(styles: EliumDocStyle[]): void;
  /** Applique un thème (voir editor/themes.ts) : styles ET mémo ensemble. */
  updateDocTheme(theme: string, styles: EliumDocStyle[]): void;
  /** Le filigrane appartient au document entier, pas à un nœud. */
  updateWatermark(mark: EliumWatermark): void;
  openSignatureCreator(): void;
  createSignature(draft: SignatureDraft): Promise<void>;
  updateSignature(sig: EliumSignature): void;
  /** Re-sign an advanced signature after the author moved/resized it (drag commit). */
  commitSignature(id: string): void;
  removeSignature(id: string): void;
  /**
   * Parapheur: sign as a circuit party. Creates a real embedded Ed25519
   * signature (proof) in the document and returns its id + the signer's public
   * key so the circuit can link it, or null if it was cancelled / no identity.
   */
  signAsParty(party: { name: string; role?: string }): Promise<{ signatureId: string; publicKeyHex: string } | null>;
  /** Met à jour le circuit parapheur du document (il voyage dans le .elium). */
  setParapheur(parapheur: EliumParapheur): void;
  selectSignature(id: string | null): void;
  onDocChange(doc: ProseMirrorNode): void;
  save(): Promise<void>;
  /** « Enregistrer sous… » : choisir un nouvel emplacement (ou télécharger une copie si le navigateur ne sait pas écrire). */
  saveAs(): Promise<void>;
  /** Enregistre dans la bibliothèque et envoie tout de suite dans le Drive (sans fichier sur le disque). */
  saveToDrive(): Promise<void>;
  exportAs(kind: ExportKind): Promise<void>;
  goHome(): void;
  toViewer(): void;
  toEditor(): void;
  trustSealKey(): void;
  openSettings(): void;
}
