import { Hono } from 'hono';
import { z } from 'zod';
import { and, asc, desc, eq, gt, inArray, lt, or, sql } from 'drizzle-orm';
import { db, isDbAvailable, noteDbFailure } from '../database/db.js';
import { chapters, comments, commentAttachments, commentHistory, commentModLog, commentVotes, novels, users } from '../database/schema.js';
import { NOVELS_STORE } from './novels.js';
import { requireAuth, optionalAuth } from '../middleware/auth.js';
import { getCaller } from '../middleware/ownership.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { getEnv } from '../config/env.js';
import { parseProfileDecorations, stripGatedCustoms, isEmptyDecorations, type ProfileDecorations } from '../domain/profileDecorations.js';
import { effectiveReadingPlan } from '../features/readingSync/freeStore.js';
import {
  buildCommentAttachmentKey, dailyAttachmentQuota, maxBytesFor, toApiAttachment, utcDayStart,
  validateAttachmentCombo, validatePresignInput, type ApiAttachment,
} from '../domain/commentAttachments.js';
import { deleteObjectKey, presignPutObjectUrl, publicUrlForKey, putObjectKey } from '../storage/objectStore.js';

export type { ApiAttachment } from '../domain/commentAttachments.js';

// Native comments for app-native novels only (sourceId 'internal:published').
// Site sources (site:*) keep the extension path; see docs/COMMENTS_NATIVE_PLAN.md.

export const commentsNovelsRouter = new Hono();
export const commentsRouter = new Hono();
export const adminCommentsRouter = new Hono();

export const MAX_DEPTH = 20;
const EDIT_WINDOW_MS = 15 * 60_000;
const MAX_EDITS = 5;
const POST_COOLDOWN_S = 30;
const OWNER_COOLDOWN_S = 10;
const DAILY_CAP = 100;
const REPORTS_TO_PENDING = 3;

// ---------- pure helpers (unit-tested) ----------

