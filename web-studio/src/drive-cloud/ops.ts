/**
 * High-level Drive operations: they combine the API with per-node cryptography
 * so the UI never touches keys directly. Names are decrypted for display;
 * content is encrypted before upload and decrypted after download; sharing
 * re-wraps the node key to a recipient's public key.
 */
import { ApiError, type DriveApi, type SignParty, type ContentSnapshot } from "./api";
import type { AccountKeys } from "./account";
import type { NodeMeta, PublicUser, KeyShareInput, PrincipalType } from "./types";
import {
  generateNodeKey,
  wrapNodeKeyFor,
  unwrapNodeKey,
  encryptContent,
  decryptContent,
  encryptName,
  decryptName,
  type WrappedKey,
} from "./node-crypto";
import { generateRecipientKeypair, type RecipientKeypair } from "../crypto/recipients";
import { fromHex, toHex } from "../format/canonical";
import { readEliumPackage, writeEliumPackage } from "../format/elium-package";
import { alignCircuitWithRequest, type KnownPartyProgress } from "../format/document";
import type { EliumFile } from "../format/types";
import { matchesQuery } from "./browser-model";
import { requireKeyPin, requireKeyPinConfirmed, pinKey, type FirstUseFingerprint } from "./key-pins";
import { freshOrgContext } from "./org-context";

export interface OpsCtx {
  api: DriveApi;
  keys: AccountKeys;
  userId: string;
  orgId: string;
  orgPublicHex: string;
  orgKeyEpoch?: number;
  roleIdByKey: Record<string, string>;
}

/** A node with its name decrypted for display. */
export interface DriveEntry extends NodeMeta {
  name: string;
}

function pickRole(ctx: OpsCtx, ...keys: string[]): string {
  for (const k of keys) if (ctx.roleIdByKey[k]) return ctx.roleIdByKey[k]!;
  const any = Object.values(ctx.roleIdByKey)[0];
  if (!any) throw new Error("Aucun rôle disponible dans cette organisation.");
  return any;
}

/** Recover a node's CEK from the caller's wrapped-key share. */
export async function nodeKeyFrom(ctx: OpsCtx, wrapped: WrappedKey | null | undefined): Promise<Uint8Array | null> {
  if (!wrapped) return null;
  try {
    return await unwrapNodeKey(wrapped, ctx.keys.recipient);
  } catch {
    /* pas enveloppée pour nous : peut-être pour une de nos équipes */
  }
  for (const attempt of [false, true]) {
    for (const kp of await myTeamKeypairs(ctx, attempt)) {
      try {
        return await unwrapNodeKey(wrapped, kp);
      } catch {
        /* pas cette équipe */
      }
    }
  }
  return null;
}

/**
 * Paires de clés des équipes dont on est membre (clé d'équipe déchiffrée avec notre clé personnelle). Mises
 * en cache quelques secondes ; `refresh` force un rechargement (on vient peut-être d'être ajouté à une équipe).
 * Un échec réseau/permission renvoie une liste vide : on ne casse jamais l'affichage pour autant.
 */
const TEAM_KEYS_TTL_MS = 30_000;
const teamKeyCache = new WeakMap<object, { at: number; orgId: string; keys: Promise<RecipientKeypair[]> }>();
async function myTeamKeypairs(ctx: OpsCtx, refresh: boolean): Promise<RecipientKeypair[]> {
  const hit = teamKeyCache.get(ctx.keys);
  if (hit && hit.orgId === ctx.orgId && !refresh && Date.now() - hit.at < TEAM_KEYS_TTL_MS) return hit.keys;
  if (refresh && hit && Date.now() - hit.at < 2_000) return hit.keys; // pas de rafale de rechargements
  const keys = (async () => {
    try {
      const { groups } = await ctx.api.myGroups(ctx.orgId);
      const out: RecipientKeypair[] = [];
      for (const g of groups) {
        try {
          const priv = await unwrapNodeKey(g.wrappedGroupPrivate, ctx.keys.recipient);
          out.push({ privateHex: toHex(priv), publicHex: g.groupPublicHex });
        } catch {
          /* clé d'équipe illisible : on l'ignore */
        }
      }
      return out;
    } catch {
      return [];
    }
  })();
  teamKeyCache.set(ctx.keys, { at: Date.now(), orgId: ctx.orgId, keys });
  return keys;
}

/** The key shares to attach to a newly created node: the creator + org recovery. */
async function defaultShares(ctx: OpsCtx, nodeKey: Uint8Array): Promise<KeyShareInput[]> {
  const ownerRole = pickRole(ctx, "editor", "owner", "admin");
  const shares: KeyShareInput[] = [
    {
      principalType: "user",
      principalId: ctx.userId,
      roleId: ownerRole,
      wrappedKey: await wrapNodeKeyFor(nodeKey, ctx.keys.recipient.publicHex),
    },
  ];
  if (ctx.orgPublicHex) {
    requireKeyPin("org", ctx.orgId, ctx.orgPublicHex);
    shares.push({
      principalType: "org",
      principalId: ctx.orgId,
      roleId: pickRole(ctx, "admin", "owner", "editor"),
      wrappedKey: await wrapNodeKeyFor(nodeKey, ctx.orgPublicHex),
    });
  }
  return shares;
}

