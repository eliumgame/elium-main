/**
 * Nœud marqueur `eliumVisual` : un visuel voyage dans un `.elium` comme un classeur ou une présentation
 * (`eliumSheet`, `eliumSlides`), mais SES IMAGES sont de vraies ressources du package (`resources/`,
 * chiffrées avec le reste dans un profil chiffré — voir format/resources-crypto.ts), jamais du base64
 * dans le JSON.
 */
import { createEliumFile } from "../../format/document";
import type { EliumFile, EliumProfile, EliumResource, ProseMirrorNode } from "../../format/types";
import { NODE_MARKER, validateVisualDoc, VisualDocError, type VisualDoc } from "../model/doc";

export { NODE_MARKER };

/** Le fichier porte-t-il un visuel ? */
export function isVisualFile(file: Pick<EliumFile, "document">): boolean {
  return file.document.doc?.content?.[0]?.type === NODE_MARKER;
}

/** Index de ressources d'après les assets du document (id = sha256 des octets stockés). */
export function resourceIndexOf(doc: VisualDoc, bytes: Map<string, Uint8Array>): EliumResource[] {
  return doc.assets
    .filter((a) => bytes.has(a.id))
    .map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: bytes.get(a.id)!.length, kind: "image" as const }));
}

/** Construit le `.elium` d'un visuel. `assets` : octets par sha256 (les assets manquants ne sont pas écrits). */
export async function visualToEliumFile(
  doc: VisualDoc,
  title: string,
  assets: Map<string, Uint8Array>,
  profile: EliumProfile = "standard",
): Promise<EliumFile> {
  const node: ProseMirrorNode = { type: NODE_MARKER, attrs: { data: JSON.stringify(doc) } };
  const file = await createEliumFile({ title, profile, doc: { type: "doc", content: [node] } });
  file.resourceIndex = resourceIndexOf(doc, assets);
  file.resources = new Map(file.resourceIndex.map((r) => [r.id, assets.get(r.id)!]));
  return file;
}

export interface OpenedVisual {
  doc: VisualDoc;
  /** Octets des assets lus du package (id = sha256, déjà vérifié par le lecteur). */
  assets: Map<string, Uint8Array>;
  /** Assets cités par le document mais absents/altérés du package. */
  missing: string[];
}

/** Lit un visuel depuis un `.elium` déjà ouvert (et déchiffré). Lève `VisualDocError` si le contenu est inexploitable. */
export function visualFromEliumFile(file: EliumFile, tampered: string[] = []): OpenedVisual {
  const node = file.document.doc?.content?.[0];
  if (!node || node.type !== NODE_MARKER) throw new VisualDocError("Ce fichier ne contient pas de visuel.");
  let raw: unknown;
  try {
    raw = JSON.parse(String(node.attrs?.data ?? "null"));
  } catch {
    throw new VisualDocError("Visuel illisible : JSON invalide.");
  }
  const doc = validateVisualDoc(raw);
  const bad = new Set(tampered);
  const assets = new Map<string, Uint8Array>();
  const missing: string[] = [];
  for (const a of doc.assets) {
    const bytes = file.resources.get(a.id);
    if (bytes && !bad.has(a.id)) assets.set(a.id, bytes);
    else missing.push(a.id);
  }
  return { doc, assets, missing };
}