export function normalizeBody(input: string): string {
  return input
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** cyrb53 hex (sync, Workers-safe) — duplicate detection, not security. */
export function bodyHashHex(normalized: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

export function shouldHoldForModeration(body: string): boolean {
  const links = (body.match(/https?:\/\//g) || []).length;
  if (links >= 2) return true;
  if (body.length > 1000 && links >= 1) return true;
  if (/(.)\1{19,}/.test(body)) return true;
  return false;
}

export interface RootsCursor { t: number; i: number; s?: number }

function base64UrlEncodeText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecodeToText(raw: string): string {
  let s = raw.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4;
  if (pad === 1) throw new Error('bad length');
  if (pad) s += '='.repeat(4 - pad);
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeCursor(c: RootsCursor): string {
  return base64UrlEncodeText(JSON.stringify(c));
}

export function decodeCursor(raw: string): RootsCursor | null {
  try {
    const parsed = JSON.parse(base64UrlDecodeToText(raw));
    if (typeof parsed?.t !== 'number' || typeof parsed?.i !== 'number') return null;
    if (parsed.s !== undefined && typeof parsed.s !== 'number') return null;
    return parsed as RootsCursor;
  } catch {
    return null;
  }
}

/** Accept `123` or `app_123`; anything else -> null. Single-strip only. */
export function parseCommentId(raw: unknown): number | null {
  const s = String(raw ?? '').trim();
  const stripped = s.startsWith('app_') ? s.slice(4) : s;
  if (!/^[1-9]\d*$/.test(stripped)) return null;
  const n = Number(stripped);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n;
}

/** Reply scope: explicit value wins; omitted inherits the parent chapter; else novel-level null. */
export function resolveEffectiveChapter(explicit: number | undefined, parentChapter: number | null | undefined): number | null { return explicit ?? parentChapter ?? null; }

// ---------- validation ----------

const createCommentSchema = z
  .object({
    body: z.string().transform((s) => normalizeBody(s)).pipe(z.string().max(2000, { message: 'التعليق طويل جداً' })).optional().default(''),
    chapterNumber: z.number().int().min(1).optional(),
    parentId: z.number().int().min(1).nullable().optional(),
    attachmentIds: z.array(z.string().uuid()).max(4).refine((ids) => new Set(ids).size === ids.length, { message: 'معرفات مرفقات مكررة' }).optional().default([]),
    clientId: z.string().trim().min(8).max(64).optional(),
  })
  .strict()
  .refine((v) => v.body.length > 0 || v.attachmentIds.length > 0, { message: 'نص التعليق مطلوب', path: ['body'] });

const presignSchema = z.object({
  kind: z.enum(['image', 'audio']),
  mimeType: z.string().min(1).max(64),
  sizeBytes: z.number().int().positive(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  durationMs: z.number().int().positive().nullable().optional(),
}).strict();

const uniqueUuidIds = z.array(z.string().uuid()).max(10)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'معرفات مرفقات مكررة' });

const editCommentSchema = z.object({
  body: z.string().transform((s) => normalizeBody(s)).pipe(z.string().max(2000, { message: 'التعليق طويل جداً' })).optional(),
  removeAttachmentIds: uniqueUuidIds.optional().default([]),
  addAttachmentIds: uniqueUuidIds.optional().default([]),
}).strict();
const voteSchema = z.object({ value: z.union([z.literal(1), z.literal(-1), z.literal(0)]) }).strict();
const modActionSchema = z.object({ reason: z.string().trim().max(500).optional() }).strict();

const listQuerySchema = z.object({
  chapter: z.coerce.number().int().min(1).optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  sort: z.enum(['new', 'top']).default('new'),
  status: z.enum(['visible', 'pending', 'hidden', 'deleted']).optional(),
});

// ---------- shared shapes ----------

export type CommentRow = typeof comments.$inferSelect;

/**
 * The author block carried on every comment row.
 *
 * `username` / `bannerUrl` / `createdAt` are the commenter's card fields the
 * commenter-profile sheet would otherwise have to wait a second round trip to
 * learn. They ride along because `buildAuthorLookup` already selects the whole
 * `users` row for the name and avatar, so carrying them is projection only —
 * no extra query, no extra column fetched, no extra request on the client.
 *
 * They are OPTIONAL: a source that cannot supply them (deleted author, memory
 * fallback, an older payload) omits the key rather than sending null, and the
 * client falls back to the comment's own author data.
 */
export interface ApiAuthor {
  id: string;
  name: string;
  avatarUrl?: string;
  username?: string;
  bannerUrl?: string;
  /** ISO join date, the raw `users.created_at`. */
  createdAt?: string;
  /**
   * The author's chosen decorations. The thread draws the avatar frame from
   * this; the commenter-profile sheet already had them from its own fetch, but
   * the comment row did not, so a frame was invisible until the card opened.
   * Omitted when the author chose none.
   */
  decorations?: ProfileDecorations;
}

/** What the batched author lookup caches per commenter. */
export type AuthorCard = {
  name: string;
  avatarUrl?: string;
  username?: string;
  bannerUrl?: string;
  createdAt?: string;
  decorations?: ProfileDecorations;
};

export function toApi(row: CommentRow, author: ApiAuthor, myVote: 1 | -1 | 0, attachments: ApiAttachment[] = []) {
  return {
    id: `app_${row.id}`,
    novelId: row.novelId,
    parentId: row.parentId != null ? `app_${row.parentId}` : null,
    rootId: row.rootId != null ? `app_${row.rootId}` : null,
    chapterNumber: row.chapterNumber,
    author,
    body: row.status === 'deleted' ? '[محذوف]' : row.body,
    attachments: row.status === 'deleted' ? [] : attachments,
    likes: row.likesCount ?? 0,
    repliesCount: row.repliesCount ?? 0,
    myVote,
    isEdited: row.editedAt != null || (row.editCount ?? 0) > 0,
    editCount: row.editCount ?? 0,
    status: row.status === 'deleted' ? 'deleted' : row.status === 'pending' ? 'pending' : 'visible',
    createdAt: (row.createdAt as Date)?.toISOString?.() ?? new Date().toISOString(),
    updatedAt: (row.updatedAt as Date)?.toISOString?.() ?? new Date().toISOString(),
  };
}

/** ISO-8601 or null. Keeps a malformed clock from reaching the client as junk. */
function toIsoStamp(value: unknown): string | undefined {
  if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && value) {
    const d = new Date(value);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  return undefined;
}

/**
 * Project one cached author card onto the wire block.
 *
 * Spread-then-omit: an empty value DROPS its key instead of sending null. The
 * client treats absent and null the same way, and omitting keeps the payload
 * small for the overwhelmingly common commenter who set neither a handle nor a
 * banner. Exported as a pure helper so the wire shape is testable without a
 * database, matching the other pure helpers in this file.
 */
export function toApiAuthor(id: string, card: AuthorCard | undefined): ApiAuthor {
  if (!card) return { id, name: 'مستخدم' };
  const { name, avatarUrl, username, bannerUrl, createdAt, decorations } = card;
  return {
    id,
    name,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(username ? { username } : {}),
    ...(bannerUrl ? { bannerUrl } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(decorations && !isEmptyDecorations(decorations) ? { decorations } : {}),
  };
}

function authorOf(userId: string | null, lookup: Map<string, AuthorCard>): ApiAuthor {
  if (!userId) return { id: 'deleted', name: 'مستخدم محذوف' };
  return toApiAuthor(userId, lookup.get(userId));
}

/**
 * Single author batch for every DB read path. Live reads off users table.
 *
 * The projection carries the profile-card fields the commenter sheet needs. The
 * `db.select()` below has always read the WHOLE users row (it is a single
 * unfiltered select keyed by the id list), so username/banner/createdAt were
 * already in memory and discarded. Widening the map is therefore free: same
 * query, same rows, same indexes.
 */
export async function buildAuthorLookup(userIds: string[]): Promise<Map<string, AuthorCard>> {
  const lookup = new Map<string, AuthorCard>();
  const uniq = [...new Set(userIds.filter(Boolean))];
  if (!uniq.length) return lookup;
  const urows = await db.select().from(users).where(inArray(users.id, uniq));
  for (const u of urows) {
    const dec = stripGatedCustoms(
      parseProfileDecorations(u.profileDecorations),
      effectiveReadingPlan(u, Date.now()) === 'pro',
    );
    lookup.set(u.id, {
      name: u.displayName || u.username || 'مستخدم',
      avatarUrl: u.avatarUrl ?? undefined,
      username: u.username ?? undefined,
      bannerUrl: u.bannerUrl ?? undefined,
      createdAt: toIsoStamp(u.createdAt),
      decorations: !dec || isEmptyDecorations(dec) ? undefined : dec,
    });
  }
  return lookup;
}

/** Run middlewares only in closed (prod) mode; open LAN keeps legacy behavior. */
function prodGuard(...mws: Array<(c: any, next: any) => unknown>) {
  return async (c: any, next: any) => {
    if (getEnv().syncOpen) {
      await next();
      return;
    }
    const dispatch = async (idx: number): Promise<Response | void> => {
      if (idx < mws.length) {
        const res = await mws[idx](c, () => dispatch(idx + 1));
        if (res instanceof Response) {
          c.res = res;
          return res;
        }
        return;
      }
      await next();
    };
    const res = await dispatch(0);
    if (res instanceof Response) return res;
  };
}

// ---------- memory fallback (dev / no DB) ----------

interface MemComment {
  id: number; novelId: string; chapterNumber: number | null;
  userId: string | null; userName: string; avatarUrl?: string;
  parentId: number | null; rootId: number | null; depth: number;
  body: string; bodyHash: string; clientId?: string | null; status: string;
  likesCount: number; repliesCount: number; reportsCount: number; editCount: number;
  createdAt: string; updatedAt: string; editedAt: string | null; deletedAt: string | null;
}

const MEM = new Map<number, MemComment>();
const MEM_VOTES = new Map<string, number>(); // `${commentId}:${userId}` -> value
let MEM_SEQ = 1;

interface MemAttachment {
  id: string; userId: string; commentId: number | null;
  kind: string; mimeType: string; r2Key: string; publicUrl: string;
  sizeBytes: number; width: number | null; height: number | null; durationMs: number | null;
  createdAt: string;
}

const MEM_ATTACHMENTS = new Map<string, MemAttachment>();

interface MemHistory {
  id: number; commentId: number; actorUserId: string | null; action: string;
  previousBody: string | null; newBody: string | null;
  mediaKind: string | null; mediaCount: number; createdAt: string;
}

const MEM_HISTORY: MemHistory[] = [];
let MEM_HISTORY_SEQ = 1;

interface HistoryEvent {
  action: string;
  previousBody?: string | null;
  newBody?: string | null;
  mediaKind?: string | null;
  mediaCount?: number;
}

function historyActorId(writer: { userId: string }): string | null {
  return writer.userId === 'local-dev' ? null : writer.userId;
}

function memRecordHistory(commentId: number, actorUserId: string | null, events: HistoryEvent[]): void {
  for (const e of events) {
    MEM_HISTORY.push({
      id: MEM_HISTORY_SEQ++, commentId, actorUserId, action: e.action,
      previousBody: e.previousBody ?? null, newBody: e.newBody ?? null,
      mediaKind: e.mediaKind ?? null, mediaCount: e.mediaCount ?? 0,
      createdAt: new Date().toISOString(),
    });
  }
}

function toApiHistoryRow(r: {
  id: number | bigint; action: string; previousBody: string | null; newBody: string | null;
  mediaKind: string | null; mediaCount: number; createdAt: unknown;
}) {
  const d = r.createdAt instanceof Date ? r.createdAt : new Date(String(r.createdAt));
  return {
    id: Number(r.id), action: r.action,
    previousBody: r.previousBody ?? null, newBody: r.newBody ?? null,
    mediaKind: r.mediaKind ?? null, mediaCount: r.mediaCount ?? 0,
    createdAt: isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString(),
  };
}

function buildEditHistoryEvents(
  previousBody: string, newBody: string,
  removedKinds: string[], addedKinds: string[],
): HistoryEvent[] {
  const events: HistoryEvent[] = [];
  if (newBody !== previousBody) {
    events.push({ action: 'text_edited', previousBody, newBody });
  }
  const removedImages = removedKinds.filter((k) => k === 'image').length;
  const removedAudio = removedKinds.filter((k) => k === 'audio').length;
  const addedImages = addedKinds.filter((k) => k === 'image').length;
  const addedAudio = addedKinds.filter((k) => k === 'audio').length;
  if (removedImages > 0) events.push({ action: 'image_removed', mediaKind: 'image', mediaCount: removedImages });
  if (removedAudio > 0) events.push({ action: 'audio_removed', mediaKind: 'audio', mediaCount: removedAudio });
  if (addedImages > 0) events.push({ action: 'image_added', mediaKind: 'image', mediaCount: addedImages });
  if (addedAudio > 0) events.push({ action: 'audio_added', mediaKind: 'audio', mediaCount: addedAudio });
  return events;
}

async function recordHistoryDb(commentId: number, actorUserId: string | null, events: HistoryEvent[]): Promise<void> {
  for (const e of events) {
    await db.insert(commentHistory).values({
      commentId, actorUserId, action: e.action,
      previousBody: e.previousBody ?? null, newBody: e.newBody ?? null,
      mediaKind: e.mediaKind ?? null, mediaCount: e.mediaCount ?? 0,
    });
  }
}

async function purgeCommentDb(id: number, actorUserId: string | null, row: Pick<CommentRow, 'parentId' | 'rootId'>): Promise<void> {
  await recordHistoryDb(id, actorUserId, [{ action: 'comment_deleted' }]);
  await db.delete(commentVotes).where(eq(commentVotes.commentId, id));
  await cleanupAttachmentsForComment(id);
  const now = new Date();
  await db.update(comments).set({
    body: '', bodyHash: '', likesCount: 0, status: 'deleted', deletedAt: now, updatedAt: now,
  }).where(eq(comments.id, id));
  const pids = [row.parentId, row.rootId].filter((x): x is number => x != null);
  for (const pid of [...new Set(pids)]) {
    await db.update(comments).set({
      repliesCount: sql`GREATEST(0, ${comments.repliesCount} - 1)`,
      updatedAt: new Date(),
    }).where(eq(comments.id, pid));
  }
}

async function purgeCommentMem(m: MemComment, actorUserId: string | null): Promise<void> {
  memRecordHistory(m.id, actorUserId, [{ action: 'comment_deleted' }]);
  for (const key of [...MEM_VOTES.keys()]) {
    if (key.startsWith(`${m.id}:`)) MEM_VOTES.delete(key);
  }
  await cleanupAttachmentsForComment(m.id);
  const now = new Date().toISOString();
  m.body = ''; m.bodyHash = ''; m.likesCount = 0;
  m.status = 'deleted'; m.deletedAt = now; m.updatedAt = now;
  const bump = (pid: number | null) => {
    if (pid == null) return;
    const p = MEM.get(pid);
    if (p) p.repliesCount = Math.max(0, p.repliesCount - 1);
  };
  bump(m.parentId);
  if (m.rootId !== m.parentId) bump(m.rootId);
}

function memAttachmentsFor(commentId: number | null): ApiAttachment[] {
  if (commentId == null) return [];
  return [...MEM_ATTACHMENTS.values()]
    .filter((a) => a.commentId === commentId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((a) => toApiAttachment(a));
}

async function fetchAttachmentsFor(commentIds: number[]): Promise<Map<number, ApiAttachment[]>> {
  const out = new Map<number, ApiAttachment[]>();
  for (const id of commentIds) out.set(id, memAttachmentsFor(id));
  const unique = [...new Set(commentIds)];
  if (!unique.length || !isDbAvailable()) return out;
  try {
    const rows = await db.select().from(commentAttachments)
      .where(inArray(commentAttachments.commentId, unique))
      .orderBy(asc(commentAttachments.createdAt), asc(commentAttachments.id));
    for (const r of rows) {
      const list = out.get(r.commentId as number) ?? [];
      if (!list.some((a) => a.id === r.id)) list.push(toApiAttachment(r));
      out.set(r.commentId as number, list);
    }
  } catch (err) {
    console.error('[comments] attachments lookup failed', err);
    noteDbFailure();
  }
  return out;
}

async function cleanupAttachmentsForComment(commentId: number): Promise<void> {
  const mem = [...MEM_ATTACHMENTS.values()].filter((a) => a.commentId === commentId);
  for (const a of mem) {
    await deleteObjectKey(a.r2Key).catch((err) => console.error('[comments] attachment object delete failed', err));
    MEM_ATTACHMENTS.delete(a.id);
  }
  if (!isDbAvailable()) return;
  try {
    const rows = await db.select().from(commentAttachments).where(eq(commentAttachments.commentId, commentId));
    for (const r of rows) {
      await deleteObjectKey(r.r2Key).catch((err) => console.error('[comments] attachment object delete failed', err));
    }
    if (rows.length) await db.delete(commentAttachments).where(eq(commentAttachments.commentId, commentId));
  } catch (err) {
    console.error('[comments] attachment cleanup failed', err);
    noteDbFailure();
  }
}

function memList(novelId: string, chapter: number | undefined, visibleOnly: boolean): MemComment[] {
  return [...MEM.values()].filter((m) => {
    if (m.novelId !== novelId) return false;
    if (chapter !== undefined ? m.chapterNumber !== chapter : m.chapterNumber !== null) return false;
    if (visibleOnly && m.status !== 'visible') return false;
    return true;
  });
}

function memToApi(m: MemComment, myVote: 1 | -1 | 0) {
  return {
    id: `app_${m.id}`, novelId: m.novelId,
    parentId: m.parentId != null ? `app_${m.parentId}` : null,
    rootId: m.rootId != null ? `app_${m.rootId}` : null,
    chapterNumber: m.chapterNumber,
    // Dev fixtures carry no banner/handle/join date; the keys are simply absent,
    // exactly as the DB path emits them for a commenter who has none. The client
    // must not be able to tell the two apart.
    author: { id: m.userId ?? 'anon', name: m.userName, ...(m.avatarUrl ? { avatarUrl: m.avatarUrl } : {}) },
    body: m.status === 'deleted' ? '[محذوف]' : m.body,
    attachments: m.status === 'deleted' ? [] : memAttachmentsFor(m.id),
    likes: m.likesCount, repliesCount: m.repliesCount, myVote,
    isEdited: m.editedAt != null || m.editCount > 0,
    editCount: m.editCount,
    status: m.status === 'deleted' ? 'deleted' : m.status === 'pending' ? 'pending' : 'visible',
    createdAt: m.createdAt, updatedAt: m.updatedAt,
  };
}

// ---------- shared guards ----------

async function resolveWriter(c: any): Promise<{ userId: string; userName: string; avatarUrl?: string; isAdmin: boolean; cooldownS: number; plan: 'free' | 'pro' } | { error: Response }> {
  if (getEnv().syncOpen) {
    return { userId: 'local-dev', userName: 'مستخدم محلي', isAdmin: true, cooldownS: 0, plan: 'free' };
  }
  const caller = await getCaller(c);
  if (!caller.row) return { error: c.json({ success: false, code: 'unauthorized', error: 'غير مصرح: مطلوب تسجيل الدخول' }, 401) };
  c.set('caller', caller);
  return {
    userId: caller.row.id,
    userName: caller.row.displayName || caller.row.username || 'مستخدم',
    avatarUrl: caller.row.avatarUrl ?? undefined,
    isAdmin: caller.isAdmin,
    cooldownS: caller.isAdmin ? OWNER_COOLDOWN_S : POST_COOLDOWN_S,
    plan: effectiveReadingPlan(caller.row, Date.now()),
  };
}

type RateAndDupResult = { wait: number; duplicate: boolean };
/** Single query fetching recent rows for both cooldown and duplicate checks, with 24h cap in parallel. */
async function checkCooldownAndDuplicate(
  userId: string,
  cooldownS: number,
  hash: string,
  novelId: string,
  checkDup: boolean,
): Promise<RateAndDupResult> {
  if (isDbAvailable()) {
    try {
      const recentPromise = userId === 'local-dev'
        ? (checkDup
            ? db
                .select({ createdAt: comments.createdAt, bodyHash: comments.bodyHash })
                .from(comments)
                .where(eq(comments.novelId, novelId))
                .orderBy(desc(comments.createdAt))
                .limit(3)
            : Promise.resolve([]))
        : db
            .select({ createdAt: comments.createdAt, bodyHash: comments.bodyHash })
            .from(comments)
            .where(eq(comments.userId, userId))
            .orderBy(desc(comments.createdAt))
            .limit(3);
      const dayAgo = new Date(Date.now() - 24 * 3600_000);
      const capPromise = cooldownS > 0 && userId !== 'local-dev'
        ? db
            .select({ n: sql<number>`count(*)::int` })
            .from(comments)
            .where(and(eq(comments.userId, userId), sql`${comments.createdAt} > ${dayAgo}`))
        : Promise.resolve([{ n: 0 }]);

      const [rows, capRows] = await Promise.all([recentPromise, capPromise]);
      const duplicate = checkDup && rows.some((r) => r.bodyHash === hash);
      if (cooldownS > 0 && userId !== 'local-dev' && rows.length > 0) {
        const last = new Date(rows[0].createdAt as unknown as string).getTime();
        const wait = Math.ceil(cooldownS - (Date.now() - last) / 1000);
        if (wait > 0) return { wait, duplicate };
        if (Number(capRows[0]?.n ?? 0) >= DAILY_CAP) return { wait: 3600, duplicate };
      }
      return { wait: 0, duplicate };
    } catch (err) {
      console.error('[comments] cooldown/dup check failed', err);
      noteDbFailure();
    }
  }
  const pool = [...MEM.values()].filter((m) => m.novelId === novelId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const mine = userId === 'local-dev' ? pool : pool.filter((m) => m.userId === userId);
  const wait = cooldownS > 0 && mine.length > 0
    ? Math.max(0, Math.ceil(cooldownS - (Date.now() - new Date(mine[0].createdAt).getTime()) / 1000))
    : 0;
  const dupPool = (userId === 'local-dev' ? pool : mine).slice(0, 3);
  const duplicate = checkDup && dupPool.some((m) => m.bodyHash === hash);
  return { wait, duplicate };
}

function isClientIdUniqueViolation(err: unknown): boolean {
  const e = err as { cause?: { code?: string; constraint_name?: string; constraint?: string; message?: string }; code?: string; constraint_name?: string; constraint?: string; message?: string };
  const cause = e?.cause ?? e;
  if (String(cause?.code ?? e?.code) !== '23505') return false;
  const constraint = String(cause?.constraint_name ?? cause?.constraint ?? e?.constraint_name ?? e?.constraint ?? '');
  if (constraint) return constraint === 'comments_user_client_id_uq';
  const msg = String(cause?.message ?? e?.message ?? '');
  return !msg || msg.includes('comments_user_client_id_uq');
}

type NovelState = 'open' | 'closed' | 'missing' | 'unknown';
/** Single query returning whether the novel exists and has comments enabled. */
async function novelState(novelId: string): Promise<NovelState> {
  if (isDbAvailable()) {
    try {
      const rows = await db
        .select({ open: novels.commentsEnabled })
        .from(novels)
        .where(eq(novels.id, novelId))
        .limit(1);
      if (!rows[0]) return 'missing';
      return rows[0].open === false ? 'closed' : 'open';
    } catch (err) {
      console.error('[comments] novel lookup failed', err);
      noteDbFailure();
      return 'unknown';
    }
  }
  const mem = NOVELS_STORE.get(novelId);
  return mem && (mem as { commentsEnabled?: boolean }).commentsEnabled === false ? 'closed' : 'open';
}

type NovelCheck = 'exists' | 'missing' | 'unknown';
async function novelExists(novelId: string): Promise<NovelCheck> {
  const s = await novelState(novelId);
  if (s === 'missing' || s === 'unknown') return s;
  return 'exists';
}

async function chapterExists(novelId: string, chapterNumber: number): Promise<boolean> {
  if (!isDbAvailable()) return true;
  try {
    const rows = await db
      .select({ id: chapters.id })
      .from(chapters)
      .where(and(eq(chapters.novelId, novelId), eq(chapters.chapterNumber, chapterNumber)))
      .limit(1);
    return Boolean(rows[0]);
  } catch (err) {
    console.error('[comments] chapter lookup failed', err);
    noteDbFailure();
    return true;
  }
}

/** Owner-or-admin check for a novel. Returns caller on success. */
async function requireNovelMod(c: any, novelId: string) {
  const caller = await getCaller(c);
  if (!caller.row) return { error: c.json({ success: false, code: 'unauthorized', error: 'غير مصرح: مطلوب تسجيل الدخول' }, 401) };
  c.set('caller', caller);
  if (caller.isAdmin) return { caller };
  if (!isDbAvailable()) return { caller };
  try {
    const rows = await db.select().from(novels).where(eq(novels.id, novelId)).limit(1);
    const novel = rows[0];
    if (!novel) return { error: c.json({ success: false, code: 'novel_not_found', error: 'الرواية غير موجودة' }, 404) };
    const ownerId = novel.authorUserId ?? novel.translatorUserId ?? null;
    if (ownerId && ownerId === caller.row.id) return { caller };
    return { error: c.json({ success: false, code: 'forbidden', error: 'غير مسموح' }, 403) };
  } catch (err) {
    console.error('[comments] mod check failed', err);
    return { error: c.json({ success: false, error: 'تعذر التحقق' }, 500) };
  }
}

// ---------- novel-scoped routes ----------

// GET /api/v1/novels/:novelId/comments?chapter&cursor&limit&sort=new|top
// optionalAuth: public, but the caller's own like state is per-reader.
commentsNovelsRouter.get('/:novelId/comments', optionalAuth, async (c) => {
  const novelId = c.req.param('novelId');
  const parsed = listQuerySchema.safeParse({
    chapter: c.req.query('chapter'), cursor: c.req.query('cursor'),
    limit: c.req.query('limit'), sort: c.req.query('sort') ?? 'new', status: c.req.query('status'),
  });
  if (!parsed.success) return c.json({ success: false, code: 'invalid_query', error: 'استعلام غير صالح', issues: parsed.error.issues }, 400);
  const { chapter, cursor: cursorRaw, limit, sort, status } = parsed.data;
  let cursor: RootsCursor | undefined;
  if (cursorRaw) {
    const d = decodeCursor(cursorRaw);
    if (!d) return c.json({ success: false, code: 'invalid_cursor', error: 'مؤشر ترقيم غير صالح' }, 400);
    cursor = d;
  }

  // Moderators may request non-visible statuses; everyone else is forced to visible.
  let wantStatus: string | undefined;
  if (status && !getEnv().syncOpen) {
    const mod = await requireNovelMod(c, novelId).catch(() => null);
    if (mod && 'caller' in mod) wantStatus = status;
  } else if (status && getEnv().syncOpen) {
    wantStatus = status;
  }
  const visibleOnly = wantStatus === undefined;

  if (!isDbAvailable()) {
    const all = memList(novelId, chapter, visibleOnly).filter((m) => m.parentId === null);
    all.sort((a, b) => sort === 'top' ? b.likesCount - a.likesCount || b.id - a.id : b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
    let start = 0;
    if (cursor) {
      start = all.findIndex((m) =>
        sort === 'top'
          ? m.likesCount < (cursor.s ?? 0) || (m.likesCount === (cursor.s ?? 0) && (m.createdAt < new Date(cursor.t).toISOString() || m.id < cursor.i))
          : m.createdAt < new Date(cursor.t).toISOString() || (m.createdAt === new Date(cursor.t).toISOString() && m.id < cursor.i));
      if (start < 0) start = all.length;
    }
    const page = all.slice(start, start + limit);
    const roots = page.map((m) => memToApi(m, 0));
    // reply preview: NEWEST 2 visible rows per root plus their ancestor chain
    // (mirrors the DB path above — see the CTE comment for why), oldest→newest.
    const data = roots.map((r) => {
      const rid = Number(String(r.id).replace('app_', ''));
      const inThread = [...MEM.values()].filter((m) => m.rootId === rid && (visibleOnly ? m.status === 'visible' : true));
      const picked = inThread
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id).slice(0, 2);
      // Walk up from the picked rows, bounded by MAX_DEPTH like the SQL.
      // `m.rootId === rid` is the guard that keeps the THREAD ROOT out: a root
      // has rootId null, and it is already the thread being rendered.
      const chain = new Map<number, (typeof picked)[number]>();
      for (const k of picked) chain.set(k.id, k);
      let frontier = picked.map((k) => k.parentId).filter((v): v is number => v != null);
      for (let i = 0; i < MAX_DEPTH && frontier.length; i++) {
        const next: number[] = [];
        for (const pid of frontier) {
          if (chain.has(pid)) continue;
          const p = [...MEM.values()].find((m) => m.id === pid && m.rootId === rid);
          if (!p) continue;
          chain.set(p.id, p);
          if (p.parentId != null) next.push(p.parentId);
        }
        frontier = next;
      }
      const kids = [...chain.values()]
        .map((m) => memToApi(m, 0))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)
          || Number(String(a.id).replace('app_', '')) - Number(String(b.id).replace('app_', '')));
      return { ...r, preview: kids };
    });
    const last = page[page.length - 1];
    const nextCursor = last && all.length > start + limit
      ? encodeCursor(sort === 'top' ? { s: last.likesCount, t: new Date(last.createdAt).getTime(), i: last.id } : { t: new Date(last.createdAt).getTime(), i: last.id })
      : null;
    const callerForCache = getEnv().syncOpen ? null : await getCaller(c);
    if (wantStatus !== undefined) { c.header('Cache-Control', 'no-store'); c.header('Vary', 'Authorization'); } else if (callerForCache?.row) { c.header('Cache-Control', 'private, max-age=30'); c.header('Vary', 'Authorization'); } else { c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60'); }
    return c.json({ success: true, total: cursor ? null : all.length, data, pagination: { limit, nextCursor, hasMore: nextCursor !== null } });
  }

  try {
    const statusCond = visibleOnly ? eq(comments.status, 'visible') : wantStatus ? eq(comments.status, wantStatus) : undefined;
    const chapterCond = chapter !== undefined ? eq(comments.chapterNumber, chapter) : sql`${comments.chapterNumber} IS NULL`;
    const base = and(eq(comments.novelId, novelId), sql`${comments.parentId} IS NULL`, chapterCond, statusCond);
    const order = sort === 'top' ? [desc(comments.likesCount), desc(comments.id)] : [desc(comments.createdAt), desc(comments.id)];
    let cursorCond;
    if (cursor) {
      const cursorDate = new Date(cursor.t);
      const byId = lt(comments.id, cursor.i);
      const byTime = or(
        lt(comments.createdAt, cursorDate),
        and(eq(comments.createdAt, cursorDate), byId),
      );
      cursorCond = sort === 'top'
        ? or(
          lt(comments.likesCount, cursor.s ?? 0),
          and(eq(comments.likesCount, cursor.s ?? 0), byTime),
        )
        : byTime;
    }
    // First wave: novel existence, caller identity, and the page+count reads
    // are independent statements; neon-http pays one HTTPS round trip per
    // query, so fire all of them together instead of serially. The page/count
    // queries are speculative: when the novel is missing/unknown their results
    // (including failures) are discarded and the same 404/503 as before wins.
    const countThenable = !cursor
      ? db.select({ n: sql<number>`count(*)::int` }).from(comments).where(base)
      : Promise.resolve(null);
    const rowsThenable =
      db.select().from(comments).where(cursorCond ? and(base, cursorCond) : base).orderBy(...order).limit(limit + 1);
    const [novelSettled, rowsSettled, countSettled, callerSettled] = await Promise.allSettled([
      novelExists(novelId),
      rowsThenable,
      countThenable,
      getEnv().syncOpen ? Promise.resolve(null) : getCaller(c),
    ]);
    const novelCheck = novelSettled.status === 'fulfilled' ? novelSettled.value : 'unknown';
    if (novelCheck === 'missing') return c.json({ success: false, code: 'novel_not_found', error: 'الرواية غير موجودة' }, 404);
    if (novelCheck === 'unknown') return c.json({ success: false, code: 'novel_not_found', error: 'تعذر التحقق' }, 503);
    if (rowsSettled.status === 'rejected') throw rowsSettled.reason;
    if (countSettled.status === 'rejected') throw countSettled.reason;
    const rows = rowsSettled.value as Awaited<typeof rowsThenable>;
    const countRes = countSettled.value as Awaited<typeof countThenable>;
    const callerForVotes = callerSettled.status === 'fulfilled' ? callerSettled.value : null;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    // S2: root total only on the first page (no cursor). Later pages return
    // total: null; clients fall back to the first-page cached total or the
    // count endpoint. Saves 1 HTTPS round trip per scroll page on neon-http.
    const rootTotal: number | null = countRes ? Number(countRes[0]?.n ?? page.length) : null;

    // Second wave: liked-by-me batch + reply preview + page authors run
    // concurrently (independent statements — one HTTPS trip each on
    // neon-http, so parallel halves the added latency versus serial awaits).
    // getCaller already ran in the first wave above (and is cached per
    // request, so the moderator check earlier costs no second lookup).
    const votesP = (callerForVotes?.row && page.length)
      ? db.select({ commentId: commentVotes.commentId }).from(commentVotes)
        .where(and(eq(commentVotes.userId, callerForVotes.row.id), inArray(commentVotes.commentId, page.map((r) => r.id))))
      : Promise.resolve([] as { commentId: number }[]);
    // reply preview: ONE round trip via window function (neon-http: each
    // query = HTTPS). NEWEST ≤2 visible rows per listed root, so a
    // just-posted reply is always in the inline preview. (Was oldest-first,
    // which hid new replies on any thread with more than 2 children.)
    // Rows are re-sorted ascending on the client-facing `preview` array
    // (see below) so rendering order stays oldest→newest; only the SELECT
    // picks the newest.
    //
    // The picked rows span EVERY depth, so a reply-to-a-reply routinely arrives
    // without its parent — the client then cannot nest it or name its target,
    // and a reply-to-a-reply is indistinguishable from a reply-to-the-comment.
    // The `ancestors` CTE therefore walks UP from the picked rows and carries
    // the missing chain along, bounded by MAX_DEPTH so the result stays small.
    // It is part of the same statement, so this is still one round trip.
    const previews = new Map<number, CommentRow[]>();
    for (const r of page) previews.set(r.id, []);
    let previewP: Promise<unknown> | null = null;
    if (page.length) {
      const ids = page.map((r) => r.id);
      const statusFilter = visibleOnly ? sql`AND c."status" = 'visible'` : sql``;
      previewP = db.execute(sql`
        WITH RECURSIVE picked AS (
          SELECT c.* FROM "comments" c
          WHERE c."id" IN (
            SELECT w."id" FROM (
              SELECT c2."id",
                ROW_NUMBER() OVER (PARTITION BY c2."root_id" ORDER BY c2."created_at" DESC, c2."id" DESC) AS rn
              FROM "comments" c2
              WHERE c2."root_id" IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
              ${statusFilter}
            ) w WHERE w.rn <= 2
          )
        ),
        ancestors AS (
          SELECT p.* FROM "comments" p
          WHERE p."id" IN (SELECT "parent_id" FROM picked WHERE "parent_id" IS NOT NULL)
          UNION
          SELECT p.* FROM "comments" p JOIN ancestors a ON p."id" = a."parent_id"
        )
        SELECT * FROM picked
        UNION
        -- The listed roots are the containers the preview hangs off, so they
        -- must never come back as members of their own preview. Excluding them
        -- HERE, in SQL, is what stops the walk from fetching a full root row —
        -- body included — for every thread whose newest replies are direct
        -- children, which is the overwhelmingly common shape. Dropping them in
        -- JS instead (their rootId is null) still paid the fetch and the
        -- transfer for every one of them.
        SELECT * FROM ancestors
        WHERE "id" NOT IN (SELECT "id" FROM picked)
          AND "id" NOT IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
        ORDER BY "created_at" ASC, "id" ASC
      `);
    }
    const [vrows, previewResult, pageLookup] = await Promise.all([
      votesP,
      previewP ?? Promise.resolve(null),
      // Page-row authors overlap with the preview CTE round trip instead of
      // waiting for it; only preview-only user ids need a small follow-up.
      buildAuthorLookup(page.map((r) => r.userId).filter(Boolean) as string[]),
    ]);
    const liked = new Set<number>();
    for (const v of vrows) liked.add(v.commentId);
    if (previewResult) {
      const result = previewResult;
      const rawRows = ((result as unknown as { rows?: Record<string, unknown>[] }).rows ?? result) as unknown as Record<string, any>[];
      for (const w of rawRows) {
        const k: CommentRow = {
          id: Number(w.id),
          novelId: w.novel_id,
          chapterNumber: w.chapter_number,
          userId: w.user_id,
          parentId: w.parent_id != null ? Number(w.parent_id) : null,
          rootId: w.root_id != null ? Number(w.root_id) : null,
          depth: w.depth,
          body: w.body,
          bodyHash: w.body_hash,
          status: w.status,
          likesCount: w.likes_count,
          repliesCount: w.replies_count,
          reportsCount: w.reports_count,
          editCount: w.edit_count,
          createdAt: new Date(w.created_at),
          updatedAt: new Date(w.updated_at),
          editedAt: w.edited_at ? new Date(w.edited_at) : null,
          deletedAt: w.deleted_at ? new Date(w.deleted_at) : null,
          decidedBy: w.decided_by,
          decidedReason: w.decided_reason,
          clientId: w.client_id ?? null,
        } as CommentRow;
        const rk = k.rootId as unknown as number;
        // The bound now lives in the statement: ≤2 picked rows (rn <= 2) plus
        // at most MAX_DEPTH-1 ancestors, so there is no cap to re-apply here.
        if (rk != null && previews.has(rk)) previews.get(rk)!.push(k);
      }
    }
    // Authors: page rows were already looked up in parallel with the preview
    // CTE above; fetch only preview user ids not already covered. Same union
    // of ids as before, so the response shape is unchanged.
    const previewUids = [...previews.values()].flat().map((k) => k.userId).filter(Boolean) as string[];
    const missingPreviewUids = [...new Set(previewUids)].filter((id) => !pageLookup.has(id));
    let lookup = pageLookup;
    if (missingPreviewUids.length) {
      const extra = await buildAuthorLookup(missingPreviewUids);
      lookup = new Map([...pageLookup, ...extra]);
    }
    const attachmentIdsAll = [...page.map((r) => r.id), ...[...previews.values()].flat().map((k) => k.id)];
    const attachmentsByComment = attachmentIdsAll.length ? await fetchAttachmentsFor(attachmentIdsAll) : new Map<number, ApiAttachment[]>();
    const data = page.map((r) => ({
      ...toApi(r, authorOf(r.userId, lookup), (liked.has(r.id) ? 1 : 0) as 1 | -1 | 0, attachmentsByComment.get(r.id) ?? []),
      // The window selected the NEWEST 2 plus their ancestor chain; render the
      // whole connected subtree oldest→newest.
      preview: (previews.get(r.id) ?? [])
        .map((k) => toApi(k, authorOf(k.userId, lookup), 0, attachmentsByComment.get(k.id) ?? []))
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
          || Number(String(a.id).replace('app_', '')) - Number(String(b.id).replace('app_', ''))),
    }));
    const last = page[page.length - 1];
    const nextCursor = last && hasMore
      ? encodeCursor(sort === 'top'
        ? { s: last.likesCount ?? 0, t: new Date(last.createdAt as unknown as string).getTime(), i: last.id }
        : { t: new Date(last.createdAt as unknown as string).getTime(), i: last.id })
      : null;
    const callerForCache = callerForVotes;
    if (wantStatus !== undefined) { c.header('Cache-Control', 'no-store'); c.header('Vary', 'Authorization'); } else if (callerForCache?.row) { c.header('Cache-Control', 'private, max-age=30'); c.header('Vary', 'Authorization'); } else { c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60'); }
    return c.json({ success: true, total: rootTotal, data, pagination: { limit, nextCursor, hasMore } });
  } catch (err) {
    console.error('[comments] db list failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر تحميل التعليقات' }, 500);
  }
});

// GET /api/v1/novels/:novelId/comments/watermark?chapter
// Cheap change-detection token for live-refresh polling: clients poll this
// (~90 bytes) and only re-fetch the full list when `watermark` moves. Uses
// the existing comments_roots_new index, so it costs one indexed aggregate
// per poll instead of transferring the whole thread.
commentsNovelsRouter.get('/:novelId/comments/watermark', async (c) => {
  const novelId = c.req.param('novelId');
  const chapterRaw = c.req.query('chapter');
  const chapter = chapterRaw !== undefined ? Number(chapterRaw) : undefined;
  if (chapterRaw !== undefined && (!Number.isInteger(chapter) || (chapter as number) < 1)) {
    return c.json({ success: false, code: 'invalid_query', error: 'رقم الفصل غير صالح' }, 400);
  }
  // `updatedAt` catches edits/moderation too, not just new inserts, so a
  // hidden+restored comment re-appears without a full list poll.
  const stamp = (d: unknown) => (d instanceof Date ? d.toISOString() : new Date(String(d)).toISOString());
  if (!isDbAvailable()) {
    const all = memList(novelId, chapter, true);
    // Same updated_at-based contract as the DB path, so an approve/vote/edit
    // moves the token in dev exactly as it does in production.
    const latest = all.reduce<MemComment | null>(
      (acc, m) => (!acc || m.updatedAt > acc.updatedAt ? m : acc), null);
    c.header('Cache-Control', 'no-store');
    return c.json({ success: true, data: { watermark: latest ? `${latest.id}:${latest.updatedAt}` : '0', total: all.length } });
  }
  try {
    const chapterCond = chapter !== undefined ? eq(comments.chapterNumber, chapter) : sql`${comments.chapterNumber} IS NULL`;
    const base = and(eq(comments.novelId, novelId), chapterCond, eq(comments.status, 'visible'));
    const [row] = await db.select({
      maxId: sql<number>`coalesce(max(${comments.id}), 0)::int`,
      maxCreated: sql<Date>`max(${comments.createdAt})`,
      maxUpdated: sql<Date>`max(${comments.updatedAt})`,
      total: sql<number>`count(*)::int`,
    }).from(comments).where(base);
    // Token uses max(updated_at), NOT max(created_at): approving a comment
    // with a low id (hide->visible) leaves max(id) and max(created_at) of the
    // visible set untouched, so a created-based token would not move and an
    // open drawer would never refetch to show it. Every mutation that changes
    // what a reader sees (insert, edit, vote, hide/restore/approve) bumps
    // updated_at, so this one column covers all of them.
    const watermark = row?.maxId
      ? `${Number(row.maxId)}:${stamp(row.maxUpdated ?? row.maxCreated ?? new Date(0))}`
      : '0';
    // no-store: this token exists to defeat caching; a cached watermark would
    // freeze live updates until the TTL expired.
    c.header('Cache-Control', 'no-store');
    return c.json({ success: true, data: { watermark, total: Number(row?.total ?? 0) } });
  } catch (err) {
    console.error('[comments] db watermark failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر التحقق من التحديثات' }, 500);
  }
});

// GET /api/v1/novels/:novelId/comments/count?chapter
commentsNovelsRouter.get('/:novelId/comments/count', async (c) => {
  const novelId = c.req.param('novelId');
  const chapterRaw = c.req.query('chapter');
  const chapter = chapterRaw !== undefined ? Number(chapterRaw) : undefined;
  if (chapterRaw !== undefined && (!Number.isInteger(chapter) || (chapter as number) < 1)) {
    return c.json({ success: false, code: 'invalid_query', error: 'رقم الفصل غير صالح' }, 400);
  }
  if (!isDbAvailable()) {
    const all = memList(novelId, chapter, true);
    const roots = all.filter((m) => m.parentId === null).length;
    c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60');
    return c.json({ success: true, data: { total: all.length, roots } });
  }
  try {
    const chapterCond = chapter !== undefined ? eq(comments.chapterNumber, chapter) : sql`${comments.chapterNumber} IS NULL`;
    const base = and(eq(comments.novelId, novelId), chapterCond, eq(comments.status, 'visible'));
    const [{ total, roots }] = await db.select({
      total: sql<number>`count(*)::int`,
      roots: sql<number>`count(*) filter (where ${comments.parentId} is null)::int`,
    }).from(comments).where(base);
    c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60');
    return c.json({ success: true, data: { total: Number(total ?? 0), roots: Number(roots ?? 0) } });
  } catch (err) {
    console.error('[comments] db count failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر تحميل العدد' }, 500);
  }
});

// GET /api/v1/novels/:novelId/comments/:commentId/replies?cursor&limit
commentsNovelsRouter.get('/:novelId/comments/:commentId/replies', async (c) => {
  const novelId = c.req.param('novelId');
  const commentId = parseCommentId(c.req.param('commentId'));
  if (commentId == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') ?? 20) || 20));
  const cursorRaw = c.req.query('cursor');
  let cursor: RootsCursor | undefined;
  if (cursorRaw) {
    const d = decodeCursor(cursorRaw);
    if (!d) return c.json({ success: false, code: 'invalid_cursor', error: 'مؤشر ترقيم غير صالح' }, 400);
    cursor = d;
  }
  if (!isDbAvailable()) {
    const root = MEM.get(commentId);
    if (!root || root.novelId !== novelId) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const kids = [...MEM.values()].filter((m) => m.rootId === (root.rootId ?? root.id) && m.status === 'visible')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    let start = 0;
    if (cursor) {
      const iso = new Date(cursor.t).toISOString();
      start = kids.findIndex((m) => m.createdAt > iso || (m.createdAt === iso && m.id > cursor.i));
      if (start < 0) start = kids.length;
    }
    const page = kids.slice(start, start + limit);
    const last = page[page.length - 1];
    const nextCursor = last && kids.length > start + limit ? encodeCursor({ t: new Date(last.createdAt).getTime(), i: last.id }) : null;
    const memCaller = getEnv().syncOpen ? null : await getCaller(c);
    if (memCaller?.row) { c.header('Cache-Control', 'private, max-age=30'); c.header('Vary', 'Authorization'); }
    else { c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60'); }
    return c.json({ success: true, total: kids.length, data: page.map((m) => memToApi(m, 0)), pagination: { limit, nextCursor, hasMore: nextCursor !== null } });
  }
  try {
    const rrows = await db.select().from(comments).where(eq(comments.id, commentId)).limit(1);
    const root = rrows[0];
    if (!root || root.novelId !== novelId) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const threadId = (root.rootId as number) ?? root.id;
    const base = and(eq(comments.rootId, threadId), eq(comments.status, 'visible'));
    const cursorCond = cursor
      ? or(
        gt(comments.createdAt, new Date(cursor.t)),
        and(eq(comments.createdAt, new Date(cursor.t)), gt(comments.id, cursor.i)),
      )
      : undefined;
    const [rows, countRes] = await Promise.all([
      db.select().from(comments).where(cursorCond ? and(base, cursorCond) : base)
        .orderBy(asc(comments.createdAt), asc(comments.id)).limit(limit + 1),
      db.select({ n: sql<number>`count(*)::int` }).from(comments).where(base),
    ]);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const lookup = await buildAuthorLookup(page.map((r) => r.userId).filter(Boolean) as string[]);
    const attachmentsByComment = page.length ? await fetchAttachmentsFor(page.map((r) => r.id)) : new Map<number, ApiAttachment[]>();
    const last = page[page.length - 1];
    const nextCursor = last && hasMore ? encodeCursor({ t: new Date(last.createdAt as unknown as string).getTime(), i: last.id }) : null;
    // This endpoint always filters to status='visible' and takes no `status`
    // param, so there is no moderator branch. A signed-in reader still gets
    // personal `myVote` state, so only anonymous reads are publicly cacheable.
    const repliesCaller = getEnv().syncOpen ? null : await getCaller(c);
    if (repliesCaller?.row) { c.header('Cache-Control', 'private, max-age=30'); c.header('Vary', 'Authorization'); }
    else { c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60'); }
    return c.json({
      success: true, total: Number(countRes[0]?.n ?? page.length),
      data: page.map((r) => toApi(r, authorOf(r.userId, lookup), 0, attachmentsByComment.get(r.id) ?? [])),
      pagination: { limit, nextCursor, hasMore },
    });
  } catch (err) {
    console.error('[comments] db replies failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر تحميل الردود' }, 500);
  }
});

// POST /api/v1/novels/:novelId/comments
commentsNovelsRouter.post('/:novelId/comments', prodGuard(requireAuth, rateLimit(5)), async (c) => {
  const novelId = c.req.param('novelId');
  const parsed = createCommentSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ success: false, code: 'invalid_payload', error: 'حقول غير صالحة', issues: parsed.error.issues }, 400);
  const { body, chapterNumber, parentId, attachmentIds, clientId } = parsed.data;

  const writer = await resolveWriter(c);
  if ('error' in writer) return writer.error;

  const storedUserId = writer.userId === 'local-dev' ? null : writer.userId;
  const hash = bodyHashHex(body.toLowerCase());
  const useMemAttachments = !isDbAvailable() || writer.userId === 'local-dev';

  const existingByClientId = async (): Promise<Response | null> => {
    if (!clientId) return null;
    if (!isDbAvailable()) {
      const existing = [...MEM.values()].find((m) => m.userId === storedUserId && m.clientId === clientId);
      if (!existing || existing.novelId !== novelId) return null;
      const pendingExisting = existing.status === 'pending';
      return c.json({ success: true, message: pendingExisting ? 'تعليقك قيد المراجعة' : 'تم إضافة التعليق', data: memToApi(existing, 0), needsModeration: pendingExisting }, 200);
    }
    let existing: CommentRow | undefined;
    try {
      const rows = await db.select().from(comments).where(and(
        storedUserId ? eq(comments.userId, storedUserId) : sql`${comments.userId} IS NULL`,
        eq(comments.clientId, clientId),
      )).limit(1);
      existing = rows[0];
    } catch (err) {
      console.error('[comments] clientId lookup failed', err);
      noteDbFailure();
      return null;
    }
    if (!existing || existing.novelId !== novelId) return null;
    const atts = await fetchAttachmentsFor([existing.id]);
    const lookup = new Map<string, { name: string; avatarUrl?: string }>();
    if (existing.userId) lookup.set(existing.userId, { name: writer.userName, avatarUrl: writer.avatarUrl });
    const pendingExisting = existing.status === 'pending';
    return c.json({ success: true, message: pendingExisting ? 'تعليقك قيد المراجعة' : 'تم إضافة التعليق', data: toApi(existing, authorOf(existing.userId, lookup), 0, atts.get(existing.id) ?? []), needsModeration: pendingExisting }, 200);
  };

  // Run all independent validation lookups in one parallel wave instead of 7+ sequential round-trips.
  const [nState, chapOk, rateAndDup, attLookupResult, parentLookupResult] = await Promise.all([
    novelState(novelId),
    chapterNumber !== undefined ? chapterExists(novelId, chapterNumber) : Promise.resolve(true),
    checkCooldownAndDuplicate(writer.userId, writer.cooldownS, hash, novelId, Boolean(body)),
    attachmentIds.length
      ? findAttachments(attachmentIds, useMemAttachments).then(
          (map) => ({ ok: true as const, map }),
          (err) => ({ ok: false as const, err }),
        )
      : Promise.resolve({ ok: true as const, map: new Map<string, FoundAttachment>() }),
    parentId != null
      ? (isDbAvailable()
          ? db.select().from(comments).where(eq(comments.id, parentId)).limit(1).then(
              (rows) => rows[0] ?? null,
              (err) => {
                console.error('[comments] parent lookup failed', err);
                noteDbFailure();
                return null;
              },
            )
          : Promise.resolve(MEM.get(parentId) ?? null))
      : Promise.resolve(null),
  ]);

  if (nState === 'missing') return c.json({ success: false, code: 'novel_not_found', error: 'الرواية غير موجودة' }, 404);
  if (nState === 'unknown') return c.json({ success: false, code: 'novel_not_found', error: 'تعذر التحقق' }, 503);
  if (nState === 'closed') {
    return c.json({ success: false, code: 'comments_closed', error: 'التعليقات مغلقة لهذه الرواية' }, 403);
  }
  if (chapterNumber !== undefined && !chapOk) {
    return c.json({ success: false, code: 'chapter_not_found', error: 'الفصل غير موجود' }, 404);
  }

  type ResolvedAttachment = { source: 'db' | 'mem'; id: string; kind: string; mimeType: string; publicUrl: string; width: number | null; height: number | null; durationMs: number | null };
  const resolvedAttachments: ResolvedAttachment[] = [];
  if (attachmentIds.length) {
    if (!attLookupResult.ok) {
      console.error('[comments] attachment lookup failed', attLookupResult.err);
      noteDbFailure();
      return c.json({ success: false, error: 'تعذر التحقق من المرفقات' }, 503);
    }
    for (const aid of attachmentIds) {
      const found = attLookupResult.map.get(aid) ?? null;
      if (!found) return c.json({ success: false, code: 'attachment_not_found', error: 'المرفق غير موجود' }, 400);
      if (found.userId !== writer.userId) return c.json({ success: false, code: 'attachment_forbidden', error: 'غير مسموح' }, 403);
      if (found.commentId != null) return c.json({ success: false, code: 'attachment_already_linked', error: 'المرفق مرتبط بتعليق بالفعل' }, 409);
      resolvedAttachments.push({ source: useMemAttachments ? 'mem' : 'db', id: found.id, kind: found.kind, mimeType: found.mimeType, publicUrl: found.publicUrl, width: found.width ?? null, height: found.height ?? null, durationMs: found.durationMs ?? null });
    }
    const combo = validateAttachmentCombo(resolvedAttachments.map((r) => r.kind));
    if (!combo.ok) return c.json({ success: false, code: combo.code, error: combo.error }, combo.status as any);
  }

  if (rateAndDup.wait > 0 || (body && rateAndDup.duplicate)) {
    if (clientId) {
      const replay = await existingByClientId();
      if (replay) return replay;
    }
    if (rateAndDup.wait > 0) {
      return c.json({ success: false, code: 'cooldown', error: 'مهلاً — انتظر قليلاً قبل التعليق التالي', retryAfter: rateAndDup.wait }, 429);
    }
    return c.json({ success: false, code: 'duplicate', error: 'تعليق مكرر' }, 409);
  }

  const pending = shouldHoldForModeration(body);
  const status = pending ? 'pending' : 'visible';

  // Reply validation + thread resolution
  let parent: CommentRow | MemComment | null = parentLookupResult;
  let effectiveChapter: number | null | undefined;
  if (parentId != null) {
    if (!parent) return c.json({ success: false, code: 'parent_not_found', error: 'التعليق الأب غير موجود' }, 404);
    if (parent.novelId !== novelId) return c.json({ success: false, code: 'parent_wrong_novel', error: 'التعليق الأب من رواية أخرى' }, 400);
    const pChapter = (parent as CommentRow).chapterNumber ?? (parent as MemComment).chapterNumber ?? null;
    effectiveChapter = resolveEffectiveChapter(chapterNumber, pChapter);
    if (chapterNumber !== undefined && chapterNumber !== (pChapter ?? null)) return c.json({ success: false, code: 'chapter_mismatch', error: 'النطاق غير متطابق' }, 400);
    if ((parent as CommentRow).status !== undefined && (parent as CommentRow).status !== 'visible') {
      return c.json({ success: false, code: 'reply_forbidden', error: 'لا يمكن الرد على تعليق محجوب' }, 409);
    }
    if ((parent as MemComment).status !== undefined && (parent as MemComment).status !== 'visible') {
      return c.json({ success: false, code: 'reply_forbidden', error: 'لا يمكن الرد على تعليق محجوب' }, 409);
    }
    if ((parent.depth ?? 0) >= MAX_DEPTH) return c.json({ success: false, code: 'depth_limit', error: 'تم بلوغ أقصى عمق للردود' }, 400);
    if (chapterNumber === undefined && effectiveChapter != null && !(await chapterExists(novelId, effectiveChapter))) {
      return c.json({ success: false, code: 'chapter_not_found', error: 'الفصل غير موجود' }, 404);
    }
  }

  if (!isDbAvailable()) {
    const id = MEM_SEQ++;
    const now = new Date().toISOString();
    const rootId = parent ? ((parent.rootId as number | null) ?? parent.id) : null;
    const m: MemComment = {
      id, novelId, chapterNumber: parent ? (effectiveChapter ?? null) : (chapterNumber ?? null),
      userId: writer.userId === 'local-dev' ? null : writer.userId, userName: writer.userName, avatarUrl: writer.avatarUrl,
      parentId: parent ? parent.id : null, rootId, depth: parent ? (parent.depth ?? 0) + 1 : 0,
      body, bodyHash: hash, clientId: clientId ?? null, status, likesCount: 0,
      repliesCount: 0, reportsCount: 0, editCount: 0,
      createdAt: now, updatedAt: now, editedAt: null, deletedAt: null,
    };
    MEM.set(id, m);
    for (const r of resolvedAttachments) {
      const att = MEM_ATTACHMENTS.get(r.id);
      if (att) att.commentId = id;
    }
    if (parent) {
      const bump = (pid: number | null) => {
        if (pid == null) return;
        const p = MEM.get(pid);
        if (p) p.repliesCount += 1;
      };
      bump(m.parentId);
      if (m.rootId !== m.parentId) bump(m.rootId);
    }
    return c.json({ success: true, message: pending ? 'تعليقك قيد المراجعة' : 'تم إضافة التعليق', data: memToApi(m, 0), needsModeration: pending }, 201);
  }

  try {
    const rootId = parent ? (((parent as CommentRow).rootId as number | null) ?? parent.id) : null;
    const depth = parent ? ((parent.depth ?? 0) + 1) : 0;
    const now = new Date();
    const replyChapter = parent ? (effectiveChapter ?? null) : (chapterNumber ?? null);
    const inserted = await db.insert(comments).values({
      novelId, chapterNumber: replyChapter,
      userId: writer.userId === 'local-dev' ? null : writer.userId,
      parentId: parent ? parent.id : null, rootId, depth,
      body, bodyHash: hash, clientId: clientId ?? null, status,
      createdAt: now, updatedAt: now,
    }).returning();
    const row = inserted[0];
    const bumpIds = parent
      ? [...new Set([parent.id, rootId].filter((x): x is number => x != null))]
      : [];
    const dbAttachmentIds = resolvedAttachments.filter((r) => r.source === 'db').map((r) => r.id);
    const [, linked] = await Promise.all([
      bumpIds.length
        ? db.update(comments).set({
            repliesCount: sql`${comments.repliesCount} + 1`,
            updatedAt: new Date(),
          }).where(inArray(comments.id, bumpIds))
        : Promise.resolve(null),
      dbAttachmentIds.length
        ? db.update(commentAttachments).set({ commentId: row.id })
            .where(and(inArray(commentAttachments.id, dbAttachmentIds), eq(commentAttachments.userId, writer.userId), sql`${commentAttachments.commentId} IS NULL`))
            .returning()
        : Promise.resolve(null),
    ]);
    if (dbAttachmentIds.length && (!linked || linked.length !== dbAttachmentIds.length)) {
      await Promise.all([
        db.delete(comments).where(eq(comments.id, row.id)),
        bumpIds.length
          ? db.update(comments).set({
              repliesCount: sql`GREATEST(${comments.repliesCount} - 1, 0)`,
              updatedAt: new Date(),
            }).where(inArray(comments.id, bumpIds))
          : Promise.resolve(null),
      ]);
      return c.json({ success: false, code: 'attachment_already_linked', error: 'المرفق مرتبط بتعليق بالفعل' }, 409);
    }
    for (const r of resolvedAttachments) {
      const att = MEM_ATTACHMENTS.get(r.id);
      if (att) att.commentId = row.id;
    }
    const lookup = new Map<string, { name: string; avatarUrl?: string }>();
    if (row.userId) lookup.set(row.userId, { name: writer.userName, avatarUrl: writer.avatarUrl });
    return c.json({
      success: true, message: pending ? 'تعليقك قيد المراجعة' : 'تم إضافة التعليق',
      data: toApi(row, authorOf(row.userId, lookup), 0, resolvedAttachments.map((r) => toApiAttachment(r))), needsModeration: pending,
    }, 201);
  } catch (err) {
    if (clientId && isClientIdUniqueViolation(err)) {
      const replay = await existingByClientId().catch(() => null);
      if (replay) return replay;
    }
    console.error('[comments] db insert failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر إضافة التعليق' }, 500);
  }
});

// ---------- comment media attachments ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function countAttachmentsToday(userId: string, useMem: boolean): Promise<number> {
  const dayStart = utcDayStart(Date.now());
  if (useMem) {
    return [...MEM_ATTACHMENTS.values()].filter((a) => a.userId === userId && new Date(a.createdAt) >= dayStart).length;
  }
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(commentAttachments)
    .where(and(eq(commentAttachments.userId, userId), sql`${commentAttachments.createdAt} >= ${dayStart}`));
  return Number(n ?? 0);
}

type FoundAttachment = {
  id: string; userId: string; commentId: number | null; kind: string; mimeType: string;
  r2Key: string; publicUrl: string; sizeBytes: number;
  width?: number | null; height?: number | null; durationMs?: number | null;
};

async function findAttachments(ids: string[], useMem: boolean): Promise<Map<string, FoundAttachment>> {
  const out = new Map<string, FoundAttachment>();
  if (!ids.length) return out;
  if (useMem) {
    for (const id of ids) {
      const a = MEM_ATTACHMENTS.get(id);
      if (a) out.set(id, { ...a });
    }
    return out;
  }
  const rows = await db.select().from(commentAttachments).where(inArray(commentAttachments.id, ids));
  for (const row of rows) out.set(row.id, row);
  return out;
}

async function findAttachment(id: string, useMem: boolean): Promise<FoundAttachment | null> {
  if (useMem) {
    const a = MEM_ATTACHMENTS.get(id);
    return a ? { ...a } : null;
  }
  const rows = await db.select().from(commentAttachments).where(eq(commentAttachments.id, id)).limit(1);
  return rows[0] ?? null;
}

async function handleAttachmentContent(c: any, attachmentId: string) {
  if (!UUID_RE.test(attachmentId)) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  const writer = await resolveWriter(c);
  if ('error' in writer) return writer.error;
  const useMem = !isDbAvailable() || writer.userId === 'local-dev';
  let found: FoundAttachment | null;
  try {
    found = await findAttachment(attachmentId, useMem);
  } catch (err) {
    console.error('[comments] attachment lookup failed', err);
    noteDbFailure();
    return c.json({ success: false, code: 'storage_unavailable', error: 'تعذر التحقق' }, 503);
  }
  if (!found) return c.json({ success: false, code: 'attachment_not_found', error: 'المرفق غير موجود' }, 404);
  if (found.userId !== writer.userId) return c.json({ success: false, code: 'attachment_forbidden', error: 'غير مسموح' }, 403);
  if (found.commentId != null) return c.json({ success: false, code: 'attachment_already_linked', error: 'المرفق مرتبط بتعليق بالفعل' }, 409);

  let buffer: Buffer;
  const contentType = c.req.header('Content-Type') ?? '';
  if (contentType.includes('multipart/form-data')) {
    const body = await c.req.parseBody().catch(() => null);
    const file = body?.['file'];
    if (!file || !(file instanceof File)) return c.json({ success: false, code: 'invalid_payload', error: 'لم يتم إرسال ملف صالح' }, 400);
    if (file.type && file.type !== found.mimeType) return c.json({ success: false, code: 'unsupported_mime', error: 'نوع الملف غير مطابق' }, 400);
    buffer = Buffer.from(await file.arrayBuffer());
  } else {
    buffer = Buffer.from(await c.req.arrayBuffer().catch(() => new ArrayBuffer(0)));
  }
  if (!buffer.length) return c.json({ success: false, code: 'invalid_payload', error: 'لم يتم إرسال ملف صالح' }, 400);
  if (buffer.length > maxBytesFor(found.kind as 'image' | 'audio', found.mimeType) || buffer.length > found.sizeBytes) {
    return c.json({ success: false, code: 'file_too_large', error: 'حجم الملف يتجاوز الحد المسموح' }, 413);
  }
  const stored = await putObjectKey(found.r2Key, buffer, found.mimeType);
  if (!stored) return c.json({ success: false, code: 'storage_unavailable', error: 'التخزين غير متاح' }, 503);
  return c.json({ success: true, attachmentId: found.id, publicUrl: found.publicUrl, sizeBytes: buffer.length });
}

// POST /api/v1/comments/uploads/presign
commentsRouter.post('/uploads/presign', prodGuard(requireAuth, rateLimit(60)), async (c) => {
  const parsed = presignSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ success: false, code: 'invalid_payload', error: 'حقول غير صالحة', issues: parsed.error.issues }, 400);
  const validated = validatePresignInput(parsed.data);
  if (!validated.ok) return c.json({ success: false, code: validated.code, error: validated.error }, validated.status as any);
  const input = validated.value;

  const writer = await resolveWriter(c);
  if ('error' in writer) return writer.error;
  const useMem = !isDbAvailable() || writer.userId === 'local-dev';

  try {
    const quota = dailyAttachmentQuota(writer.plan);
    const used = await countAttachmentsToday(writer.userId, useMem);
    if (used >= quota) {
      const retryAfter = Math.max(1, Math.ceil((utcDayStart(Date.now()).getTime() + 86_400_000 - Date.now()) / 1000));
      return c.json({ success: false, code: 'attachment_quota_exceeded', error: 'تم بلوغ الحد اليومي لرفع المرفقات', retryAfter, limit: quota }, 429);
    }
  } catch (err) {
    console.error('[comments] attachment quota check failed', err);
    noteDbFailure();
    if (!useMem) return c.json({ success: false, error: 'تعذر التحقق' }, 503);
  }

  const attachmentId = crypto.randomUUID();
  const r2Key = buildCommentAttachmentKey(writer.userId, attachmentId, input.mimeType);
  const publicUrl = publicUrlForKey(r2Key);
  const width = input.kind === 'image' ? (input.width ?? null) : null;
  const height = input.kind === 'image' ? (input.height ?? null) : null;
  const durationMs = input.kind === 'audio' ? (input.durationMs ?? null) : null;

  try {
    if (useMem) {
      MEM_ATTACHMENTS.set(attachmentId, {
        id: attachmentId, userId: writer.userId, commentId: null, kind: input.kind, mimeType: input.mimeType,
        r2Key, publicUrl, sizeBytes: input.sizeBytes, width, height, durationMs,
        createdAt: new Date().toISOString(),
      });
    } else {
      await db.insert(commentAttachments).values({
        id: attachmentId, userId: writer.userId, commentId: null, kind: input.kind, mimeType: input.mimeType,
        r2Key, publicUrl, sizeBytes: input.sizeBytes, width, height, durationMs,
      });
    }
  } catch (err) {
    console.error('[comments] attachment insert failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر إنشاء المرفق' }, 503);
  }

  const presigned = await presignPutObjectUrl(r2Key, input.mimeType);
  const uploadUrl = presigned ?? `/api/v1/comments/uploads/${attachmentId}/content`;
  return c.json({
    success: true, attachmentId, uploadUrl, publicUrl, method: 'PUT',
    headers: { 'Content-Type': input.mimeType },
  });
});