interface ParentShareRow {
  principalType: "user" | "group" | "org";
  principalId: string;
  roleId: string;
  inheritedFrom?: string | null;
}

/**
 * Key shares inherited from the parent folder's ACL: everyone who can decrypt
 * the parent gets the new node's key wrapped to their public key too (same
 * role). Without this, a file created inside a shared folder would be
 * authorized (ACL walks ancestors) but UNDECRYPTABLE by the other members.
 */
async function inheritedShares(
  ctx: OpsCtx,
  parentId: string,
  nodeKey: Uint8Array,
  already: Set<string>,
): Promise<KeyShareInput[]> {
  const out: KeyShareInput[] = [];
  let rows: ParentShareRow[] = [];
  try {
    const { shares } = await ctx.api.listShares(parentId);
    rows = shares as ParentShareRow[];
  } catch {
    return out; // no acl.view on the parent — keep the default shares only
  }
  let groups: { id: string; groupPublicHex: string }[] | null = null;
  for (const s of rows) {
    const key = `${s.principalType}:${s.principalId}`;
    if (already.has(key)) continue;
    {
      let pub: string | null = null;
      if (s.principalType === "user") pub = (await ctx.api.getUser(s.principalId)).user.p256PublicHex;
      else if (s.principalType === "group") {
        // `group.view` n'est pas donné à tous les rôles : à défaut, les clés PUBLIQUES des équipes (tout membre).
        groups ??= (await ctx.api.listGroups(ctx.orgId).catch(() => ctx.api.groupKeys(ctx.orgId))).groups as {
          id: string;
          groupPublicHex: string;
        }[];
        pub = groups.find((g) => g.id === s.principalId)?.groupPublicHex ?? null;
      } else if (s.principalType === "org") pub = ctx.orgPublicHex || null;
      if (!pub) continue;
      requireKeyPin(s.principalType, s.principalId, pub);
      already.add(key);
      // Track where the grant ultimately comes from: revoking that ancestor
      // share (deep) must clean this row up too.
      out.push({
        principalType: s.principalType,
        principalId: s.principalId,
        roleId: s.roleId,
        wrappedKey: await wrapNodeKeyFor(nodeKey, pub),
        ...(s.principalType === "group" ? { groupPublicHex: pub } : {}),
        inheritedFrom: s.inheritedFrom ?? parentId,
      });
    }
  }
  return out;
}

/** All key shares for a new node: creator + org recovery + parent's principals. */
async function sharesForNewNode(ctx: OpsCtx, parentId: string | null, nodeKey: Uint8Array): Promise<KeyShareInput[]> {
  const shares = await defaultShares(ctx, nodeKey);
  if (parentId) {
    const already = new Set(shares.map((s) => `${s.principalType}:${s.principalId}`));
    shares.push(...(await inheritedShares(ctx, parentId, nodeKey, already)));
  }
  return shares;
}

/** Decrypt the names of a list of node metadata into displayable entries. */
export async function decryptEntries(ctx: OpsCtx, nodes: NodeMeta[]): Promise<DriveEntry[]> {
  const out: DriveEntry[] = [];
  for (const n of nodes) {
    let name = "(chiffré)";
    const key = await nodeKeyFrom(ctx, n.myWrappedKey);
    if (key) {
      try {
        name = await decryptName(key, n.nameEncrypted, n.nameNonce);
      } catch {
        /* keep placeholder */
      }
    }
    out.push({ ...n, name });
  }
  return out;
}

/** List and decrypt the children of a folder (or the org roots when null). */
export async function listFolder(ctx: OpsCtx, parentId: string | null, trashed = false): Promise<DriveEntry[]> {
  const { nodes } = await ctx.api.listChildren(ctx.orgId, parentId ?? undefined, trashed);
  return decryptEntries(ctx, nodes);
}

/** List and decrypt all trashed nodes of the org. */
export async function listTrash(ctx: OpsCtx): Promise<DriveEntry[]> {
  const { nodes } = await ctx.api.listTrash(ctx.orgId);
  return decryptEntries(ctx, nodes);
}

/** A search hit, with the ancestor chain (root → its immediate parent) needed
 *  to navigate straight to it — the same `{id, name}[]` shape as the
 *  browser's breadcrumb `path` state. */
export interface SearchHit extends DriveEntry {
  parentPath: { id: string; name: string }[];
}

/**
 * Recursive, CLIENT-SIDE search across the whole org tree: names are
 * end-to-end encrypted, so there is no server-side index to query — this
 * walks every folder from the root (breadth-first), decrypting names as it
 * goes, and returns the entries whose name matches `query`. Only the org's
 * live (non-trashed) content is walked, same scope as the folder view.
 *
 * `maxFolders` bounds how many folders get listed so a huge/deep org can't
 * hang the tab; a folder this caller can't decrypt/list (403, revoked ACL) is
 * skipped rather than aborting the whole search.
 */
