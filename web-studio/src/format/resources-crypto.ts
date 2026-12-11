/**
 * Ressources chiffrées d'un `.elium` (schéma « elium-res/1 »).
 *
 * Problème : jusqu'ici `resources/<sha256>` était écrit EN CLAIR dans l'archive, même pour un profil
 * chiffré (seul le corps du document l'était). Un visuel, un scan ou un logo restait donc lisible sans
 * mot de passe — et son nom, son type, sa taille aussi (`resources/index.json`).
 *
 * Solution (profils chiffrés à métadonnées chiffrées) :
 *  - une clé aléatoire de 256 bits PAR FICHIER est rangée dans l'enveloppe chiffrée du corps
 *    (donc protégée par le mot de passe, le fichier-clé ou les destinataires — aucun nouveau secret) ;
 *  - chaque ressource devient `resources/<nom aléatoire>` = IV(12) ‖ AES-256-GCM(octets),
 *    l'AAD liant le chiffré à l'identifiant logique `id = sha256(octets en clair)` ;
 *  - l'index (id, nom, type, taille, entrée) vit dans l'enveloppe ; `resources/index.json` reste `[]`.
 *
 * À la lecture, tout écart (entrée absente, GCM invalide, sha256 ≠ id) est signalé dans
 * `resourcesTampered` et la ressource n'est PAS chargée — comme pour le chemin en clair.
 * Miroir Python : `src/elium/format/resources_crypto.py`.
 */
import { sha256Hex } from "./canonical";
import type { EliumResource } from "./types";

export const RES_SCHEMA = "elium-res/1";
const AAD_PREFIX = `${RES_SCHEMA}:`;
const ENTRY_RE = /^[0-9a-f]{32}$/;

export interface SealedResourceEntry extends EliumResource {
  /** Nom (aléatoire) de l'entrée d'archive : `resources/<entry>`. */
  entry: string;
}

/** Bloc rangé dans l'enveloppe chiffrée (`envelope.resources`). */
export interface SealedResources {
  schema: typeof RES_SCHEMA;
  /** Clé AES-256 en hexadécimal. */
  key: string;
  entries: SealedResourceEntry[];
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const aad = (id: string) => new TextEncoder().encode(AAD_PREFIX + id);
const buf = (b: Uint8Array) => b as unknown as BufferSource;

async function importKey(keyHex: string, usage: KeyUsage): Promise<CryptoKey> {
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error("Clé de ressources invalide.");
  return crypto.subtle.importKey("raw", buf(unhex(keyHex)), "AES-GCM", false, [usage]);
}

/** Chiffre les ressources : renvoie le bloc d'enveloppe et les entrées d'archive (`resources/<entry>` → octets). */
export async function sealResources(
  index: EliumResource[],
  bytesOf: (id: string) => Uint8Array | undefined,
): Promise<{ sealed: SealedResources; files: Record<string, Uint8Array> }> {
  const keyHex = hex(crypto.getRandomValues(new Uint8Array(32)));
  const key = await importKey(keyHex, "encrypt");
  const entries: SealedResourceEntry[] = [];
  const files: Record<string, Uint8Array> = {};
  for (const res of index) {
    const plain = bytesOf(res.id);
    if (!plain) continue; // listée mais sans octets : n'est pas écrite (comportement historique)
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(iv), additionalData: buf(aad(res.id)) }, key, buf(plain)),
    );
    const out = new Uint8Array(12 + ct.length);
    out.set(iv, 0);
    out.set(ct, 12);
    const entry = hex(crypto.getRandomValues(new Uint8Array(16)));
    files[`resources/${entry}`] = out;
    entries.push({ ...res, entry });
  }
  return { sealed: { schema: RES_SCHEMA, key: keyHex, entries }, files };
}

export interface OpenedResources {
  index: EliumResource[];
  resources: Map<string, Uint8Array>;
  tampered: string[];
}

/** Valide la forme d'un bloc lu depuis une enveloppe (donnée non fiable tant que non typée). */
export function parseSealedResources(raw: unknown): SealedResources {
  const r = raw as Partial<SealedResources> | null;
  if (!r || typeof r !== "object" || r.schema !== RES_SCHEMA || typeof r.key !== "string" || !Array.isArray(r.entries))
    throw new Error("Bloc de ressources chiffrées invalide.");
  for (const e of r.entries) {
    if (!e || typeof e.id !== "string" || typeof e.entry !== "string" || !ENTRY_RE.test(e.entry))
      throw new Error("Entrée de ressource chiffrée invalide.");
  }
  return r as SealedResources;
}

/** Déchiffre et vérifie chaque ressource ; ce qui est altéré est listé, jamais chargé. */
export async function openSealedResources(
  sealed: SealedResources,
  entries: Record<string, Uint8Array>,
): Promise<OpenedResources> {
  const key = await importKey(sealed.key, "decrypt");
  const index: EliumResource[] = [];
  const resources = new Map<string, Uint8Array>();
  const tampered: string[] = [];
  for (const e of sealed.entries) {
    const { entry, ...meta } = e;
    index.push(meta);
    const raw = entries[`resources/${entry}`];
    if (!raw || raw.length < 12 + 16) {
      tampered.push(meta.id);
      continue;
    }
    try {
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: buf(raw.subarray(0, 12)), additionalData: buf(aad(meta.id)) },
          key,
          buf(raw.subarray(12)),
        ),
      );
      if ((await sha256Hex(plain)) === meta.id) resources.set(meta.id, plain);
      else tampered.push(meta.id);
    } catch {
      tampered.push(meta.id);
    }
  }
  return { index, resources, tampered };
}