// Fallback content upload used when no R2 presigner is available (same
// server-mediated style as POST /api/v1/upload/image).
commentsRouter.put('/uploads/:attachmentId/content', prodGuard(requireAuth, rateLimit(60)), async (c) => handleAttachmentContent(c, c.req.param('attachmentId')));
commentsRouter.put('/uploads/:attachmentId', prodGuard(requireAuth, rateLimit(60)), async (c) => handleAttachmentContent(c, c.req.param('attachmentId')));
commentsRouter.post('/uploads/:attachmentId/content', prodGuard(requireAuth, rateLimit(60)), async (c) => handleAttachmentContent(c, c.req.param('attachmentId')));

// ---------- item routes (/api/v1/comments/:id) ----------

// PATCH /api/v1/comments/:id { body?, removeAttachmentIds?, addAttachmentIds? }
commentsRouter.patch('/:id', prodGuard(requireAuth, rateLimit(30)), async (c) => {
  const id = parseCommentId(c.req.param('id'));
  if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  const parsed = editCommentSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ success: false, code: 'invalid_payload', error: 'حقول غير صالحة', issues: parsed.error.issues }, 400);
  const { body, removeAttachmentIds, addAttachmentIds } = parsed.data;
  if (body === undefined && removeAttachmentIds.length === 0 && addAttachmentIds.length === 0) {
    return c.json({ success: false, code: 'invalid_payload', error: 'حقول غير صالحة' }, 400);
  }
  if (removeAttachmentIds.some((aid) => addAttachmentIds.includes(aid))) {
    return c.json({ success: false, code: 'attachment_conflict', error: 'لا يمكن إضافة مرفق وحذفه في نفس التعديل' }, 400);
  }
  const writer = await resolveWriter(c);
  if ('error' in writer) return writer.error;
  const actorUserId = historyActorId(writer);

  if (!isDbAvailable()) {
    const m = MEM.get(id);
    if (!m) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    if (writer.userId !== 'local-dev' && m.userId !== writer.userId) return c.json({ success: false, code: 'forbidden', error: 'غير مسموح' }, 403);
    if (m.status === 'deleted') return c.json({ success: false, code: 'deleted', error: 'التعليق محذوف' }, 409);
    if (Date.now() - new Date(m.createdAt).getTime() > EDIT_WINDOW_MS) return c.json({ success: false, code: 'edit_window', error: 'انتهت مهلة التعديل' }, 403);
    if (m.editCount >= MAX_EDITS) return c.json({ success: false, code: 'edit_limit', error: 'تم بلوغ حد التعديلات' }, 403);

    const current = [...MEM_ATTACHMENTS.values()].filter((a) => a.commentId === id);
    const removed: MemAttachment[] = [];
    for (const aid of removeAttachmentIds) {
      const att = current.find((a) => a.id === aid);
      if (!att) return c.json({ success: false, code: 'attachment_not_found', error: 'المرفق غير موجود' }, 400);
      removed.push(att);
    }
    const added: MemAttachment[] = [];
    for (const aid of addAttachmentIds) {
      const att = MEM_ATTACHMENTS.get(aid);
      if (!att) return c.json({ success: false, code: 'attachment_not_found', error: 'المرفق غير موجود' }, 400);
      if (att.userId !== writer.userId) return c.json({ success: false, code: 'attachment_forbidden', error: 'غير مسموح' }, 403);
      if (att.commentId != null) return c.json({ success: false, code: 'attachment_already_linked', error: 'المرفق مرتبط بتعليق بالفعل' }, 409);
      added.push(att);
    }
    const resulting = [...current.filter((a) => !removed.includes(a)), ...added];
    const combo = validateAttachmentCombo(resulting.map((a) => a.kind));
    if (!combo.ok) return c.json({ success: false, code: combo.code, error: combo.error }, combo.status as any);

    const resultingBody = body !== undefined ? body : m.body;
    const events = buildEditHistoryEvents(m.body, resultingBody, removed.map((a) => a.kind), added.map((a) => a.kind));

    if (resultingBody.trim() === '' && resulting.length === 0) {
      memRecordHistory(id, actorUserId, events);
      m.editCount += 1; m.editedAt = new Date().toISOString();
      await purgeCommentMem(m, actorUserId);
      return c.json({ success: true, deleted: true, commentId: `app_${id}` });
    }

    for (const att of removed) {
      await deleteObjectKey(att.r2Key).catch((err) => console.error('[comments] attachment object delete failed', err));
      MEM_ATTACHMENTS.delete(att.id);
    }
    for (const att of added) att.commentId = id;
    m.body = resultingBody; m.bodyHash = bodyHashHex(resultingBody.toLowerCase());
    m.editCount += 1; m.editedAt = new Date().toISOString(); m.updatedAt = m.editedAt;
    memRecordHistory(id, actorUserId, events);
    return c.json({ success: true, message: 'تم تعديل التعليق', data: memToApi(m, 0) });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.id, id)).limit(1);
    const row = rows[0];
    if (!row) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    if (writer.userId !== 'local-dev' && row.userId !== writer.userId) return c.json({ success: false, code: 'forbidden', error: 'غير مسموح' }, 403);
    if (row.status === 'deleted') return c.json({ success: false, code: 'deleted', error: 'التعليق محذوف' }, 409);
    if (Date.now() - new Date(row.createdAt as unknown as string).getTime() > EDIT_WINDOW_MS) {
      return c.json({ success: false, code: 'edit_window', error: 'انتهت مهلة التعديل' }, 403);
    }
    if ((row.editCount ?? 0) >= MAX_EDITS) return c.json({ success: false, code: 'edit_limit', error: 'تم بلوغ حد التعديلات' }, 403);

    type RawAttachment = { id: string; kind: string; r2Key: string; source: 'db' | 'mem' };
    const dbCurrent = await db.select().from(commentAttachments).where(eq(commentAttachments.commentId, id));
    const currentById = new Map<string, RawAttachment>();
    for (const r of dbCurrent) currentById.set(r.id, { id: r.id, kind: r.kind, r2Key: r.r2Key, source: 'db' });
    for (const a of MEM_ATTACHMENTS.values()) {
      if (a.commentId === id && !currentById.has(a.id)) currentById.set(a.id, { id: a.id, kind: a.kind, r2Key: a.r2Key, source: 'mem' });
    }

    const removed: RawAttachment[] = [];
    for (const aid of removeAttachmentIds) {
      const att = currentById.get(aid);
      if (!att) return c.json({ success: false, code: 'attachment_not_found', error: 'المرفق غير موجود' }, 400);
      removed.push(att);
    }

    const added: RawAttachment[] = [];
    for (const aid of addAttachmentIds) {
      let found: (FoundAttachment & { source: 'db' | 'mem' }) | null = null;
      const preferMem = writer.userId === 'local-dev';
      const first = await findAttachment(aid, preferMem).catch(() => null);
      if (first) found = { ...first, source: preferMem ? 'mem' : 'db' };
      else {
        const second = await findAttachment(aid, !preferMem).catch(() => null);
        if (second) found = { ...second, source: preferMem ? 'db' : 'mem' };
      }
      if (!found) return c.json({ success: false, code: 'attachment_not_found', error: 'المرفق غير موجود' }, 400);
      if (found.userId !== writer.userId) return c.json({ success: false, code: 'attachment_forbidden', error: 'غير مسموح' }, 403);
      if (found.commentId != null) return c.json({ success: false, code: 'attachment_already_linked', error: 'المرفق مرتبط بتعليق بالفعل' }, 409);
      added.push({ id: found.id, kind: found.kind, r2Key: found.r2Key, source: found.source });
    }

    const resulting = [...[...currentById.values()].filter((a) => !removed.some((r) => r.id === a.id)), ...added];
    const combo = validateAttachmentCombo(resulting.map((a) => a.kind));
    if (!combo.ok) return c.json({ success: false, code: combo.code, error: combo.error }, combo.status as any);

    const resultingBody = body !== undefined ? body : row.body;
    const events = buildEditHistoryEvents(row.body, resultingBody, removed.map((a) => a.kind), added.map((a) => a.kind));

    if (resultingBody.trim() === '' && resulting.length === 0) {
      await recordHistoryDb(id, actorUserId, events);
      await db.update(comments).set({
        editCount: sql`${comments.editCount} + 1`, editedAt: new Date(), updatedAt: new Date(),
      }).where(eq(comments.id, id));
      await purgeCommentDb(id, actorUserId, row);
      return c.json({ success: true, deleted: true, commentId: `app_${id}` });
    }

    for (const att of removed) {
      await deleteObjectKey(att.r2Key).catch((err) => console.error('[comments] attachment object delete failed', err));
      if (att.source === 'mem') MEM_ATTACHMENTS.delete(att.id);
      else await db.delete(commentAttachments).where(eq(commentAttachments.id, att.id));
    }
    const dbAddedIds = added.filter((a) => a.source === 'db').map((a) => a.id);
    if (dbAddedIds.length) {
      const linked = await db.update(commentAttachments).set({ commentId: id })
        .where(and(inArray(commentAttachments.id, dbAddedIds), eq(commentAttachments.userId, writer.userId), sql`${commentAttachments.commentId} IS NULL`))
        .returning();
      if (linked.length !== dbAddedIds.length) {
        return c.json({ success: false, code: 'attachment_already_linked', error: 'المرفق مرتبط بتعليق بالفعل' }, 409);
      }
    }
    for (const att of added) {
      const mem = MEM_ATTACHMENTS.get(att.id);
      if (mem && att.source === 'mem') mem.commentId = id;
    }

    await db.update(comments).set({
      body: resultingBody, bodyHash: bodyHashHex(resultingBody.toLowerCase()),
      editCount: sql`${comments.editCount} + 1`, editedAt: new Date(), updatedAt: new Date(),
    }).where(eq(comments.id, id));
    await recordHistoryDb(id, actorUserId, events);
    const updated = (await db.select().from(comments).where(eq(comments.id, id)).limit(1))[0];
    const lookup = new Map<string, { name: string; avatarUrl?: string }>();
    if (updated.userId) lookup.set(updated.userId, { name: writer.userName, avatarUrl: writer.avatarUrl });
    const atts = await fetchAttachmentsFor([updated.id]);
    return c.json({ success: true, message: 'تم تعديل التعليق', data: toApi(updated, authorOf(updated.userId, lookup), 0, atts.get(updated.id) ?? []) });
  } catch (err) {
    console.error('[comments] db edit failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر التعديل' }, 500);
  }
});