export async function searchDriveTree(
  ctx: OpsCtx,
  query: string,
  opts: { maxFolders?: number; signal?: AbortSignal } = {},
): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const maxFolders = opts.maxFolders ?? 500;
  const hits: SearchHit[] = [];
  const queue: { id: string | null; parentPath: { id: string; name: string }[] }[] = [{ id: null, parentPath: [] }];
  let visited = 0;
  while (queue.length && visited < maxFolders) {
    if (opts.signal?.aborted) break;
    const { id, parentPath } = queue.shift()!;
    visited++;
    let entries: DriveEntry[];
    try {
      entries = await listFolder(ctx, id);
    } catch {
      continue; // dossier inaccessible (droits, ACL révoquée) — on l'ignore
    }
    for (const e of entries) {
      if (matchesQuery(e.name, q)) hits.push({ ...e, parentPath });
      if (e.kind === "folder") queue.push({ id: e.id, parentPath: [...parentPath, { id: e.id, name: e.name }] });
    }
  }
  return hits;
}

export async function createFolder(ctx: OpsCtx, parentId: string | null, name: string): Promise<NodeMeta> {
  ctx = await freshOrgContext(ctx);
  const nodeKey = generateNodeKey();
  const encName = await encryptName(nodeKey, name);
  const shares = await sharesForNewNode(ctx, parentId, nodeKey);
  const { node } = await ctx.api.createNode({
    orgId: ctx.orgId,
    parentId,
    kind: "folder",
    nameEncrypted: encName.nameEncrypted,
    nameNonce: encName.nameNonce,
    keyShares: shares,
    orgKeyEpoch: ctx.orgKeyEpoch,
  });
  return node;
}

/** Create an empty collaborative node (content lives as encrypted Yjs updates). */
export async function createCollabNode(
  ctx: OpsCtx,
  parentId: string | null,
  name: string,
  appKind: "collab-doc" | "collab-sheet" | "collab-slides",
): Promise<NodeMeta> {
  ctx = await freshOrgContext(ctx);
  const nodeKey = generateNodeKey();
  const encName = await encryptName(nodeKey, name);
  const shares = await sharesForNewNode(ctx, parentId, nodeKey);
  const { node } = await ctx.api.createNode({
    orgId: ctx.orgId,
    parentId,
    kind: "file",
    nameEncrypted: encName.nameEncrypted,
    nameNonce: encName.nameNonce,
    appKind,
    keyShares: shares,
    orgKeyEpoch: ctx.orgKeyEpoch,
  });
  return node;
}

export const createCollabDoc = (ctx: OpsCtx, parentId: string | null, name: string) =>
  createCollabNode(ctx, parentId, name, "collab-doc");
export const createCollabSheet = (ctx: OpsCtx, parentId: string | null, name: string) =>
  createCollabNode(ctx, parentId, name, "collab-sheet");
export const createCollabSlides = (ctx: OpsCtx, parentId: string | null, name: string) =>
  createCollabNode(ctx, parentId, name, "collab-slides");

export async function uploadFile(ctx: OpsCtx, parentId: string | null, file: File): Promise<NodeMeta> {
  ctx = await freshOrgContext(ctx);
  const nodeKey = generateNodeKey();
  const encName = await encryptName(nodeKey, file.name);
  const shares = await sharesForNewNode(ctx, parentId, nodeKey);
  const appKind = guessAppKind(file.name);
  const { node } = await ctx.api.createNode({
    orgId: ctx.orgId,
    parentId,
    kind: "file",
    nameEncrypted: encName.nameEncrypted,
    nameNonce: encName.nameNonce,
    ...(appKind ? { appKind } : {}),
    keyShares: shares,
    orgKeyEpoch: ctx.orgKeyEpoch,
  });
  const plaintext = new Uint8Array(await file.arrayBuffer());
  const enc = await encryptContent(nodeKey, plaintext);
  const { node: updated } = await ctx.api.putContent(node.id, enc.ciphertext, enc.nonceHex, node.keyEpoch ?? 1, null);
  return updated;
}

/** The Drive changed the file since it was opened (another save, a restore). */
export class DriveConflict extends Error {
  constructor(readonly modifiedAt: string) {
    super("Le fichier a été modifié dans le Drive depuis son ouverture.");
    this.name = "DriveConflict";
  }
}

/**
 * The file's new content, written as its next version (the server keeps the
 * earlier ones in the history). The node key is re-read first, so a save after
 * a key rotation encrypts with the current key. With `expectedModifiedAt`, a
 * file changed since then is refused (`DriveConflict`) unless `force`.
 */
export async function saveNewVersion(
  ctx: OpsCtx,
  nodeId: string,
  bytes: Uint8Array,
  opts: { expectedModifiedAt?: string; baseVersionId?: string | null; force?: boolean } = {},
): Promise<NodeMeta> {
  const { node, myWrappedKey } = await ctx.api.getNode(nodeId);
  if (!opts.force && opts.expectedModifiedAt && node.modifiedAt !== opts.expectedModifiedAt)
    throw new DriveConflict(node.modifiedAt);
  const key = await nodeKeyFrom(ctx, myWrappedKey);
  if (!key) throw new Error("Clé du nœud indisponible.");
  const enc = await encryptContent(key, bytes);
  try {
    const baseVersionId = opts.baseVersionId !== undefined ? opts.baseVersionId : (node.currentVersionId ?? null);
    const { node: updated } = await ctx.api.putContent(
      nodeId,
      enc.ciphertext,
      enc.nonceHex,
      node.keyEpoch ?? 1,
      baseVersionId,
    );
    return updated;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) throw new DriveConflict(node.modifiedAt);
    throw e;
  }
}

