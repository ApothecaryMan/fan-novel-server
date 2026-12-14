import { Hono } from 'hono';
import { z } from 'zod';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { db, isDbAvailable, noteDbFailure } from '../database/db.js';
import { chapters, commentVotes, comments, novels, subscriptionEvents, userExternalComments, userNovelRatings, users } from '../database/schema.js';
import { requireAuth, optionalAuth } from '../middleware/auth.js';
import { getEnv } from '../config/env.js';
import { findMemoryUser } from './auth.js';
import { buildAuthorLookup, encodeCursor, decodeCursor, toApi, type RootsCursor, type ApiAuthor } from './comments.js';
import { parseProfileDecorations, stripGatedCustoms, isEmptyDecorations } from '../domain/profileDecorations.js';
import { getCaller } from '../middleware/ownership.js';
import { effectivePlanExpiry, effectiveReadingPlan, expireLapsedProPlan, loadFreeStatsForUser } from '../features/readingSync/freeStore.js';
import { freeProjection } from '../features/readingSync/freeProtocol.js';
import { COMPLETION_THRESHOLD, proProjection } from '../features/readingSync/contracts.js';
import { leaderboardWindow } from '../features/readingSync/leaderboardStore.js';
import { loadProStats } from '../features/readingSync/proStore.js';
import { parseFreeStreaksQuery, parseReadingTzQuery } from '../features/readingSync/readingTzQuery.js';
import { getLevelFromSeconds, activityTierFromWindowTotals, activityTierWindow, type LevelInfo as CanonicalLevelInfo } from '../features/readingSync/calculations.js';
import { toIso, toPublic as projectAccount } from '../domain/accountProjection.js';

export const profileRouter = new Hono();

// The level ladder is NOT defined here. features/readingSync/calculations.ts
// owns the canonical five-tier/50-level table (same table, same tier names after
// the T3/T4 swap) and this route only projects its result into the legacy
// response shape, so a second copy of the table here could only ever drift.
export interface TierMeta {
  tier: number;
  nameKey: `levels.tier${1 | 2 | 3 | 4 | 5}`;
  nameAr: string;
  nameEn: string;
  color: string;
  soft: string;
}

export const TIER_META: TierMeta[] = [
  { tier: 1, nameKey: 'levels.tier1', nameAr: 'مبتدئ', nameEn: 'Beginner', color: '#4CAF50', soft: '#81A684' },
  { tier: 2, nameKey: 'levels.tier2', nameAr: 'قارئ', nameEn: 'Reader', color: '#5B8DEF', soft: '#7E9CCB' },
  { tier: 3, nameKey: 'levels.tier3', nameAr: 'خبير', nameEn: 'Expert', color: '#FF7043', soft: '#CC8B6C' },
  { tier: 4, nameKey: 'levels.tier4', nameAr: 'مهووس', nameEn: 'Devourer', color: '#9B72CF', soft: '#A493C4' },
  { tier: 5, nameKey: 'levels.tier5', nameAr: 'أسطورة', nameEn: 'Legend', color: '#FFB300', soft: '#C7A24B' },
];

/** The legacy /me/profile level payload, derived from the canonical engine. */
export interface LevelInfo {
  level: number;
  tier: number;
  tierMeta: TierMeta;
  isTierEntry: boolean;
  isMax: boolean;
  progress: number;
  totalMinutes: number;
  currentRequiredHours: number;
  nextRequiredHours: number | null;
  minutesIntoLevel: number;
  minutesToNext: number;
}

/**
 * Adapt the canonical level state onto the legacy response keys. Input is
 * active minutes in the calculation module (floor(totalSeconds / 60)) and the
 * legacy payload reports the thresholds in hours, so every value here is a
 * rename — never a second formula.
 */
export function legacyLevelInfo(level: CanonicalLevelInfo): LevelInfo {
  const currentRequiredMinutes = level.currentRequiredMinutes;
  return {
    level: level.level,
    tier: level.tier,
    tierMeta: TIER_META[level.tier - 1],
    isTierEntry: level.isTierEntry,
    isMax: level.isMax,
    progress: level.progress,
    totalMinutes: level.totalMinutes,
    currentRequiredHours: currentRequiredMinutes / 60,
    nextRequiredHours: level.nextRequiredMinutes === null ? null : level.nextRequiredMinutes / 60,
    minutesIntoLevel: level.totalMinutes - currentRequiredMinutes,
    minutesToNext: level.nextRequiredMinutes === null
      ? 0
      : Math.max(0, level.nextRequiredMinutes - level.totalMinutes),
  };
}