// GET /api/v1/comments/:id/history (public edit/action audit trail)
commentsRouter.get('/:id/history', optionalAuth, async (c) => {
  const id = parseCommentId(c.req.param('id'));
  if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  if (!isDbAvailable()) {
    if (!MEM.has(id)) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const history = MEM_HISTORY
      .filter((h) => h.commentId === id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)
      .map((h) => toApiHistoryRow(h));
    return c.json({ success: true, history });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.id, id)).limit(1);
    if (!rows[0]) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const hrows = await db.select().from(commentHistory)
      .where(eq(commentHistory.commentId, id))
      .orderBy(desc(commentHistory.createdAt), desc(commentHistory.id));
    return c.json({ success: true, history: hrows.map((r) => toApiHistoryRow(r)) });
  } catch (err) {
    console.error('[comments] db history failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر تحميل السجل' }, 500);
  }
});

// DELETE /api/v1/comments/:id (permanent purge, keeping only comment_history)
commentsRouter.delete('/:id', prodGuard(requireAuth, rateLimit(30)), async (c) => {
  const id = parseCommentId(c.req.param('id'));
  if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  const writer = await resolveWriter(c);
  if ('error' in writer) return writer.error;

  if (!isDbAvailable()) {
    const m = MEM.get(id);
    if (!m) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const own = writer.userId === 'local-dev' || m.userId === writer.userId;
    if (!own && !writer.isAdmin) return c.json({ success: false, code: 'forbidden', error: 'غير مسموح' }, 403);
    if (m.status === 'deleted') return c.json({ success: true, message: 'تم حذف التعليق' });
    await purgeCommentMem(m, historyActorId(writer));
    return c.json({ success: true, message: 'تم حذف التعليق', deleted: true, commentId: `app_${id}` });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.id, id)).limit(1);
    const row = rows[0];
    if (!row) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const own = writer.userId !== 'local-dev' && row.userId === writer.userId;
    let allowed = own || writer.isAdmin;
    if (!allowed && writer.userId !== 'local-dev') {
      const mod = await requireNovelMod(c, row.novelId);
      allowed = mod !== null && 'caller' in mod;
    } else if (writer.userId === 'local-dev') {
      allowed = true;
    }
    if (!allowed) return c.json({ success: false, code: 'forbidden', error: 'غير مسموح' }, 403);
    if (row.status === 'deleted') return c.json({ success: true, message: 'تم حذف التعليق' });
    if (writer.userId !== 'local-dev') {
      await db.insert(commentModLog).values({ commentId: id, action: 'delete', actorId: writer.userId });
    }
    await purgeCommentDb(id, historyActorId(writer), row);
    return c.json({ success: true, message: 'تم حذف التعليق', deleted: true, commentId: `app_${id}` });
  } catch (err) {
    console.error('[comments] db delete failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر الحذف' }, 500);
  }
});

