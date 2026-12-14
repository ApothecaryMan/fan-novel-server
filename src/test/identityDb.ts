import { vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { comments, readingSessions, userExternalComments, userNovelRatings, users } from '../database/schema.js';
import { activityTierWindow } from '../features/readingSync/calculations.js';

type Row = typeof users.$inferSelect;

export interface FakeCommentSeed {
  userId: string | null;
  status: string;
  likesCount?: number | null;
  id?: number;
  body?: string;
  parentId?: number | null;
  createdAt?: Date | string | number;
}

export interface FakeVoteSeed {
  commentId: number;
  userId: string;
  value?: number;
  createdAt?: Date | string | number;
}

export interface FakeSessionSeed {
  userId: string;
  seconds: number;
  readDay?: string;
  words?: number;
}

export interface FakeLibrarySeed {
  userId: string;
  /** Soft-deleted rows (non-null) are excluded, mirroring `deleted_at IS NULL`. */
  deletedAt?: number | null;
}

export interface FakeHistorySeed {
  userId: string;
}

export interface FakeExternalCommentSeed {
  userId: string;
  sourceId?: string;
  novelId?: string;
  clientEventId?: string;
}

export interface FakeRatingSeed {
  userId: string;
  sourceId: string;
  novelId: string;
  rating: number;
}

export function identityDb() {
  const rows: Row[] = [];
  const commentRows: { id: number; userId: string | null; status: string; likesCount: number | null; body: string; parentId: number | null; createdAt: Date }[] = [];
  const voteRows: { commentId: number; userId: string; value: number; createdAt: Date }[] = [];
  let commentSeq = 0;
  const sessionRows: { userId: string; seconds: number; readDay?: string; words?: number }[] = [];
  const libraryRows: { userId: string; deletedAt?: number | null }[] = [];
  const historyRows: { userId: string }[] = [];
  const externalCommentRows: { userId: string; sourceId: string; novelId: string; clientEventId: string }[] = [];
  const ratingRows: { userId: string; sourceId: string; novelId: string; rating: number; createdAt: Date; updatedAt: Date }[] = [];
  let externalSeq = 0;
  let unavailable = false;
  let failure: unknown = null;
  let nextInsertError: unknown = null;
  const dialect = new PgDialect();
  const USER_COL_KEYS = { google_subject: 'googleSubject', external_id: 'externalId', id: 'id',
    username: 'username', email: 'email', role: 'role',
    reading_stats_plan: 'readingStatsPlan',
    reading_stats_plan_expires_at: 'readingStatsPlanExpiresAt',
    stats_reset_at: 'statsResetAt' } as Record<string, keyof Row>;
  function matches(row: Row, condition?: SQL) {
    if (!condition) return true;
    const query = dialect.sqlToQuery(condition);
    // Each `"users"."<col>"` maps positionally to the same-index param
    // (drizzle emits $1, $2... in order). A top-level OR (the public user
    // resolver's id/externalId probe) matches when ANY pair hits; otherwise
    // every pair must hit. The resolver's ORDER BY is precedence-only and
    // ignored here — no fixture collides an id with another row's externalId.
    const cols = [...query.sql.matchAll(/"users"\."([a-z_]+)"/g)].map((m) => m[1]);
    const pairs = cols.map((column, i) => {
      const key = USER_COL_KEYS[column ?? ''];
      if (!key) throw new Error('unexpected test query');
      // Real `uuid =` comparison is case-insensitive (input is normalized);
      // `varchar` (external_id) is not. The fake must match each type, or an
      // uppercase UUID probe diverges (0 rows here, 1 row in Postgres).
      const actual = row[key] as unknown;
      const wanted = query.params[i] as unknown;
      if (column === 'id' && typeof actual === 'string' && typeof wanted === 'string') {
        return actual.toLowerCase() === wanted.toLowerCase();
      }
      return actual === wanted;
    });
    if (pairs.length === 0) throw new Error('unexpected test query');
    return /\bor\b/i.test(query.sql) ? pairs.some(Boolean) : pairs.every(Boolean);
  }
  // Parse a comments WHERE clause generically: each `"comments"."<col>"`
  // maps positionally to the same-index query param (drizzle emits $1, $2... in order).
  function commentFilter(condition?: SQL): { userId?: string | null; status?: string } {
    if (!condition) return {};
    const query = dialect.sqlToQuery(condition);
    const cols = [...query.sql.matchAll(/"comments"\."([a-z_]+)"/g)].map((m) => m[1]);
    const out: { userId?: string | null; status?: string } = {};
    cols.forEach((col, i) => {
      if (col === 'user_id') out.userId = query.params[i] as string | null;
      if (col === 'status') out.status = query.params[i] as string;
    });
    return out;
  }
  function check() { if (failure) throw failure; }
  function toDateValue(value: Date | string | number | undefined): Date {
    if (value instanceof Date) return value;
    if (typeof value === 'number') return new Date(value);
    if (typeof value === 'string') return new Date(value);
    return new Date();
  }
  function countWords(body: string): number {
    const trimmed = body.trim();
    return trimmed === '' ? 0 : trimmed.split(/\s+/u).length;
  }
  const executeMock = vi.fn(async (querySql: SQL) => {
    check();
    const parsed = dialect.sqlToQuery(querySql);
    if (!/comment_votes/.test(parsed.sql)) return [];
    const userId = parsed.params.find((p): p is string => typeof p === 'string');
    const now = Date.now();
    const thresholds = [7, 30, 365].map((d) => now - d * 86_400_000);
    const commentById = new Map(commentRows.map((c) => [c.id, c]));
    const mine = commentRows.filter((c) => c.userId === userId && c.status === 'visible' && c.createdAt.getTime() >= thresholds[2]);
    const countIn = (list: { createdAt: Date }[]) => thresholds.map((t) => list.filter((r) => r.createdAt.getTime() >= t).length);
    const wordsIn = (list: typeof mine) => thresholds.map((t) => list.filter((r) => r.createdAt.getTime() >= t).reduce((sum, r) => sum + countWords(r.body), 0));
    const roots = mine.filter((c) => c.parentId == null);
    const replies = mine.filter((c) => c.parentId != null);
    const given = voteRows.filter((v) => v.userId === userId && v.value === 1 && commentById.get(v.commentId)?.status === 'visible' && v.createdAt.getTime() >= thresholds[2]);
    const received = voteRows.filter((v) => {
      const c = commentById.get(v.commentId);
      return !!c && c.userId === userId && c.status === 'visible' && v.value === 1 && v.createdAt.getTime() >= thresholds[2];
    });
    const [lc7, lc30, lc365] = countIn(roots);
    const [lr7, lr30, lr365] = countIn(replies);
    const [lg7, lg30, lg365] = countIn(given);
    const [lrc7, lrc30, lrc365] = countIn(received);
    const [w7, w30, w365] = wordsIn(mine);
    return [{
      likes_received_7d: lrc7, likes_received_30d: lrc30, likes_received_365d: lrc365,
      comments_7d: lc7, comments_30d: lc30, comments_365d: lc365,
      replies_7d: lr7, replies_30d: lr30, replies_365d: lr365,
      likes_given_7d: lg7, likes_given_30d: lg30, likes_given_365d: lg365,
      words_written_7d: w7, words_written_30d: w30, words_written_365d: w365,
    }];
  });
  function query(table: unknown, condition?: SQL, fields?: unknown): any {
    const execute = async () => {
      check();
      // Unmodeled reads answer `[]` (see the insert NOTE): a count/sum over a
      // table with no fixtures is legitimately zero.
      const userIdFromCondition = (tableName: string): string | undefined => {
        if (!condition) return undefined;
        const parsed = dialect.sqlToQuery(condition);
        const cols = [...parsed.sql.matchAll(new RegExp(`"${tableName}"\\.\"([a-z_]+)\"`, 'g'))].map((m) => m[1]);
        const idx = cols.indexOf('user_id');
        return idx >= 0 ? parsed.params[idx] as string : undefined;
      };
      const isCountSelect = fields !== null && typeof fields === 'object' && fields !== undefined &&
        (['total', 'value', 'count'].some((k) => k in (fields as Record<string, unknown>)));
      if (table === userExternalComments) {
        const uid = userIdFromCondition('user_external_comments');
        const mine = externalCommentRows.filter((r) => uid === undefined || r.userId === uid);
        if (isCountSelect) return [{ total: mine.length, value: mine.length, count: mine.length }];
        return mine;
      }
      if (table === userNovelRatings) {
        const uid = userIdFromCondition('user_novel_ratings');
        const mine = ratingRows.filter((r) => uid === undefined || r.userId === uid);
        if (isCountSelect) return [{ total: mine.length, value: mine.length, count: mine.length }];
        return mine;
      }
      if (table === users) {
        // The resolver's OR probe (id/externalId) carries an ORDER BY that
        // ranks an id hit above an externalId-only hit. The fake honors the
        // same precedence so a UUID-shaped externalId can never shadow the
        // real row here either — a silently wrong row would be worse than a
        // loud divergence.
        let matched = rows.filter((r) => matches(r, condition));
        if (condition && /\bor\b/i.test(dialect.sqlToQuery(condition).sql)) {
          const probed = dialect.sqlToQuery(condition);
          const probedCols = [...probed.sql.matchAll(/"users"\."([a-z_]+)"/g)].map((m) => m[1]);
          const idParam = probed.params[probedCols.indexOf('id')];
          matched = [...matched].sort((a, b) => Number(b.id === idParam) - Number(a.id === idParam));
        }
        // The profile routes collapse their aggregates into scalar subqueries
        // over the resolved users row (one round trip). The fake answers the
        // same shape from fixtures: the matched row's id scopes the comment,
        // session, library, and history fixtures. Keys absent from the select
        // are still computed — the route only picks what it named, so extras
        // never leak. No matched row mirrors real Postgres exactly: a SELECT
        // over zero users rows returns zero rows, not one row of zeros.
        if (fields !== null && typeof fields === 'object' && fields !== undefined &&
          ['library', 'history', 'sessions', 'seconds', 'words', 'readDays',
            'commentsCount', 'likesReceived', 'activityWindow'].some((k) => k in (fields as Record<string, unknown>))) {
          if (matched.length === 0) return [];
          const userId = matched[0].id;
          const mine = commentRows.filter((cm) => cm.userId === userId && cm.status === 'visible');
          const mineSessions = sessionRows.filter((s) => s.userId === userId);
          // DISTINCT days newest-first, capped at 60 — mirrors the route's
          // days subquery (ORDER BY day DESC LIMIT 60).
          const readDays = [...new Set(mineSessions.map((s) => s.readDay).filter((d): d is string => typeof d === 'string' && d.length > 0))]
            .sort().reverse().slice(0, 60);
          // The rolling activity window. Its label bounds live inside the
          // route's select-list sql`` (they are FILTER arguments, not WHERE
          // terms), so the fake cannot read them off `condition`; it calls the
          // same exported window helper the route does. What the fake cannot
          // check is whether the SQL really applies them — that is what
          // profile.postgres.test.ts is for.
          const window = activityTierWindow();
          const inWindow = mineSessions.filter((s) => {
            const day = typeof s.readDay === 'string' ? s.readDay : '';
            return day >= window.startDay && day <= window.endDay;
          });
          return [{
            library: libraryRows.filter((l) => l.userId === userId && l.deletedAt == null).length,
            history: historyRows.filter((h) => h.userId === userId).length,
            sessions: mineSessions.length,
            seconds: mineSessions.reduce((sum, s) => sum + Math.max(0, s.seconds), 0),
            words: mineSessions.reduce((sum, s) => sum + Math.max(0, s.words ?? 0), 0),
            readDays,
            commentsCount: mine.length,
            likesReceived: mine.reduce((sum, cm) => sum + (cm.likesCount ?? 0), 0),
            activityWindow: {
              s: inWindow.reduce((sum, s) => sum + Math.max(0, s.seconds), 0),
              w: inWindow.reduce((sum, s) => sum + Math.max(0, s.words ?? 0), 0),
            },
          }];
        }
        return matched;
      }
      if (table === comments) {
        const filter = commentFilter(condition);
        const visible = commentRows.filter((cm) =>
          (filter.userId === undefined || cm.userId === filter.userId) &&
          (filter.status === undefined || cm.status === filter.status));
        if (fields !== null && typeof fields === 'object' && fields !== undefined &&
          ('commentsCount' in (fields as Record<string, unknown>) ||
           'likesReceived' in (fields as Record<string, unknown>))) {
          const commentsCount = visible.length;
          const likesReceived = visible.reduce((sum, cm) => sum + (cm.likesCount ?? 0), 0);
          return [{ commentsCount, likesReceived }];
        }
        if (fields !== null && typeof fields === 'object' && fields !== undefined &&
          (['total', 'value', 'count'].some((k) => k in (fields as Record<string, unknown>)))) {
          return [{ total: visible.length, value: visible.length, count: visible.length }];
        }
        return visible;
      }
      if (table === readingSessions) {
        // SUM(seconds) for one user; positional params like commentFilter.
        let userId: string | undefined;
        if (condition) {
          const parsed = dialect.sqlToQuery(condition);
          const cols = [...parsed.sql.matchAll(/"reading_sessions"\."([a-z_]+)"/g)].map((m) => m[1]);
          cols.forEach((col, i) => {
            if (col === 'user_id') userId = parsed.params[i] as string;
          });
        }
        const seconds = sessionRows
          .filter((s) => userId === undefined || s.userId === userId)
          .reduce((sum, s) => sum + Math.max(0, s.seconds), 0);
        return [{ seconds }];
      }
      return [];
    };
    const builder = {
      where: (value: SQL) => query(table, value, fields),
      // Honor the cap: the real LIMIT applies before rows are read. The
      // previous ignore-all behavior returned every match, which masked an
      // unbounded read wherever a route relies on `.limit(1)`.
      limit: (n: number) => execute().then((r: any[]) => r.slice(0, n)),
      orderBy: (_value: unknown) => builder,
      // Streak queries group by a day expression and HAVING-filter it. The
      // fake has no day fixtures, so the result is legitimately empty either
      // way; the chain must exist or the route would 503 on a TypeError.
      groupBy: (_value: unknown) => builder,
      having: (_value: unknown) => builder,
      then: (resolve: (value: any[]) => unknown, reject?: (reason: unknown) => unknown) => execute().then(resolve, reject),
    };
    return builder;
  }
  const insert = vi.fn((table: unknown) => ({ values: (value: any) => {
    const execute = async (): Promise<any> => {
      check();
      if (nextInsertError) { const error = nextInsertError; nextInsertError = null; throw error; }
      // NOTE: this fake models `users` only. A write to any other table is a
      // TEST BUG, not an empty result: a silent `[]` makes "the row was
      // written" indistinguishable from "the table is not modeled here", which
      // quietly weakens every storage assertion downstream. Reads of unmodeled
      // tables DO return `[]` (see query()), because "no rows" is a legitimate
      // answer for a count/sum aggregate on a table with no fixtures.
      if (table === userExternalComments) {
        const v = value as any;
        if (externalCommentRows.some((r) => r.userId === v.userId && r.clientEventId === v.clientEventId)) return [];
        const row = { id: ++externalSeq, userId: v.userId, sourceId: v.sourceId, novelId: v.novelId, clientEventId: v.clientEventId, createdAt: new Date() };
        externalCommentRows.push(row);
        return [row];
      }
      if (table === userNovelRatings) {
        const v = value as any;
        const existing = ratingRows.find((r) => r.userId === v.userId && r.sourceId === v.sourceId && r.novelId === v.novelId);
        if (existing) {
          existing.rating = v.rating;
          existing.updatedAt = new Date();
          return [existing];
        }
        const row = { userId: v.userId, sourceId: v.sourceId, novelId: v.novelId, rating: v.rating, createdAt: new Date(), updatedAt: new Date() };
        ratingRows.push(row);
        return [row];
      }
      if (table !== users) throw new Error('identityDb fake: unexpected insert into an unmodeled table');
      if (Array.isArray(value)) throw new Error('identityDb fake: multi-row users insert is not modeled');
      const row = { id: crypto.randomUUID(), email: null, googleSubject: null, externalId: null,
        username: null, displayName: null, passwordHash: null, avatarUrl: null, bannerUrl: null, bio: null,
        role: 'reader', isAuthor: false, isTranslator: false, createdAt: new Date(), updatedAt: new Date(), ...value } as Row;
      for (const key of ['externalId', 'googleSubject', 'email', 'username'] as const) {
        if (row[key] !== null && rows.some((existing) => existing[key] === row[key])) throw { code: '23505' };
      }
      rows.push(row); return [row];
    };
    // A conflicting insert is "no rows", not a throw: ON CONFLICT DO NOTHING is
    // exactly that. Both chain forms are supported, because drizzle supports
    // both — `.onConflictDoNothing(...)` awaited directly and
    // `.onConflictDoNothing(...).returning()`.
    const conflictTolerant = async () => {
      try { return await execute(); } catch (error) {
        if ((error as { code?: string }).code !== '23505') throw error;
        return [];
      }
    };
    return { returning: execute, onConflictDoUpdate: () => ({
      returning: execute,
      then: (resolve: (value: any[]) => unknown, reject?: (reason: unknown) => unknown) =>
        execute().then(resolve, reject),
    }), onConflictDoNothing: () => ({
      returning: execute,
      then: (resolve: (value: any[]) => unknown, reject?: (reason: unknown) => unknown) =>
        conflictTolerant().then(resolve, reject),
    }) };
  } }));
  const update = vi.fn((_table: unknown) => ({ set: (patch: Partial<Row>) => ({ where: (condition: SQL) => {
    const execute = async () => {
      check();
      const targets = rows.filter((row) => matches(row, condition));
      for (const target of targets) {
        for (const key of ['email', 'username'] as const) {
          if (patch[key] != null && rows.some((other) => other !== target && other[key] === patch[key])) throw { cause: { code: '23505' } };
        }
      }
      targets.forEach((target) => Object.assign(target, patch)); return targets;
    };
    return { returning: execute, then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) => execute().then(resolve, reject) };
  } }) }));
  const selectMock = vi.fn((fields?: unknown) => ({ from: (table: unknown) => query(table, undefined, fields) }));
  const database = { select: selectMock, selectDistinct: vi.fn((fields?: unknown) => ({ from: (table: unknown) => query(table, undefined, fields) })), insert, update, execute: executeMock };
  function seedComments(list: FakeCommentSeed[]) {
    const seeded: typeof commentRows = [];
    for (const item of list) {
      const row = {
        id: item.id ?? ++commentSeq,
        userId: item.userId,
        status: item.status,
        likesCount: item.likesCount ?? 0,
        body: item.body ?? '',
        parentId: item.parentId ?? null,
        createdAt: toDateValue(item.createdAt),
      };
      if (row.id > commentSeq) commentSeq = row.id;
      commentRows.push(row);
      seeded.push(row);
    }
    return seeded;
  }
  function seedVotes(list: FakeVoteSeed[]) {
    for (const item of list) {
      voteRows.push({ commentId: item.commentId, userId: item.userId, value: item.value ?? 1, createdAt: toDateValue(item.createdAt) });
    }
  }
  function seedSessions(list: FakeSessionSeed[]) {
    for (const item of list) {
      sessionRows.push({
        userId: item.userId,
        seconds: item.seconds,
        readDay: item.readDay,
        words: item.words ?? 0,
      });
    }
  }
  /** `user_library` fixtures. Omit `deletedAt` for a live row (IS NULL). */
  function seedLibrary(list: FakeLibrarySeed[]) {
    for (const item of list) libraryRows.push({ userId: item.userId, deletedAt: item.deletedAt ?? null });
  }
  /** `reading_history` fixtures. */
  function seedHistory(list: FakeHistorySeed[]) {
    for (const item of list) historyRows.push({ userId: item.userId });
  }
  function seedExternalComments(list: FakeExternalCommentSeed[]) {
    for (const item of list) {
      const clientEventId = item.clientEventId ?? `seed-${++externalSeq}`;
      if (externalCommentRows.some((r) => r.userId === item.userId && r.clientEventId === clientEventId)) continue;
      externalCommentRows.push({
        userId: item.userId,
        sourceId: item.sourceId ?? 'ext:example',
        novelId: item.novelId ?? 'ext-novel-1',
        clientEventId,
      });
    }
  }
  function seedRatings(list: FakeRatingSeed[]) {
    for (const item of list) {
      const existing = ratingRows.find((r) => r.userId === item.userId && r.sourceId === item.sourceId && r.novelId === item.novelId);
      if (existing) existing.rating = item.rating;
      else ratingRows.push({ ...item, createdAt: new Date(), updatedAt: new Date() });
    }
  }
  return {
    rows, commentRows, voteRows, sessionRows, libraryRows, historyRows, externalCommentRows, ratingRows,
    seedComments, seedVotes, seedSessions, seedLibrary, seedHistory, seedExternalComments, seedRatings, db: database,
    isDbAvailable: () => !unavailable, noteDbFailure: vi.fn(),
    unavailable: (value: boolean) => { unavailable = value; },
    fail: (value: unknown) => { failure = value; },
    failNextInsert: (value: unknown) => { nextInsertError = value; },
    reset: () => {
      rows.length = 0; commentRows.length = 0; voteRows.length = 0; sessionRows.length = 0;
      libraryRows.length = 0; historyRows.length = 0; externalCommentRows.length = 0; ratingRows.length = 0;
      commentSeq = 0;
      unavailable = false; failure = null; nextInsertError = null;
      insert.mockClear(); update.mockClear(); database.select.mockClear(); executeMock.mockClear();
    },
  };
}

export const productionBindings = {
  NODE_ENV: 'production', SYNC_OPEN: 'false', DATABASE_URL: 'postgresql://local:local@localhost/fixture',
  JWT_SECRET: 'fixture-production-signing-key-32-bytes-minimum', GOOGLE_WEB_CLIENT_ID: 'web-client', ADMIN_EMAILS: 'admin@test.com',
};