export function streakFromReadDays(readDays: string[], today = new Date()): number {
  const set = new Set(readDays.filter(Boolean));
  let streak = 0;
  const cursor = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  const key = (d: Date) => d.toISOString().slice(0, 10);
  if (!set.has(key(cursor))) cursor.setUTCDate(cursor.getUTCDate() - 1);
  while (set.has(key(cursor))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

/**
 * Every column a profile payload can name, and nothing else. Both profile
 * routes read through this list so a `users` row can never drag an auth anchor
 * (password hash, google subject) or a write-side field into a request that
 * does not project it.
 */
const PROFILE_USER_COLUMNS = {
  id: users.id,
  externalId: users.externalId,
  email: users.email,
  displayName: users.displayName,
  username: users.username,
  avatarUrl: users.avatarUrl,
  bannerUrl: users.bannerUrl,
  bio: users.bio,
  role: users.role,
  isAuthor: users.isAuthor,
  isTranslator: users.isTranslator,
  createdAt: users.createdAt,
  // Owner-chosen name effect / banner wash / avatar frame. Carried on the SAME
  // row the projections above already read, so adding it costs no extra query
  // on either profile route.
  profileDecorations: users.profileDecorations,
  // Plan gate for the versioned body; never projected to a client.
  readingStatsPlan: users.readingStatsPlan,
  readingStatsPlanExpiresAt: users.readingStatsPlanExpiresAt,
} as const;

// Opt-in query for the plan-scoped reading statistics projection. Absent keeps
// the legacy payload byte-for-byte identical; an unrecognised value is an
// explicit 400 so a Pro client is never quietly downgraded to Free stats.
export const READING_STATS_VERSION_PARAM = 'readingStatsVersion';
const SUPPORTED_READING_STATS_VERSION = '2';

type ReadingStatsVersionRequest =
  | { requested: false; version: null }
  | { requested: true; version: number | null };

function requestedReadingStatsVersion(c: {
  req: { query: (key: string) => string | undefined };
}): ReadingStatsVersionRequest {
  const raw = c.req.query(READING_STATS_VERSION_PARAM);
  if (raw === undefined) return { requested: false, version: null };
  if (raw === SUPPORTED_READING_STATS_VERSION) {
    return { requested: true, version: Number(SUPPORTED_READING_STATS_VERSION) };
  }
  return { requested: true, version: null };
}

// Opt-in scope for the versioned body. `plan` answers with the entitlement
// alone: the plan columns are already on the users row this route selects, so
// the frequent foreground plan refresh runs NO aggregate query. Absent keeps
// the full v2 body; an unrecognised value is an explicit 400 for the same
// reason an unrecognised version is — a client must never be quietly handed a
// body shape it did not ask for.
export const READING_STATS_SCOPE_PARAM = 'readingStatsScope';
const PLAN_ONLY_SCOPE = 'plan';

type ReadingStatsScopeRequest = { planOnly: boolean; invalid: boolean };

function requestedReadingStatsScope(c: {
  req: { query: (key: string) => string | undefined };
}): ReadingStatsScopeRequest {
  const raw = c.req.query(READING_STATS_SCOPE_PARAM);
  if (raw === undefined) return { planOnly: false, invalid: false };
  if (raw === PLAN_ONLY_SCOPE) return { planOnly: true, invalid: false };
  return { planOnly: false, invalid: true };
}

// Natural-expiry audit: best-effort, never fails the request, never trips the
// breaker. Null/corrupt expiries skip (fail-closed already).
async function auditNaturalExpiry(row: {
  id: string;
  readingStatsPlan: string;
  readingStatsPlanExpiresAt: number | null;
}): Promise<void> {
  if (row.readingStatsPlan !== 'pro') return;
  const expiresAt = row.readingStatsPlanExpiresAt;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return;
  if (Date.now() < expiresAt) return;
  try {
    // Same guarded transition as the sync path: the audit row is written only
    // by the observer whose UPDATE changed the stored plan.
    if (!(await expireLapsedProPlan(row.id, Date.now()))) return;
    await db.insert(subscriptionEvents).values({
      userId: row.id,
      type: 'expired',
      actorId: null,
      previousExpiresAt: expiresAt,
      newExpiresAt: null,
      durationDays: null,
      reason: 'system: natural expiry',
      occurredAt: Date.now(),
    }).onConflictDoNothing();
  } catch {
    console.warn(JSON.stringify({ event: 'profile.plan_expired_log', outcome: 'unavailable' }));
  }
}

export const SERVER_NOVEL_SOURCE_ID = 'internal:published';

export interface ActivityCounts {
  commentsWritten: number;
  ratingsGiven: number;
}

async function safeCount(run: () => Promise<unknown>): Promise<number> {
  try {
    const rows = await run() as Array<{ total?: unknown; value?: unknown; count?: unknown }> | null;
    const raw = rows?.[0]?.total ?? rows?.[0]?.value ?? rows?.[0]?.count ?? 0;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

export async function loadActivityCounts(userId: string): Promise<ActivityCounts> {
  const [serverComments, externalComments, ratingsGiven] = await Promise.all([
    safeCount(() => db.select({ total: sql<number>`COUNT(*)` }).from(comments).where(and(eq(comments.userId, userId), eq(comments.status, 'visible')))),
    safeCount(() => db.select({ total: sql<number>`COUNT(*)` }).from(userExternalComments).where(eq(userExternalComments.userId, userId))),
    safeCount(() => db.select({ total: sql<number>`COUNT(*)` }).from(userNovelRatings).where(eq(userNovelRatings.userId, userId))),
  ]);
  return { commentsWritten: serverComments + externalComments, ratingsGiven };
}

export interface SocialActivity {
  likesReceived: [number, number, number];
  comments: [number, number, number];
  replies: [number, number, number];
  likesGiven: [number, number, number];
  wordsWritten: [number, number, number];
}

export function zeroSocialActivity(): SocialActivity {
  return {
    likesReceived: [0, 0, 0],
    comments: [0, 0, 0],
    replies: [0, 0, 0],
    likesGiven: [0, 0, 0],
    wordsWritten: [0, 0, 0],
  };
}

function nonNegativeInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function socialBucket(row: Record<string, unknown> | undefined, prefix: string): [number, number, number] {
  const week = nonNegativeInt(row?.[`${prefix}_7d`]);
  const month = Math.max(week, nonNegativeInt(row?.[`${prefix}_30d`]));
  const year = Math.max(month, nonNegativeInt(row?.[`${prefix}_365d`]));
  return [week, month, year];
}

export async function loadSocialActivity(userId: string): Promise<SocialActivity> {
  try {
    const result: any = await db.execute(sql`
      WITH my_comments AS (
        SELECT "parent_id", "created_at",
          CASE WHEN "body" ~ '^\\s*$' THEN 0
            ELSE (SELECT COUNT(*)::int FROM unnest(regexp_split_to_array("body", '\\s+')) AS tok(t) WHERE tok.t <> '') END AS words
        FROM "comments"
        WHERE "user_id" = ${userId}::uuid AND "status" = 'visible'
          AND "created_at" >= now() - interval '365 days'
      ), likes_given AS (
        SELECT v."created_at" FROM "comment_votes" v
        JOIN "comments" c ON c."id" = v."comment_id"
        WHERE v."user_id" = ${userId}::uuid AND v."value" = 1 AND c."status" = 'visible'
          AND v."created_at" >= now() - interval '365 days'
      ), likes_received AS (
        SELECT v."created_at" FROM "comment_votes" v
        JOIN "comments" c ON c."id" = v."comment_id"
        WHERE c."user_id" = ${userId}::uuid AND c."status" = 'visible' AND v."value" = 1
          AND v."created_at" >= now() - interval '365 days'
      )
      SELECT
        (SELECT COUNT(*) FILTER (WHERE "created_at" >= now() - interval '7 days') FROM likes_received) AS likes_received_7d,
        (SELECT COUNT(*) FILTER (WHERE "created_at" >= now() - interval '30 days') FROM likes_received) AS likes_received_30d,
        (SELECT COUNT(*) FROM likes_received) AS likes_received_365d,
        (SELECT COUNT(*) FILTER (WHERE parent_id IS NULL AND "created_at" >= now() - interval '7 days') FROM my_comments) AS comments_7d,
        (SELECT COUNT(*) FILTER (WHERE parent_id IS NULL AND "created_at" >= now() - interval '30 days') FROM my_comments) AS comments_30d,
        (SELECT COUNT(*) FILTER (WHERE parent_id IS NULL) FROM my_comments) AS comments_365d,
        (SELECT COUNT(*) FILTER (WHERE parent_id IS NOT NULL AND "created_at" >= now() - interval '7 days') FROM my_comments) AS replies_7d,
        (SELECT COUNT(*) FILTER (WHERE parent_id IS NOT NULL AND "created_at" >= now() - interval '30 days') FROM my_comments) AS replies_30d,
        (SELECT COUNT(*) FILTER (WHERE parent_id IS NOT NULL) FROM my_comments) AS replies_365d,
        (SELECT COUNT(*) FILTER (WHERE "created_at" >= now() - interval '7 days') FROM likes_given) AS likes_given_7d,
        (SELECT COUNT(*) FILTER (WHERE "created_at" >= now() - interval '30 days') FROM likes_given) AS likes_given_30d,
        (SELECT COUNT(*) FROM likes_given) AS likes_given_365d,
        (SELECT COALESCE(SUM(words) FILTER (WHERE "created_at" >= now() - interval '7 days'), 0) FROM my_comments) AS words_written_7d,
        (SELECT COALESCE(SUM(words) FILTER (WHERE "created_at" >= now() - interval '30 days'), 0) FROM my_comments) AS words_written_30d,
        (SELECT COALESCE(SUM(words), 0) FROM my_comments) AS words_written_365d
    `);
    const rows = Array.isArray(result) ? result : (result?.rows ?? []);
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return zeroSocialActivity();
    return {
      likesReceived: socialBucket(row, 'likes_received'),
      comments: socialBucket(row, 'comments'),
      replies: socialBucket(row, 'replies'),
      likesGiven: socialBucket(row, 'likes_given'),
      wordsWritten: socialBucket(row, 'words_written'),
    };
  } catch {
    return zeroSocialActivity();
  }
}

const commentActivityBodySchema = z.object({
  sourceId: z.string().trim().min(1).max(100),
  novelId: z.string().trim().min(1).max(100),
  clientEventId: z.string().trim().min(1).max(128),
}).strict();

const novelRatingBodySchema = z.object({
  sourceId: z.string().trim().min(1).max(100),
  novelId: z.string().trim().min(1).max(100),
  rating: z.number().int().min(1).max(5),
}).strict();

// GET /api/v1/users/me/profile — single-request account screen payload.
// Level uses the exact app table (active minutes); full lists stay in sync/pull.
// The cache header is set BEFORE requireAuth so even the unauthenticated 401 is
// marked uncacheable: the body carries the caller's own email, and the public
// sibling route below keeps its own `public` header on the same path prefix.
profileRouter.get('/me/profile', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
}, requireAuth, async (c) => {
  const sub = String(c.get('authUser')?.sub ?? '');
  if (!sub) return c.json({ error: 'account not found' }, 401);
  if (!isDbAvailable()) return c.json({ error: 'account storage unavailable' }, 503);
  const version = requestedReadingStatsVersion(c);
  if (version.requested && version.version === null) {
    return c.json({ error: 'unsupported readingStatsVersion', supported: [2] }, 400);
  }
  const scope = requestedReadingStatsScope(c);
  if (scope.invalid) {
    return c.json({ error: 'unsupported readingStatsScope', supported: [PLAN_ONLY_SCOPE] }, 400);
  }
  try {
    const [row] = await db.select(PROFILE_USER_COLUMNS).from(users).where(eq(users.externalId, sub)).limit(1);
    if (!row) return c.json({ error: 'account not found' }, 401);

    // ---- Plan-scoped branch, resolved BEFORE the legacy aggregates.
    //
    // The v2 body is assembled from an allowlist and therefore never reuses the
    // legacy payload: `stats` (words/streaks) and the levelInfo spread (tier,
    // progress, minutesToNext) are Pro dimensions, and spreading them here
    // would hand a Free client exactly the aggregates the v2 contracts reserve
    // for Pro. Not running the aggregate queries at all is also cheaper than
    // building the payload and dropping keys afterwards.
    if (version.requested) {
      const now = Date.now();
      const plan = effectiveReadingPlan(row, now);
      // Published so the client can retire an expired Pro without a round trip
      // (getDownloadCap and the badge read it locally). Null whenever the plan
      // is free, so it can only revoke — never grant — and it is derived from
      // the same call as `plan`, so the two can never disagree.
      const planExpiresAt = effectivePlanExpiry(row, now);

      // Plan-only scope: the frequent foreground read. Every field it answers
      // with is already on the `row` selected above, so the reading aggregate
      // never runs — it belongs to the screen that displays it, which asks for
      // the full body instead.
      if (scope.planOnly) {
        await auditNaturalExpiry(row);
        return c.json({
          success: true,
          user: projectAccount(row),
          plan,
          planExpiresAt,
          readingStatsVersion: version.version,
          readingStatsScope: PLAN_ONLY_SCOPE,
        });
      }

      if (plan === 'pro') {
        const yearRaw = Number(c.req.query('readingStatsYear'));
        const asOfDay = c.req.query('readingStatsAsOf');
        const viewerTz = parseReadingTzQuery({
          readingStatsTz: c.req.query('readingStatsTz'),
          readingStatsTzOffset: c.req.query('readingStatsTzOffset'),
        });
        return c.json({
          success: true,
          user: projectAccount(row),
          plan,
          planExpiresAt,
          readingStatsVersion: version.version,
          readingStats: proProjection({
            ...(await loadProStats(row.id, {
              year: Number.isSafeInteger(yearRaw) && yearRaw >= 1 && yearRaw <= 9999 ? yearRaw : undefined,
              asOfDay: asOfDay ?? undefined,
              tz: viewerTz.tz,
              tzOffsetMinutes: viewerTz.tzOffsetMinutes,
            })),
            ...(await loadActivityCounts(row.id)),
          }),
          socialActivity: await loadSocialActivity(row.id),
        });
      }
      const viewerTz = parseReadingTzQuery({
        readingStatsTz: c.req.query('readingStatsTz'),
        readingStatsTzOffset: c.req.query('readingStatsTzOffset'),
      });
      const freeAsOf = c.req.query('readingStatsAsOf') ?? undefined;
      // Free streaks only on explicit opt-in (`readingStatsFreeStreaks=1`).
      // Without it the response stays byte-for-byte the old 4-key shape for
      // shipped clients that validate with an exact allowlist.
      const includeFreeStreaks = parseFreeStreaksQuery({
        readingStatsFreeStreaks: c.req.query('readingStatsFreeStreaks'),
      });
      const freeStats = await loadFreeStatsForUser(row.id, {
        tz: viewerTz.tz,
        tzOffsetMinutes: viewerTz.tzOffsetMinutes,
        includeStreaks: includeFreeStreaks,
        ...(typeof freeAsOf === 'string' && freeAsOf.length > 0 ? { asOfDay: freeAsOf } : {}),
      });
      await auditNaturalExpiry(row);
      return c.json({
        success: true,
        user: projectAccount(row),
        plan,
        planExpiresAt,
        readingStatsVersion: version.version,
        readingStats: freeProjection({ ...freeStats, ...(await loadActivityCounts(row.id)) }),
        socialActivity: await loadSocialActivity(row.id),
      });
    }

    // ---- Legacy aggregates: ONE round trip, not four.
    //
    // Scalar subqueries over the resolved users row, so neon-http pays one
    // HTTPS request instead of four and node-postgres pays one pool checkout.
    // Every subquery is scoped by user_id and served by an existing leading-
    // column index (user_library_idx, history_user_read_at_id_idx,
    // sessions_user_read_day_idx), so this stays index scans, not seq scans.
    // The days subquery returns DISTINCT days newest-first (capped at 60):
    // the old `LIMIT 60` without ORDER BY read an arbitrary slice and could
    // miss the recent days the streak is computed from.
    //
    // Identifiers inside these fragments are hand-qualified ("user_library"."user_id",
    // not ${userLibrary.userId}): drizzle's sql`` renders BARE column names in the
    // select list, which here would bind to the wrong table or fail the query
    // (e.g. "user_id" = "id" compares a uuid to the integer PK). Verified
    // against the generated SQL; if a table/column is renamed, Postgres fails
    // loudly here instead of returning wrong numbers.
    const [agg] = await db.select({
      library: sql<number>`(SELECT COUNT(*) FROM "user_library" WHERE "user_library"."user_id" = "users"."id" AND "user_library"."deleted_at" IS NULL)`,
      sessions: sql<number>`(SELECT COUNT(*) FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id")`,
      // GREATEST mirrors the per-row clamp the canonical engine applies
      // (calculations.ts sumSeconds/sumWords both use addNonNegative): a
      // legacy v1 row with negative `seconds` or `words` contributes nothing.
      // Without the clamp the same reader could see two different totalWords —
      // here versus the Pro readingStats projection — which is exactly the
      // drift this route is not allowed to have.
      seconds: sql<number>`(SELECT COALESCE(SUM(GREATEST("reading_sessions"."seconds", 0)), 0) FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id")`,
      words: sql<number>`(SELECT COALESCE(SUM(GREATEST("reading_sessions"."words", 0)), 0) FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id")`,
      readDays: sql<string[]>`(SELECT COALESCE(ARRAY_AGG(t.day), '{}') FROM (SELECT DISTINCT "reading_sessions"."read_day" AS day FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id" ORDER BY day DESC LIMIT 60) t)`,
    }).from(users).where(eq(users.id, row.id));

    const library = Number(agg?.library ?? 0);
    const sessions = Number(agg?.sessions ?? 0);
    const totalSeconds = Number(agg?.seconds ?? 0);
    const totalWords = Number(agg?.words ?? 0);
    const levelInfo = legacyLevelInfo(getLevelFromSeconds(totalSeconds));
    // node-postgres parses text[] to string[]; neon-http returns the array as
    // well. Anything else (driver drift) degrades to "no streak", never a crash.
    const days = Array.isArray(agg?.readDays) ? agg.readDays.filter((d): d is string => typeof d === 'string' && d.length > 0) : [];
    const streakDays = streakFromReadDays(days);

    // ---- PLAN GATE (legacy aggregates) ------------------------------------
    // Derived per § Legacy v1 gating: keys stay byte-identical, Pro values are
    // zeroed for Free-derived callers. totalSeconds + level ladder stay live.
    const legacyFree = effectiveReadingPlan(row, Date.now()) !== 'pro';
    const legacyPayload = {
      success: true,
      user: projectAccount(row),
      stats: {
        library,
        // Reading history is device-local now, so the server holds none. The key
        // stays in this documented byte-identical legacy payload; 0 is the truth.
        history: 0,
        sessions,
        totalSeconds,
        totalWords: legacyFree ? 0 : totalWords,
        streakDays: legacyFree ? 0 : streakDays,
      },
      ...levelInfo,
      socialActivity: await loadSocialActivity(row.id),
    };
    return c.json(legacyPayload);
  } catch (error) {
    // Read-only route: it never writes, so a failed lookup must NOT trip the
    // global storage breaker and take every write surface offline with it.
    console.warn(JSON.stringify({ event: 'profile.storage', requestId: c.get('requestId') ?? 'no-id', outcome: 'unavailable' }));
    return c.json({ error: 'account storage unavailable' }, 503);
  }
});

profileRouter.post('/me/activity/comment', requireAuth, async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const sub = String(c.get('authUser')?.sub ?? '');
  if (!sub) return c.json({ success: false, code: 'unauthorized', error: 'account not found' }, 401);
  if (!isDbAvailable()) return c.json({ success: false, code: 'storage_unavailable', error: 'account storage unavailable' }, 503);
  const body = await c.req.json().catch(() => null);
  const parsed = commentActivityBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ success: false, code: 'invalid_request', error: 'invalid request', issues: parsed.error.issues }, 400);
  }
  const { sourceId, novelId, clientEventId } = parsed.data;
  if (sourceId === SERVER_NOVEL_SOURCE_ID) {
    return c.json({ success: false, code: 'invalid_source', error: 'internal:published comments are counted from server comments' }, 400);
  }
  try {
    const [row] = await db.select({ id: users.id }).from(users).where(eq(users.externalId, sub)).limit(1);
    if (!row) return c.json({ success: false, code: 'unauthorized', error: 'account not found' }, 401);
    await db.insert(userExternalComments).values({
      userId: row.id,
      sourceId,
      novelId,
      clientEventId,
    }).onConflictDoNothing({ target: [userExternalComments.userId, userExternalComments.clientEventId] });
    const { commentsWritten } = await loadActivityCounts(row.id);
    return c.json({ success: true, commentsWritten });
  } catch {
    console.warn(JSON.stringify({ event: 'profile.activity_comment', requestId: c.get('requestId') ?? 'no-id', outcome: 'unavailable' }));
    noteDbFailure();
    return c.json({ success: false, code: 'storage_unavailable', error: 'account storage unavailable' }, 503);
  }
});