// POST /api/v1/comments/:id/vote {value: 1|-1|0}
commentsRouter.post('/:id/vote', prodGuard(requireAuth, rateLimit(30)), async (c) => {
  const id = parseCommentId(c.req.param('id'));
  if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  const parsed = voteSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ success: false, code: 'invalid_payload', error: 'قيمة غير صالحة', issues: parsed.error.issues }, 400);
  const writer = await resolveWriter(c);
  if ('error' in writer) return writer.error;
  if (writer.userId === 'local-dev') return c.json({ success: false, code: 'vote_login', error: 'سجل الدخول للتصويت' }, 401);

  if (!isDbAvailable()) {
    const m = MEM.get(id);
    if (!m || m.status !== 'visible') return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    if (m.userId === writer.userId) return c.json({ success: false, code: 'self_vote', error: 'لا يمكن التصويت على تعليقك' }, 403);
    const key = `${id}:${writer.userId}`;
    const old = MEM_VOTES.get(key) ?? 0;
    const next = parsed.data.value;
    if (next === 0) MEM_VOTES.delete(key); else MEM_VOTES.set(key, next);
    m.likesCount += next - old;
    return c.json({ success: true, data: { commentId: `app_${id}`, score: m.likesCount, myVote: next } });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.id, id)).limit(1);
    const row = rows[0];
    if (!row || row.status !== 'visible') return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    if (row.userId === writer.userId) return c.json({ success: false, code: 'self_vote', error: 'لا يمكن التصويت على تعليقك' }, 403);
    const next = parsed.data.value;
    const existing = await db.select().from(commentVotes)
      .where(and(eq(commentVotes.commentId, id), eq(commentVotes.userId, writer.userId))).limit(1);
    const old = existing[0]?.value ?? 0;
    if (next === 0) {
      if (existing[0]) await db.delete(commentVotes).where(and(eq(commentVotes.commentId, id), eq(commentVotes.userId, writer.userId)));
    } else if (existing[0]) {
      await db.update(commentVotes).set({ value: next }).where(and(eq(commentVotes.commentId, id), eq(commentVotes.userId, writer.userId)));
    } else {
      await db.insert(commentVotes).values({ commentId: id, userId: writer.userId, value: next });
    }
    const delta = next - old;
    let score = (row.likesCount ?? 0) + delta;
    if (delta !== 0) {
      const updated = await db.update(comments).set({
        likesCount: sql`${comments.likesCount} + ${delta}`,
        updatedAt: new Date(),
      }).where(eq(comments.id, id)).returning();
      score = updated[0]?.likesCount ?? score;
    }
    return c.json({ success: true, data: { commentId: `app_${id}`, score, myVote: next } });
  } catch (err) {
    console.error('[comments] db vote failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر التصويت' }, 500);
  }
});