/** Is this Drive file a PDF (by its kind, else its name)? */
export const isPdfEntry = (e: { kind: string; appKind?: string | null; name: string }) =>
  e.kind === "file" && (e.appKind === "pdf" || /\.pdf$/i.test(e.name));

export async function renameNode(ctx: OpsCtx, entry: DriveEntry, newName: string): Promise<void> {
  const key = await nodeKeyFrom(ctx, entry.myWrappedKey);
  if (!key) throw new Error("Clé du nœud indisponible.");
  const enc = await encryptName(key, newName);
  await ctx.api.patchNode(entry.id, { nameEncrypted: enc.nameEncrypted, nameNonce: enc.nameNonce });
}

/**
 * Déchiffre un blob du nœud avec sa clé courante, puis — rotation interrompue avant le ré-chiffrement
 * de ce blob — avec la clé précédente (fente `prevKeyWrapped`, elle-même chiffrée sous la courante).
 */
export async function decryptNodeBlob(
  key: Uint8Array,
  entry: Pick<NodeMeta, "prevKeyWrapped" | "prevKeyNonce">,
  nonceHex: string,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  try {
    return await decryptContent(key, nonceHex, bytes);
  } catch (e) {
    if (!entry.prevKeyWrapped || !entry.prevKeyNonce) throw e;
    let prev: Uint8Array;
    try {
      prev = await decryptContent(key, entry.prevKeyNonce, fromHex(entry.prevKeyWrapped));
    } catch {
      throw e;
    }
    return await decryptContent(prev, nonceHex, bytes);
  }
}

export async function downloadFile(
  ctx: OpsCtx,
  entry: DriveEntry,
): Promise<{ bytes: Uint8Array; name: string } & ContentSnapshot> {
  const key = await nodeKeyFrom(ctx, entry.myWrappedKey);
  if (!key) throw new Error("Clé du nœud indisponible.");
  const { bytes, nonceHex, baseVersionId, keyEpoch } = await ctx.api.getContent(entry.id);
  const plain = await decryptNodeBlob(key, entry, nonceHex, bytes);
  return { bytes: plain, name: entry.name, baseVersionId, keyEpoch };
}

/**
 * Share a node with a principal: re-wrap its key + grant the role. For folders
 * this recurses over every decryptable descendant so the target can actually
 * OPEN the existing content (the ACL alone authorizes but cannot decrypt).
 */
async function shareNode(
  ctx: OpsCtx,
  entry: DriveEntry,
  principal: { type: PrincipalType; id: string; publicHex: string },
  roleId: string,
  inheritedFrom: string | null = null,
): Promise<void> {
  const key = await nodeKeyFrom(ctx, entry.myWrappedKey);
  if (!key) throw new Error("Impossible de partager : clé du nœud indisponible.");
  const wrappedKey = await wrapNodeKeyFor(key, principal.publicHex);
  await ctx.api.share(entry.id, {
    principalType: principal.type,
    principalId: principal.id,
    ...(principal.type === "group" ? { groupPublicHex: principal.publicHex } : {}),
    roleId,
    wrappedKey,
    inheritedFrom,
  });
  if (entry.kind === "folder") {
    // Descendant rows are marked as fanned out from the ROOT of this share
    // operation, so revoking that share (deep) cleans the whole subtree up.
    const root = inheritedFrom ?? entry.id;
    const children = await listFolder(ctx, entry.id);
    for (const child of children) {
      if (!child.myWrappedKey) continue; // can't re-wrap what we can't decrypt
      try {
        await shareNode(ctx, child, principal, roleId, root);
      } catch {
        /* best effort per descendant */
      }
    }
  }
}

/** Re-wrap a node's key to a target user and grant them a role (deep for folders). */
export async function shareWithUser(
  ctx: OpsCtx,
  entry: DriveEntry,
  target: PublicUser,
  roleId: string,
  confirmFirstUse?: (fp: FirstUseFingerprint) => Promise<boolean>,
): Promise<void> {
  // Personne jamais épinglée : confirmation de l'empreinte (annulable) avant d'emballer la clé.
  await requireKeyPinConfirmed("user", target.id, target.p256PublicHex, target.email, confirmFirstUse);
  await shareNode(ctx, entry, { type: "user", id: target.id, publicHex: target.p256PublicHex }, roleId);
}

/**
 * Create an external share link. The node key is wrapped to a fresh link
 * keypair; the link's PRIVATE key is the secret that lives in the URL fragment
 * (never sent to the server). Returns the lookup token + the secret to embed.
 */