profileRouter.put('/me/ratings', requireAuth, async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const sub = String(c.get('authUser')?.sub ?? '');
  if (!sub) return c.json({ success: false, code: 'unauthorized', error: 'account not found' }, 401);
  if (!isDbAvailable()) return c.json({ success: false, code: 'storage_unavailable', error: 'account storage unavailable' }, 503);
  const body = await c.req.json().catch(() => null);
  const parsed = novelRatingBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ success: false, code: 'invalid_request', error: 'invalid request', issues: parsed.error.issues }, 400);
  }
  const { sourceId, novelId, rating } = parsed.data;
  try {
    const [row] = await db.select({ id: users.id }).from(users).where(eq(users.externalId, sub)).limit(1);
    if (!row) return c.json({ success: false, code: 'unauthorized', error: 'account not found' }, 401);
    await db.insert(userNovelRatings).values({
      userId: row.id,
      sourceId,
      novelId,
      rating,
    }).onConflictDoUpdate({
      target: [userNovelRatings.userId, userNovelRatings.sourceId, userNovelRatings.novelId],
      set: { rating: sql`excluded.rating`, updatedAt: sql`now()` },
    });
    const { ratingsGiven } = await loadActivityCounts(row.id);
    return c.json({ success: true, rating, ratingsGiven });
  } catch {
    console.warn(JSON.stringify({ event: 'profile.rating', requestId: c.get('requestId') ?? 'no-id', outcome: 'unavailable' }));
    noteDbFailure();
    return c.json({ success: false, code: 'storage_unavailable', error: 'account storage unavailable' }, 503);
  }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Read the window aggregate out of the `jsonb_build_object` subquery.
 *
 * Trust-nothing: a driver that hands back the JSON as text, or a NULL object
 * from an empty group, degrades to "no reading, no seal" (tier 0) instead of
 * throwing inside a read-only route.
 */