// POST /api/v1/comments/:id/report
commentsRouter.post('/:id/report', prodGuard(requireAuth, rateLimit(10)), async (c) => {
  const id = parseCommentId(c.req.param('id'));
  if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  const writer = await resolveWriter(c);
  if ('error' in writer) return writer.error;

  if (!isDbAvailable()) {
    const m = MEM.get(id);
    if (!m) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    m.reportsCount += 1;
    if (m.reportsCount >= REPORTS_TO_PENDING && m.status === 'visible') m.status = 'pending';
    return c.json({ success: true, message: 'تم الإبلاغ' });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.id, id)).limit(1);
    if (!rows[0]) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const bumped = await db.update(comments).set({ reportsCount: sql`${comments.reportsCount} + 1`, updatedAt: new Date() }).where(eq(comments.id, id)).returning();
    const cur = bumped[0];
    if ((cur?.reportsCount ?? 0) >= REPORTS_TO_PENDING && cur?.status === 'visible') {
      await db.update(comments).set({ status: 'pending', updatedAt: new Date() }).where(eq(comments.id, id));
    }
    if (writer.userId !== 'local-dev') {
      await db.insert(commentModLog).values({ commentId: id, action: 'report', actorId: writer.userId });
    }
    return c.json({ success: true, message: 'تم الإبلاغ' });
  } catch (err) {
    console.error('[comments] db report failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر الإبلاغ' }, 500);
  }
});