export async function createShareLink(
  ctx: OpsCtx,
  entry: DriveEntry,
  roleId: string,
  opts: { expiresAt?: string; maxDownloads?: number; hasPassword?: boolean } = {},
): Promise<{ token: string; secret: string; publicHex: string }> {
  const key = await nodeKeyFrom(ctx, entry.myWrappedKey);
  if (!key) throw new Error("Clé du nœud indisponible.");
  const linkKp = await generateRecipientKeypair();
  const wrappedKey = await wrapNodeKeyFor(key, linkKp.publicHex);
  const { token } = await ctx.api.createLink(entry.id, {
    roleId,
    wrappedKey,
    ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
    ...(opts.maxDownloads ? { maxDownloads: opts.maxDownloads } : {}),
    ...(opts.hasPassword ? { hasPassword: true } : {}),
  });
  // Both the link private scalar and its public point travel in the URL
  // fragment (never sent to the server): the opener needs the pair to unwrap.
  return { token, secret: linkKp.privateHex, publicHex: linkKp.publicHex };
}

/** Download + decrypt a specific version's content of a node. */
export async function downloadVersion(
  ctx: OpsCtx,
  entry: DriveEntry,
  versionId: string,
): Promise<{ bytes: Uint8Array; name: string }> {
  const key = await nodeKeyFrom(ctx, entry.myWrappedKey);
  if (!key) throw new Error("Clé du nœud indisponible.");
  const { bytes, nonceHex } = await ctx.api.getVersionContent(entry.id, versionId);
  return { bytes: await decryptNodeBlob(key, entry, nonceHex, bytes), name: entry.name };
}

/** Resolve a public share link and decrypt its name (+ content if a file). */
export async function openSharedLink(
  api: DriveApi,
  token: string,
  linkPrivateHex: string,
  linkPublicHex: string,
): Promise<{
  name: string;
  kind: "folder" | "file";
  hasContent: boolean;
  download: () => Promise<{ bytes: Uint8Array; name: string }>;
}> {
  const kp = { privateHex: linkPrivateHex, publicHex: linkPublicHex };
  const { node, wrappedKey } = await api.resolveLink(token);
  const nodeKey = await unwrapNodeKey(wrappedKey, kp);
  const name = await decryptName(nodeKey, node.nameEncrypted, node.nameNonce);
  return {
    name,
    kind: node.kind,
    hasContent: node.hasContent,
    download: async () => {
      const { bytes, nonceHex } = await api.getLinkContent(token);
      return { bytes: await decryptContent(nodeKey, nonceHex, bytes), name };
    },
  };
}

// --- Signature à distance par lien (Approche A) ----------------------------

/**
 * Create a signature request BY LINK for an existing Drive node (mono-partie).
 * Like `createShareLink`, the node CEK is wrapped to a fresh link keypair whose
 * PRIVATE scalar rides in the URL fragment (never sent to the server), but it
 * also registers a sign-capable circuit server-side. The returned secret+public
 * are embedded as `#k=<secret>.<publicHex>`; the token as `?sign=<token>`.
 */
export interface SignPartyLink {
  index: number;
  label?: string;
  token: string;
  secret: string; // scalaire privé de la paire de lien (va dans le fragment #)
  publicHex: string;
  /** Server-issued `signature_request_parties.id` — reused verbatim as this
   *  party's `ParapheurParty.id` in the embedded circuit (see
   *  `alignCircuitWithRequest`), so a link can name its own row without the
   *  server ever knowing what a `ParapheurParty` is. */
  partyId: string;
}
export async function createSignRequestForNode(
  ctx: OpsCtx,
  entry: DriveEntry,
  roleId: string,
  parties: { label?: string }[],
  opts: { ordered?: boolean; expiresAt?: string; deadline?: string } = {},
): Promise<{ requestId: string; parties: SignPartyLink[] }> {
  const key = await nodeKeyFrom(ctx, entry.myWrappedKey);
  if (!key) throw new Error("Clé du nœud indisponible.");
  // Une paire de lien PAR partie : chaque token pointe une enveloppe différente
  // de la même CEK, et son scalaire privé voyage dans le fragment de SON URL.
  const kps = await Promise.all(parties.map(() => generateRecipientKeypair()));
  const wrapped = await Promise.all(kps.map((kp) => wrapNodeKeyFor(key, kp.publicHex)));
  const { requestId, parties: created } = await ctx.api.createSignRequest(entry.id, {
    roleId,
    ordered: opts.ordered ?? false,
    ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
    ...(opts.deadline ? { deadline: opts.deadline } : {}),
    parties: parties.map((p, i) => ({ ...(p.label ? { label: p.label } : {}), wrappedKey: wrapped[i]! })),
  });
  const links: SignPartyLink[] = created
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((c) => ({
      index: c.index,
      label: parties[c.index]?.label,
      token: c.token,
      secret: kps[c.index]!.privateHex,
      publicHex: kps[c.index]!.publicHex,
      partyId: c.partyId,
    }));
  return { requestId, parties: links };
}

/**
 * Best-effort: download, decrypt and parse an entry's CURRENT content as an
 * `EliumFile`, for parapheur-circuit reconciliation around a sign request.
 * Returns null for anything that isn't (right now, readably) a plain `.elium`
 * — no content yet, an undecryptable node key, or a body that itself needs a
 * password/keyfile/recipient key we don't have here — so callers fall back to
 * a sign request with no embedded circuit rather than failing outright.
 */
