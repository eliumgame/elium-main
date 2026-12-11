/**
 * Gabarits personnels (« Enregistrer comme gabarit »). Ils ne contiennent que de la mise en page — aucun asset —
 * mais le texte d'un gabarit peut être sensible : avec le coffre local actif, ils sont chiffrés au repos.
 * Un gabarit chiffré sans coffre ouvert est simplement absent de la liste (ce n'est pas une erreur : rien à écraser).
 */
import { decryptAtRest, encryptAtRest, hasVaultSecret, type VaultSecret } from "../../crypto/local-vault";
import { VISUALS_SPEC } from "../../format/db-specs";
import { idbKv } from "../../workspace/kv";
import { validateVisualDoc } from "../model/doc";
import type { UserTemplate } from "./index";

interface Rec {
  id: string;
  createdAt: number;
  vaultProtected: boolean;
  tpl?: UserTemplate;
  enc?: string;
}

const kv = idbKv<Rec>(VISUALS_SPEC, "templates");

export async function saveUserTemplate(tpl: UserTemplate, secret?: VaultSecret): Promise<void> {
  await kv.put(
    hasVaultSecret(secret)
      ? { id: tpl.id, createdAt: tpl.createdAt, vaultProtected: true, enc: await encryptAtRest(tpl, secret) }
      : { id: tpl.id, createdAt: tpl.createdAt, vaultProtected: false, tpl },
  );
}

export async function listUserTemplates(secret?: VaultSecret): Promise<UserTemplate[]> {
  const out: UserTemplate[] = [];
  for (const r of (await kv.getAll()).sort((a, b) => b.createdAt - a.createdAt)) {
    try {
      const tpl = r.vaultProtected
        ? hasVaultSecret(secret) && r.enc
          ? await decryptAtRest<UserTemplate>(r.enc, secret)
          : undefined
        : r.tpl;
      if (tpl) out.push({ ...tpl, userMade: true, doc: validateVisualDoc(tpl.doc) });
    } catch {
      // gabarit illisible : ignoré, jamais bloquant
    }
  }
  return out;
}

export const deleteUserTemplate = (id: string) => kv.delete(id);