async function modTransition(c: any, id: number, action: 'hide' | 'restore' | 'approve') {
  const parsed = modActionSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ success: false, code: 'invalid_payload', error: 'حقول غير صالحة' }, 400);
  const toStatus = action === 'restore' || action === 'approve' ? 'visible' : 'hidden';

  if (!isDbAvailable()) {
    const m = MEM.get(id);
    if (!m) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    if (m.status === 'deleted' && action !== 'approve') return c.json({ success: false, code: 'deleted', error: 'التعليق محذوف' }, 409);
    m.status = toStatus;
    m.updatedAt = new Date().toISOString();
    return c.json({ success: true, message: 'تم', data: memToApi(m, 0) });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.id, id)).limit(1);
    const row = rows[0];
    if (!row) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const mod = getEnv().syncOpen ? null : await requireNovelMod(c, row.novelId);
    if (mod && 'error' in mod) return mod.error;
    const actorId = getEnv().syncOpen ? null : (await getCaller(c)).row?.id ?? null;
    await db.update(comments).set({
      status: toStatus,
      decidedBy: actorId,
      decidedReason: parsed.data.reason ?? null,
      updatedAt: new Date(),
      deletedAt: toStatus === 'visible' ? null : row.deletedAt,
    }).where(eq(comments.id, id));
    if (actorId) await db.insert(commentModLog).values({ commentId: id, action, actorId, reason: parsed.data.reason ?? null });
    const updated = (await db.select().from(comments).where(eq(comments.id, id)).limit(1))[0];
    const lookup = await buildAuthorLookup(updated.userId ? [updated.userId] : []);
    const atts = await fetchAttachmentsFor([updated.id]);
    return c.json({ success: true, message: 'تم', data: toApi(updated, authorOf(updated.userId, lookup), 0, atts.get(updated.id) ?? []) });
  } catch (err) {
    console.error('[comments] db mod failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر التنفيذ' }, 500);
  }
}