function activityWindowTotals(value: unknown): { seconds: number; words: number } {
  const raw = (typeof value === 'string' ? safeJsonParse(value) : value) as { s?: unknown; w?: unknown } | null;
  return { seconds: Number(raw?.s ?? 0) || 0, words: Number(raw?.w ?? 0) || 0 };
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// Public projection: identical to the private one except the `email` key is
// ABSENT (never null) so a publicly cacheable body cannot leak PII. Handled by
// the shared projection's own switch rather than by destructuring it away here.
function toPublicSafe(u: any) {
  return projectAccount(u, { includeEmail: false });
}

/**
 * Resolve a public `:id` (users.id UUID or users.externalId) to the users row.
 * UUID-shaped input hits BOTH key spaces in one round trip; the ORDER BY keeps
 * the documented precedence (id match sorts above an externalId-only match),
 * which is why comment author chips carrying the UUID stay on the fast path.
 * A UUID-shaped externalId still resolves — it just never shadows the real row.
 *
 * Shared by /:id/profile and /:id/comments so the two public routes can never
 * disagree about who an id refers to.
 */
async function resolvePublicUser(raw: string) {
  if (UUID_RE.test(raw)) {
    const rows = await db.select(PROFILE_USER_COLUMNS).from(users)
      .where(or(eq(users.id, raw), eq(users.externalId, raw)))
      .orderBy(sql`${users.id} = ${raw} DESC`)
      .limit(1);
    return rows[0] ?? null;
  }
  const [row] = await db.select(PROFILE_USER_COLUMNS).from(users).where(eq(users.externalId, raw)).limit(1);
  return row ?? null;
}

// GET /api/v1/users/:id/profile — public author card for comment avatar taps.
// No auth. :id accepts users.id (UUID) or users.externalId (google_<sub>, dev_<email>).
// Registered AFTER /me/profile so Hono never routes the literal `me` here.
profileRouter.get('/:id/profile', async (c) => {
  const raw = String(c.req.param('id') ?? '').trim();
  if (!raw) return c.json({ success: false, code: 'invalid_id', error: 'invalid user id' }, 400);
  // Memory fallback (no DB): non-prod resolves dev fixtures with zeroed stats;
  // production without storage fails closed.
  if (!isDbAvailable()) {
    if (getEnv().isProd) {
      return c.json({ success: false, code: 'account_unavailable', error: 'account storage unavailable' }, 503);
    }
    const mem = findMemoryUser(raw);
    if (!mem) return c.json({ success: false, code: 'user_not_found', error: 'user not found' }, 404);
    c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60');
    // activityTier is PRESENT here, not absent: a dev fixture has no reading
    // sessions, which is the same answer the DB branch gives for an empty
    // window (tier 0, no seal). A key that appears only on one branch teaches
    // the client two shapes for one card.
    return c.json({ success: true, user: toPublicSafe(mem), stats: { commentsCount: 0, likesReceived: 0, totalChapters: 0, totalSeconds: 0, totalNovels: 0 }, level: 1, isPro: false, activityTier: 0, socialActivity: zeroSocialActivity() });
  }
  try {
    // UUID-first: comment author chips carry the users.id UUID (dominant tap path).
    // A UUID-shaped externalId still resolves via the externalId fallthrough.
    const row = await resolvePublicUser(raw);
    if (!row) return c.json({ success: false, code: 'user_not_found', error: 'user not found' }, 404);
    // ONE round trip for both aggregates, correlated over the resolved row:
    // the comments aggregate reads visible rows only (replies included,
    // pending/hidden/deleted excluded; orphaned user_id IS NULL rows never
    // match) and the level SUM runs through the SAME canonical ladder as
    // /me/profile. Only the level number is exposed — never minutes,
    // progress, or remaining time, which stay behind the readingStats contract.
    // GREATEST mirrors the per-row clamp in freeStore: a legacy v1 row with a
    // negative `seconds` contributes time in no projection.
    // Identifiers are hand-qualified (see the note on the /me/profile
    // aggregate): drizzle renders bare column names in select-list sql``.
    // The activity tier rides in the SAME statement as one more correlated
    // scan, so publishing the seal costs no extra round trip — which is the
    // point: the seal has to be here for any visitor, not behind a second call.
    // Both sums come out of ONE pass with FILTER rather than two subqueries, so
    // the extra work is one 7-day index range over a single reader's rows.
    // The all-time totals ride along in the same statement too: totalChapters
    // reuses the board's 'all' day bound with its completion rule, totalSeconds
    // reuses the same bound with the per-row clamp, and totalNovels counts
    // finished library rows (>= 90% progress, live only). Only the published
    // level number is exposed — never minutes, progress, or remaining time.
    const window = activityTierWindow();
    const inWindow = sql`"reading_sessions"."read_day" >= ${window.startDay} AND "reading_sessions"."read_day" <= ${window.endDay}`;
    const allWindow = leaderboardWindow('all');
    const inAllWindow = sql`"reading_sessions"."read_day" >= ${allWindow.from} AND "reading_sessions"."read_day" <= ${allWindow.to}`;
    // FILTER binds to the aggregate call DIRECTLY — `COALESCE(SUM(x) FILTER
    // (...), 0)` is a syntax error (42601), so the filtered aggregate is
    // parenthesized first and the empty-group NULL is coalesced outside it.
    // Written the other way round the whole public card 503s, which is why the
    // assertions in profile.postgres.test.ts read the SQL rather than a fake.
    const windowedSum = (column: 'seconds' | 'words') =>
      sql<number>`COALESCE((SUM(GREATEST("reading_sessions".${sql.raw(column)}, 0)) FILTER (WHERE ${inWindow})), 0)`;
    const [pub] = await db.select({
      commentsCount: sql<number>`(SELECT COUNT(*) FROM "comments" WHERE "comments"."user_id" = "users"."id" AND "comments"."status" = 'visible')`,
      likesReceived: sql<number>`(SELECT COALESCE(SUM("comments"."likes_count"), 0) FROM "comments" WHERE "comments"."user_id" = "users"."id" AND "comments"."status" = 'visible')`,
      seconds: sql<number>`(SELECT COALESCE(SUM(GREATEST("reading_sessions"."seconds", 0)), 0) FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id")`,
      activityWindow: sql<unknown>`(SELECT jsonb_build_object('s', ${windowedSum('seconds')}, 'w', ${windowedSum('words')}) FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id")`,
      totalChapters: sql<number>`(SELECT COUNT(DISTINCT ("reading_sessions"."novel_id", "reading_sessions"."chapter_id")) FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id" AND "reading_sessions"."completion_signal_present" AND "reading_sessions"."progress_percent" >= ${COMPLETION_THRESHOLD} AND BTRIM("reading_sessions"."novel_id") <> '' AND "reading_sessions"."chapter_id" > 0 AND ${inAllWindow})`,
      totalSeconds: sql<number>`(SELECT COALESCE(SUM(GREATEST("reading_sessions"."seconds", 0)), 0) FROM "reading_sessions" WHERE "reading_sessions"."user_id" = "users"."id" AND ${inAllWindow})`,
      totalNovels: sql<number>`(SELECT COUNT(*) FROM "user_library" WHERE "user_library"."user_id" = "users"."id" AND "user_library"."deleted_at" IS NULL AND "user_library"."progress_percent" >= 90)`,
    }).from(users).where(eq(users.id, row.id));
    const commentsCount = Number(pub?.commentsCount ?? 0);
    const likesReceived = Number(pub?.likesReceived ?? 0);
    const totalChapters = Number(pub?.totalChapters ?? 0);
    const totalSeconds = Number(pub?.totalSeconds ?? 0);
    const totalNovels = Number(pub?.totalNovels ?? 0);
    const level = getLevelFromSeconds(Number(pub?.seconds ?? 0)).level;
    // The seal the app draws on the card. The ladder itself is NOT restated
    // here — activityTierFromWindowTotals owns it, and this route only reports
    // the window totals. Free-origin rows carry no read_day, so the bounds drop
    // them and a Free reader honestly reads tier 0 (no seal) instead of the
    // route inventing a day dimension the server never received.
    const activityTotals = activityWindowTotals(pub?.activityWindow);
    const activityTier = activityTierFromWindowTotals(activityTotals.seconds, activityTotals.words);
    // Pro seal: the effective plan off the already-resolved row (fail-closed:
    // a lapsed expiry reads free). Boolean only — no clocks leave the server.
    const isPro = effectiveReadingPlan(row, Date.now()) === 'pro';
    // `level`, `isPro` and `activityTier` are all properties of the READER, not
    // of the caller, so the body stays publicly cacheable and shared: no
    // `Vary: Authorization` and no per-caller key. The rolling window makes the
    // seal at most ~2 minutes stale under stale-while-revalidate, the same
    // freshness the level and the Pro flag already accepted.
    c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60');
    return c.json({ success: true, user: toPublicSafe(row), stats: { commentsCount, likesReceived, totalChapters, totalSeconds, totalNovels }, level, isPro, activityTier, socialActivity: await loadSocialActivity(row.id) });
  } catch (error) {
    // Read-only route: see the note on /me/profile — a failed read must not
    // trip the write-side breaker.
    console.warn(JSON.stringify({ event: 'profile.storage', requestId: c.get('requestId') ?? 'no-id', outcome: 'unavailable' }));
    return c.json({ success: false, code: 'account_unavailable', error: 'account storage unavailable' }, 503);
  }
});

// ---------------------------------------------------------------------------
// GET /api/v1/users/:id/comments — a user's own comments inside ONE novel.
//
// Backs the commenter-profile list on server novels. Served from the same
// public router as /:id/profile and deliberately scoped by `novelId` so the
// list can never contradict the reader's current context.
//
// Visibility rules are pinned to match /:id/profile exactly — visible only,
// replies included — because the hero shows that aggregate. If the two ever
// disagreed, the screen would claim a count its own list does not support.
// ---------------------------------------------------------------------------

const authorCommentsQuerySchema = z.object({
  novelId: z.string().trim().min(1).max(100),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

// Registered AFTER /:id/profile. Both are `/:id/...`; Hono matches on the full
// path shape, and this one carries a second segment.
profileRouter.get('/:id/comments', optionalAuth, async (c) => {
  const raw = String(c.req.param('id') ?? '').trim();
  if (!raw) return c.json({ success: false, code: 'invalid_id', error: 'invalid user id' }, 400);

  const parsed = authorCommentsQuerySchema.safeParse({
    novelId: c.req.query('novelId'),
    cursor: c.req.query('cursor'),
    limit: c.req.query('limit'),
  });
  if (!parsed.success) {
    return c.json({ success: false, code: 'invalid_query', error: 'استعلام غير صالح', issues: parsed.error.issues }, 400);
  }
  const { novelId, cursor: cursorRaw, limit } = parsed.data;

  let cursor: RootsCursor | undefined;
  if (cursorRaw) {
    const d = decodeCursor(cursorRaw);
    if (!d) return c.json({ success: false, code: 'invalid_cursor', error: 'مؤشر ترقيم غير صالح' }, 400);
    cursor = d;
  }

  if (!isDbAvailable()) {
    if (getEnv().isProd) {
      return c.json({ success: false, code: 'account_unavailable', error: 'account storage unavailable' }, 503);
    }
    return c.json({ success: true, total: 0, data: [], pagination: { limit, nextCursor: null, hasMore: false } });
  }

  try {
    const row = await resolvePublicUser(raw);
    if (!row) return c.json({ success: false, code: 'user_not_found', error: 'user not found' }, 404);

    // Keyset pagination on (created_at DESC, id DESC) — the same ordering the
    // `comments_user (user_id, created_at DESC, id DESC)` index provides, so
    // this stays an index scan rather than a sort as the table grows.
    const cursorCond = cursor
      ? or(
          lt(comments.createdAt, new Date(cursor.t)),
          and(eq(comments.createdAt, new Date(cursor.t)), lt(comments.id, cursor.i)),
        )
      : undefined;

    const where = and(
      eq(comments.userId, row.id),
      eq(comments.novelId, novelId),
      eq(comments.status, 'visible'),
      cursorCond,
    );

    // One extra row is the hasMore probe; no second COUNT query on page 2+.
    // `chapterTitle` comes from a LEFT join on (novel_id, chapter_number),
    // which `novel_chapter_idx` makes unique per novel — so the join can never
    // multiply a row and the keyset boundary below stays correct. A novel-level
    // comment has chapter_number NULL, so the join yields NULL and the client
    // falls back to the novel title.
    const rows = await db
      .select({ row: comments, novelTitle: novels.title, chapterTitle: chapters.title })
      .from(comments)
      .innerJoin(novels, eq(novels.id, comments.novelId))
      .leftJoin(
        chapters,
        and(eq(chapters.novelId, comments.novelId), eq(chapters.chapterNumber, comments.chapterNumber)),
      )
      .where(where)
      .orderBy(desc(comments.createdAt), desc(comments.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1]?.row;

    // Same ISO coercion the comments route applies, so a malformed clock is
    // dropped rather than serialized as junk the client would try to format.
    const createdAt = toIso(row.createdAt) ?? undefined;

    // One author for the whole page, so it is projected once. The card fields
    // mirror what buildAuthorLookup puts on a comments row (comments.ts), so
    // the commenter sheet gets the same first-paint data whichever route fed
    // the list. Absent keys are omitted rather than nulled, same as there.
    const _dec = stripGatedCustoms(
      parseProfileDecorations((row as any).profileDecorations),
      effectiveReadingPlan(row as any, Date.now()) === 'pro',
    );
    const authorDecorations = _dec && !isEmptyDecorations(_dec) ? _dec : undefined;
    const author: ApiAuthor = {
      id: String(row.id),
      name: row.displayName || row.username || 'مستخدم',
      ...(row.avatarUrl ? { avatarUrl: row.avatarUrl } : {}),
      ...(row.username ? { username: row.username } : {}),
      ...(row.bannerUrl ? { bannerUrl: row.bannerUrl } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(authorDecorations ? { decorations: authorDecorations } : {}),
    };

    // Liked-by-me batch, so a card the reader already voted on renders filled
    // instead of re-showing an empty heart and inviting a second vote. Same
    // one-query shape as the roots list (comments.ts), and gated the same way:
    // the route is publicly cacheable, so a per-caller answer must vary the
    // cache key rather than be baked into a shared response.
    const liked = new Set<string>();
    const profileCaller = getEnv().syncOpen ? null : await getCaller(c);
    if (profileCaller?.row && page.length) {
      const vrows = await db.select({ commentId: commentVotes.commentId })
        .from(commentVotes)
        .where(and(eq(commentVotes.userId, profileCaller.row.id), inArray(commentVotes.commentId, page.map((r) => r.row.id))));
      for (const v of vrows) liked.add(String(v.commentId));
    }

    // "Replying to <name>: <body>" for every reply on the page. Without it a
    // reply card gives the reader no way to tell a reply-to-a-reply from a
    // reply-to-the-comment — the exact ambiguity the reader view already
    // resolves. Two batched queries (parents, then their authors) rather than
    // one per row, mirroring buildAuthorLookup in comments.ts.
    const parentIds = [...new Set(page.map(({ row: r }) => r.parentId).filter((v): v is number => v != null))];
    const parentById = new Map<number, { name: string; body: string }>();
    if (parentIds.length) {
      const prows = await db
        .select({ id: comments.id, userId: comments.userId, body: comments.body, status: comments.status })
        .from(comments)
        .where(inArray(comments.id, parentIds));
      const lookup = await buildAuthorLookup(prows.map((p) => p.userId).filter((v): v is string => !!v));
      for (const p of prows) {
        // A deleted parent is quoted by its author alone; quoting "[محذوف]"
        // would read as the parent having said that.
        parentById.set(p.id, {
          name: p.userId ? (lookup.get(p.userId)?.name ?? 'مستخدم') : 'مستخدم محذوف',
          body: p.status === 'deleted' ? '' : p.body,
        });
      }
    }

    const data = page.map(({ row: r, novelTitle, chapterTitle }) => ({
      ...toApi(r, author, (liked.has(String(r.id)) ? 1 : 0) as 1 | -1 | 0),
      // The host already holds the author's identity and avatar; the novel
      // title is included because the list is novel-scoped and the client
      // renders a chapter label, not a novel one.
      novelTitle,
      // The chapter's own title, so the client can label a card
      // "<number> - <title>" instead of a bare number. Null for a novel-level
      // comment or a chapter that was removed from the book.
      chapterTitle: chapterTitle ?? null,
      // Omitted (not null) when the row is top-level, so the client can branch
      // on presence. Absent-tolerant on the client until this ships.
      ...(r.parentId != null && parentById.get(r.parentId)
        ? {
            replyToAuthor: parentById.get(r.parentId)!.name,
            replyToBody: parentById.get(r.parentId)!.body,
          }
        : {}),
    }));

    const nextCursor =
      hasMore && last
        ? encodeCursor({ t: new Date(last.createdAt as unknown as string).getTime(), i: last.id })
        : null;

    // The body now carries per-caller `myVote`, so a signed-in reader's answer
    // must never be served to anyone else from a shared cache. Anonymous reads
    // stay publicly cacheable and carry myVote=0 for everyone, so the same
    // policy as the roots list (comments.ts:601) applies here.
    if (profileCaller?.row) {
      c.header('Cache-Control', 'private, max-age=30, stale-while-revalidate=60');
      c.header('Vary', 'Authorization');
    } else {
      c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=60');
    }
    return c.json({
      success: true,
      // Null on cursor pages, matching /novels/:id/comments: the badge/count
      // comes from /:id/profile, so a COUNT per page would be wasted work.
      total: cursor ? null : rows.length,
      data,
      pagination: { limit, nextCursor, hasMore },
    });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'profile.comments', requestId: c.get('requestId') ?? 'no-id', outcome: 'unavailable' }));
    return c.json({ success: false, code: 'account_unavailable', error: 'account storage unavailable' }, 503);
  }
});