export async function loadEliumFile(
  ctx: OpsCtx,
  entry: DriveEntry,
): Promise<({ file: EliumFile; nodeKey: Uint8Array } & ContentSnapshot) | null> {
  if (!entry.hasContent) return null;
  if (typeof ctx.api.getNode === "function") {
    const { node, myWrappedKey } = await ctx.api.getNode(entry.id);
    entry = { ...entry, ...node, myWrappedKey };
  }
  const key = await nodeKeyFrom(ctx, entry.myWrappedKey);
  if (!key) return null;
  try {
    const { bytes, nonceHex, baseVersionId, keyEpoch } = await ctx.api.getContent(entry.id);
    const plaintext = await decryptNodeBlob(key, entry, nonceHex, bytes);
    const { file } = await readEliumPackage(plaintext, {});
    return { file, nodeKey: key, baseVersionId, keyEpoch: entry.keyEpoch ?? keyEpoch };
  } catch {
    return null;
  }
}

/**
 * Best-effort read of what the server's `signature_request_parties` already
 * knows for these party ids (status/signerFpr/signedAt — see
 * `KnownPartyProgress`). Failure here (network, permissions) must NOT break
 * the alignment itself: it just falls back to the pre-existing behaviour
 * (build/keep a "pending" entry) rather than reconciling — same as if the
 * caller never had this information.
 */
async function knownProgressFor(
  ctx: OpsCtx,
  entry: DriveEntry,
  partyIds: string[],
): Promise<(KnownPartyProgress | undefined)[]> {
  try {
    const { requests } = await ctx.api.getSignRequests(entry.id);
    const byId = new Map<string, SignParty>();
    for (const r of requests) for (const p of r.parties) byId.set(p.id, p);
    return partyIds.map((id) => {
      const p = byId.get(id);
      if (!p) return undefined;
      return { status: p.status, signerFpr: p.signerFpr, signedAt: p.signedAt };
    });
  } catch {
    return partyIds.map(() => undefined);
  }
}

/**
 * Embed/align the document's parapheur circuit with a just-created sign
 * request's parties (see `alignCircuitWithRequest`), then re-upload it
 * re-encrypted under the same node key. Best effort BY DESIGN — the sign
 * request already exists server-side regardless of whether this succeeds, so
 * callers should surface a soft warning on failure rather than undo the
 * request. `loaded` should be read as fresh as practical (right before this
 * call) since it's about to overwrite the node's content wholesale.
 *
 * Also reconciles against the server's CURRENT party statuses (best effort —
 * see `knownProgressFor`): this call can happen well after request creation
 * (a retried sync following an earlier failure, see
 * `reconcileCircuitForSignRequest`), by which point a remote signer may
 * already have used their link. Without this, (re)building the circuit would
 * blindly stamp that party "pending" again, permanently hiding an already
 * -successful cloud signature from the embedded circuit.
 */
export async function syncCircuitForSignRequest(
  ctx: OpsCtx,
  entry: DriveEntry,
  loaded: { file: EliumFile; nodeKey: Uint8Array } & Partial<ContentSnapshot>,
  parties: { partyId: string; label?: string }[],
): Promise<void> {
  const requestPartyIds = parties.map((p) => p.partyId);
  const known = await knownProgressFor(ctx, entry, requestPartyIds);
  const nf = alignCircuitWithRequest(
    loaded.file,
    requestPartyIds,
    parties.map((p) => p.label),
    known,
  );
  const bytes = await writeEliumPackage(nf, { carryForwardSeal: loaded.file.manifest.seal });
  const enc = await encryptContent(loaded.nodeKey, bytes);
  if (loaded.baseVersionId === undefined || loaded.keyEpoch === undefined)
    throw new Error("Version de base inconnue : rechargez le document avant de synchroniser le circuit.");
  await ctx.api.putContent(entry.id, enc.ciphertext, enc.nonceHex, loaded.keyEpoch, loaded.baseVersionId);
}

/** Bounded retry for transient failures (network blips) — a handful of
 *  attempts with a short delay, never an unbounded/silent retry loop. Once
 *  attempts are exhausted the last error is rethrown so the caller is FORCED
 *  to treat this as a real, actionable failure (see
 *  `reconcileCircuitForSignRequest` and `circuit-sync.ts`) instead of quietly
 *  treating "didn't work" the same as "nothing to do". */
async function withRetries<T>(fn: () => Promise<T>, attempts: number, delayMs: number): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

/**
 * Reliable entry point for the create-time circuit bridge: (re)loads the
 * CURRENT document and aligns/reconciles its embedded circuit with the sign
 * request's parties (see `syncCircuitForSignRequest`), retrying a bounded
 * number of times on transient failure instead of giving up on the first
 * network hiccup. Unlike the raw `syncCircuitForSignRequest`, this ALWAYS
 * throws on final failure — callers must not swallow that into silence (see
 * `SignRequestDialog.tsx`, which persists a visible "not yet synced" marker
 * via `circuit-sync.ts` until a retry succeeds).
 */