// POST /api/v1/comments/:id/hide|restore|approve
commentsRouter.post('/:id/hide', prodGuard(requireAuth), async (c) => { const id = parseCommentId(c.req.param('id')); if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400); return modTransition(c, id, 'hide'); });
commentsRouter.post('/:id/restore', prodGuard(requireAuth), async (c) => { const id = parseCommentId(c.req.param('id')); if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400); return modTransition(c, id, 'restore'); });
commentsRouter.post('/:id/approve', prodGuard(requireAuth), async (c) => { const id = parseCommentId(c.req.param('id')); if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400); return modTransition(c, id, 'approve'); });

// ---------- admin queue (/api/v1/admin/comments) ----------

adminCommentsRouter.get('/', prodGuard(requireAuth), async (c) => {
  const status = c.req.query('status') ?? 'pending';
  if (!['visible', 'pending', 'hidden', 'deleted'].includes(status)) return c.json({ success: false, code: 'invalid_query', error: 'حالة غير صالحة' }, 400);
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 20) || 20));
  if (!getEnv().syncOpen) {
    const caller = await getCaller(c);
    if (!caller.row || !caller.isAdmin) return c.json({ success: false, code: 'forbidden', error: 'غير مسموح' }, 403);
  }
  if (!isDbAvailable()) {
    const all = [...MEM.values()].filter((m) => m.status === status).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
    return c.json({ success: true, total: all.length, data: all.map((m) => memToApi(m, 0)) });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.status, status))
      .orderBy(desc(comments.createdAt)).limit(limit);
    const lookup = await buildAuthorLookup(rows.map((r) => r.userId).filter(Boolean) as string[]);
    const atts = rows.length ? await fetchAttachmentsFor(rows.map((r) => r.id)) : new Map<number, ApiAttachment[]>();
    return c.json({ success: true, total: rows.length, data: rows.map((r) => toApi(r, authorOf(r.userId, lookup), 0, atts.get(r.id) ?? [])) });
  } catch (err) {
    console.error('[comments] admin queue failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر التحميل' }, 500);
  }
});

// DELETE /api/v1/admin/comments/:id/hard (GDPR/abuse purge, admin only)
adminCommentsRouter.delete('/:id/hard', prodGuard(requireAuth), async (c) => {
  const id = parseCommentId(c.req.param('id'));
  if (id == null) return c.json({ success: false, code: 'invalid_id', error: 'معرف غير صالح' }, 400);
  if (!getEnv().syncOpen) {
    const caller = await getCaller(c);
    if (!caller.row || !caller.isAdmin) return c.json({ success: false, code: 'forbidden', error: 'غير مسموح' }, 403);
  }
  if (!isDbAvailable()) {
    if (!MEM.has(id)) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    MEM.delete(id);
    await cleanupAttachmentsForComment(id);
    return c.json({ success: true, message: 'تم الحذف النهائي' });
  }
  try {
    const rows = await db.select().from(comments).where(eq(comments.id, id)).limit(1);
    if (!rows[0]) return c.json({ success: false, code: 'comment_not_found', error: 'التعليق غير موجود' }, 404);
    const attachmentKeys = (await db.select({ r2Key: commentAttachments.r2Key }).from(commentAttachments).where(eq(commentAttachments.commentId, id))).map((r) => r.r2Key);
    await db.delete(comments).where(eq(comments.id, id));
    for (const key of attachmentKeys) {
      await deleteObjectKey(key).catch((err) => console.error('[comments] attachment object delete failed', err));
    }
    await cleanupAttachmentsForComment(id);
    return c.json({ success: true, message: 'تم الحذف النهائي' });
  } catch (err) {
    console.error('[comments] hard delete failed', err);
    noteDbFailure();
    return c.json({ success: false, error: 'تعذر الحذف' }, 500);
  }
});