export async function reconcileCircuitForSignRequest(
  ctx: OpsCtx,
  entry: DriveEntry,
  parties: { partyId: string; label?: string }[],
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 3;
  const delayMs = opts.delayMs ?? 400;
  await withRetries(
    async () => {
      const loaded = await loadEliumFile(ctx, entry);
      if (!loaded) {
        throw new Error(
          "Document illisible pour synchroniser le circuit (mot de passe requis, ou contenu indisponible).",
        );
      }
      await syncCircuitForSignRequest(ctx, entry, loaded, parties);
    },
    attempts,
    delayMs,
  );
}

/**
 * Open a signature link (ANONYMOUS, no account): resolve + download and decrypt
 * the `.elium` bytes, keeping the node CEK so the signed artifact can be
 * re-encrypted and posted back under the same key (zero-knowledge preserved).
 */
export async function openSignLink(
  api: DriveApi,
  token: string,
  linkPrivateHex: string,
  linkPublicHex: string,
): Promise<
  {
    name: string;
    kind: "folder" | "file";
    hasContent: boolean;
    bytes: Uint8Array;
    nodeKey: Uint8Array;
  } & ContentSnapshot
> {
  const kp = { privateHex: linkPrivateHex, publicHex: linkPublicHex };
  const { node, wrappedKey } = await api.resolveLink(token);
  const nodeKey = await unwrapNodeKey(wrappedKey, kp);
  const name = await decryptName(nodeKey, node.nameEncrypted, node.nameNonce);
  let bytes: Uint8Array = new Uint8Array(0);
  let snapshot: ContentSnapshot = { baseVersionId: node.currentVersionId ?? null, keyEpoch: node.keyEpoch ?? 1 };
  if (node.kind === "file" && node.hasContent) {
    const { bytes: ct, nonceHex, ...base } = await api.getLinkContent(token);
    snapshot = base;
    bytes = await decryptContent(nodeKey, nonceHex, ct);
  }
  return { name, kind: node.kind, hasContent: node.hasContent, bytes, nodeKey, ...snapshot };
}

/** Message au signataire après rechargement automatique (le document a changé depuis l’ouverture du lien). */
export const STALE_SIGN_NOTICE =
  "Le document a été modifié ; la dernière version a été rechargée, vérifiez-la avant de signer.";

/** 409 du serveur : la version/clé de base envoyée n’est plus la version courante du fichier. */
export function isStaleContentError(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409;
}

/**
 * Re-encrypt a signed `.elium` artifact under the node CEK and post it back
 * through the public sign route (token-sealed, anonymous). `signerFprHex` is the
 * signer's Ed25519 key fingerprint (attribution côté émetteur), never a private key.
 */
export async function submitSignedElium(
  api: DriveApi,
  token: string,
  nodeKey: Uint8Array,
  signedBytes: Uint8Array,
  signerFprHex?: string,
  snapshot?: ContentSnapshot,
): Promise<void> {
  if (!snapshot) throw new Error("Rechargez le lien pour obtenir sa version de base.");
  const enc = await encryptContent(nodeKey, signedBytes);
  await api.submitSignature(
    token,
    enc.ciphertext,
    enc.nonceHex,
    signerFprHex,
    snapshot.baseVersionId,
    snapshot.keyEpoch,
  );
}

// --- Teams / groups (cryptographic principals) -----------------------------

/** Create a team: generate its keypair and wrap the private key to every member (incl. creator). */
export async function createTeam(
  ctx: OpsCtx,
  name: string,
  description: string,
  color: string,
  members: PublicUser[],
): Promise<void> {
  const kp = await generateRecipientKeypair();
  const priv = fromHex(kp.privateHex);
  const byId = new Map<string, string>(); // userId -> p256 public hex
  byId.set(ctx.userId, ctx.keys.recipient.publicHex);
  for (const m of members) byId.set(m.id, m.p256PublicHex);
  const memberInputs: { userId: string; wrappedGroupPrivate: WrappedKey; isManager?: boolean }[] = [];
  for (const [userId, pub] of byId) {
    requireKeyPin("user", userId, pub);
    memberInputs.push({
      userId,
      wrappedGroupPrivate: await wrapNodeKeyFor(priv, pub),
      isManager: userId === ctx.userId,
    });
  }
  await ctx.api.createGroup(ctx.orgId, {
    name,
    description,
    color,
    groupPublicHex: kp.publicHex,
    members: memberInputs,
  });
}

/** Add a member to a team: unwrap the team key locally, re-wrap it to the new member. */
export async function addTeamMember(
  ctx: OpsCtx,
  groupId: string,
  myWrappedGroupPrivate: WrappedKey,
  target: PublicUser,
  isManager = false,
  confirmFirstUse?: (fp: FirstUseFingerprint) => Promise<boolean>,
): Promise<void> {
  const priv = await unwrapNodeKey(myWrappedGroupPrivate, ctx.keys.recipient);
  const { p256 } = await import("@noble/curves/nist.js");
  const expectedGroupPublicHex = toHex(p256.getPublicKey(priv, false));
  requireKeyPin("group", groupId, expectedGroupPublicHex);
  await requireKeyPinConfirmed("user", target.id, target.p256PublicHex, target.email, confirmFirstUse);
  const wrapped = await wrapNodeKeyFor(priv, target.p256PublicHex);
  await ctx.api.addGroupMember(ctx.orgId, groupId, {
    userId: target.id,
    wrappedGroupPrivate: wrapped,
    isManager,
    expectedGroupPublicHex,
  });
}

/** Rotate the group key atomically, then replace every exposed content key.
 * The server keeps unfinished nodes write-blocked, so interruption is safe. */
export async function rotateTeamKey(ctx: OpsCtx, groupId: string, removeUserId?: string): Promise<string[]> {
  const [details, snapshot] = await Promise.all([
    ctx.api.getGroup(ctx.orgId, groupId),
    ctx.api.getGroupRotationNodes(ctx.orgId, groupId),
  ]);
  if (!details.myWrappedGroupPrivate) throw new Error("La clé de cette équipe est requise pour renouveler ses accès.");
  const oldPrivate = await unwrapNodeKey(details.myWrappedGroupPrivate, ctx.keys.recipient);
  const { p256 } = await import("@noble/curves/nist.js");
  const oldPublic = toHex(p256.getPublicKey(oldPrivate, false));
  if (oldPublic !== snapshot.groupPublicHex) throw new Error("La clé d'équipe a changé. Rechargez avant de continuer.");
  requireKeyPin("group", groupId, oldPublic);
  const remaining = (details.members as { userId: string; p256PublicHex: string; email?: string }[]).filter(
    (m) => m.userId !== removeUserId,
  );
  if (!remaining.length) throw new Error("Une équipe doit garder au moins un membre. Supprimez plutôt l'équipe.");
  if (removeUserId && !details.members.some((m) => (m as { userId: string }).userId === removeUserId))
    throw new Error("Ce membre a déjà été retiré.");
  const next = await generateRecipientKeypair();
  const members = [];
  for (const member of remaining) {
    requireKeyPin("user", member.userId, member.p256PublicHex, member.email);
    members.push({
      userId: member.userId,
      wrappedGroupPrivate: await wrapNodeKeyFor(fromHex(next.privateHex), member.p256PublicHex),
    });
  }
  const nodeKeys = [];
  for (const item of snapshot.nodes) {
    const key = await unwrapNodeKey(item.wrappedKey, { privateHex: toHex(oldPrivate), publicHex: oldPublic });
    nodeKeys.push({
      nodeId: item.nodeId,
      keyEpoch: item.keyEpoch,
      wrappedKey: await wrapNodeKeyFor(key, next.publicHex),
    });
  }
  const body = { expectedGroupPublicHex: oldPublic, groupPublicHex: next.publicHex, members, nodeKeys };
  const result = removeUserId
    ? await ctx.api.removeGroupMember(ctx.orgId, groupId, removeUserId, body)
    : await ctx.api.rotateGroup(ctx.orgId, groupId, body);
  pinKey("group", groupId, next.publicHex);
  teamKeyCache.delete(ctx.keys);
  return finishRequiredRotations(ctx, result.rotationRequiredNodeIds);
}

export async function finishRequiredRotations(ctx: OpsCtx, ids: string[]): Promise<string[]> {
  const { repairInterruptedRotation } = await import("./rotate");
  const pending: string[] = [];
  for (const id of new Set(ids)) {
    try {
      const { node, myWrappedKey } = await ctx.api.getNode(id);
      const key = await nodeKeyFrom(ctx, myWrappedKey);
      if (!key) throw new Error("Clé indisponible.");
      const name = await decryptName(key, node.nameEncrypted, node.nameNonce);
      const result = await repairInterruptedRotation(ctx, { ...node, myWrappedKey, name });
      if (result.remaining) pending.push(id);
    } catch {
      pending.push(id);
    }
  }
  return pending;
}

/** Share a node with a whole team (deep for folders). */
export async function shareWithGroup(
  ctx: OpsCtx,
  entry: DriveEntry,
  groupId: string,
  groupPublicHex: string,
  roleId: string,
): Promise<void> {
  requireKeyPin("group", groupId, groupPublicHex);
  await shareNode(ctx, entry, { type: "group", id: groupId, publicHex: groupPublicHex }, roleId);
}

export function guessAppKind(filename: string): string | undefined {
  const lower = filename.toLowerCase();
  const ext = lower.split(".").pop() ?? "";
  // Un visuel Studio/Retouche voyage comme un `.elium` ordinaire, mais son extension double permet de le retrouver.
  if (lower.endsWith(".visuel.elium")) return "visual";
  if (["elium"].includes(ext)) return "elium";
  if (["doc", "docx", "odt", "txt", "md"].includes(ext)) return "doc";
  if (["xls", "xlsx", "csv", "ods"].includes(ext)) return "sheet";
  if (["ppt", "pptx", "odp"].includes(ext)) return "slides";
  if (ext === "pdf") return "pdf";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "tif", "tiff", "bmp"].includes(ext)) return "image";
  return undefined;
}

export function triggerDownload(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes as unknown as BlobPart], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
