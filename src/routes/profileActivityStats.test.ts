import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import { identityDb, productionBindings } from '../test/identityDb.js';
import { setWorkerEnv } from '../config/env.js';
import { eq } from 'drizzle-orm';
import { users } from '../database/schema.js';
import { freeProjection, proProjection } from '../features/readingSync/contracts.js';

const holder = vi.hoisted(() => ({ fake: null as ReturnType<typeof identityDb> | null }));
vi.mock('../database/db.js', () => ({
  db: new Proxy({}, { get: (_t, key) => (holder.fake!.db as any)[key] }),
  isDbAvailable: () => holder.fake!.isDbAvailable(), noteDbFailure: () => holder.fake!.noteDbFailure(),
}));

let app: Hono;
const fake = () => holder.fake!;
const claims = (sub: string, email: string) => ({ sub, email, aud: 'web-client',
  iss: 'accounts.google.com', email_verified: true, exp: Math.floor(Date.now() / 1000) + 600 });

async function loginAs(sub: string, email: string) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(claims(sub, email))));
  const res = await app.request('/auth/google', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, idToken: 'google-token' }) });
  return (await res.json() as any).token as string;
}

async function me(email: string) {
  const row = fake().rows.find((r) => r.email === email);
  if (!row) throw new Error('test setup: login did not persist a user row');
  return row;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

beforeEach(async () => {
  holder.fake = identityDb();
  vi.stubGlobal('__WORKER_ENV__', undefined); setWorkerEnv(productionBindings);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { authRouter } = await import('./auth.js');
  const { profileRouter } = await import('./profile.js');
  app = new Hono().use('*', requestId()).route('/auth', authRouter).route('/users', profileRouter);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('activity stats projections', () => {
  it('preserves commentsWritten/ratingsGiven through both projections', () => {
    const free = freeProjection({
      level: 1, levelProgress: 0, totalSecondsRead: 0, uniqueInAppCompletedChapters: 0,
      commentsWritten: 7, ratingsGiven: 3,
    });
    expect(free).toMatchObject({ commentsWritten: 7, ratingsGiven: 3 });
    const pro = proProjection({
      asOfDay: '2026-09-25', level: 1, tier: 1, levelProgress: 0,
      remainingTime: { seconds: 3600, minutes: 60 }, totalSecondsRead: 0,
      currentStreakDays: 0, longestStreakDays: 0, totalWords: 0, uniqueInAppCompletedChapters: 0,
      last7DaysActivity: Array.from({ length: 7 }, () => ({ date: '2026-09-25', activeSeconds: 0 })),
      yearlyActivity: {}, hourlyDistribution: Array.from({ length: 24 }, () => 0),
      mostReadNovels: [], mostReadNovelsTruncated: false, completedNovels: [],
      commentsWritten: 9, ratingsGiven: 4,
    });
    expect(pro).toMatchObject({ commentsWritten: 9, ratingsGiven: 4 });
  });
});

describe('POST /users/me/activity/comment', () => {
  it('records an external comment once and is idempotent on clientEventId', async () => {
    const token = await loginAs('act-1', 'act1@test.com');
    const body = { sourceId: 'ext:example', novelId: 'novel-1', clientEventId: 'evt-1' };
    const first = await app.request('/users/me/activity/comment', { method: 'POST', headers: auth(token), body: JSON.stringify(body) });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true, commentsWritten: 1 });

    const dup = await app.request('/users/me/activity/comment', { method: 'POST', headers: auth(token), body: JSON.stringify(body) });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ success: true, commentsWritten: 1 });
    expect(fake().externalCommentRows).toHaveLength(1);
  });

  it('rejects internal:published to avoid double-counting server comments', async () => {
    const token = await loginAs('act-2', 'act2@test.com');
    const res = await app.request('/users/me/activity/comment', {
      method: 'POST', headers: auth(token),
      body: JSON.stringify({ sourceId: 'internal:published', novelId: 'server-1', clientEventId: 'evt-x' }),
    });
    expect(res.status).toBe(400);
    expect(fake().externalCommentRows).toHaveLength(0);
  });

  it('requires auth and a valid body', async () => {
    const token = await loginAs('act-3', 'act3@test.com');
    expect((await app.request('/users/me/activity/comment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: 'ext:example', novelId: 'n', clientEventId: 'e' }),
    })).status).toBe(401);
    const bad = await app.request('/users/me/activity/comment', {
      method: 'POST', headers: auth(token), body: JSON.stringify({ sourceId: 'ext:example' }),
    });
    expect(bad.status).toBe(400);
    const empty = await app.request('/users/me/activity/comment', {
      method: 'POST', headers: auth(token),
      body: JSON.stringify({ sourceId: '', novelId: 'n', clientEventId: 'e' }),
    });
    expect(empty.status).toBe(400);
    expect(fake().externalCommentRows).toHaveLength(0);
  });
});

describe('PUT /users/me/ratings', () => {
  it('upserts per (sourceId, novelId) and counts distinct ratings across server and extension novels', async () => {
    const token = await loginAs('rate-1', 'rate1@test.com');
    const put = (sourceId: string, novelId: string, rating: number) => app.request('/users/me/ratings', {
      method: 'PUT', headers: auth(token), body: JSON.stringify({ sourceId, novelId, rating }),
    });

    expect(await (await put('internal:published', 'server-1', 5)).json()).toEqual({ success: true, rating: 5, ratingsGiven: 1 });
    expect(await (await put('ext:example', 'ext-1', 4)).json()).toEqual({ success: true, rating: 4, ratingsGiven: 2 });
    // Same novel again with a new value: upsert, not a second distinct rating.
    expect(await (await put('ext:example', 'ext-1', 2)).json()).toEqual({ success: true, rating: 2, ratingsGiven: 2 });
    expect(fake().ratingRows).toHaveLength(2);
    expect(fake().ratingRows.find((r) => r.novelId === 'ext-1')?.rating).toBe(2);
    // Same novelId under a different source is a distinct rating.
    expect(await (await put('ext:other', 'ext-1', 3)).json()).toEqual({ success: true, rating: 3, ratingsGiven: 3 });
  });

  it('rejects out-of-range ratings and requires auth', async () => {
    const token = await loginAs('rate-2', 'rate2@test.com');
    for (const rating of [0, 6, 2.5, '5']) {
      const res = await app.request('/users/me/ratings', {
        method: 'PUT', headers: auth(token),
        body: JSON.stringify({ sourceId: 'ext:example', novelId: 'n', rating }),
      });
      expect(res.status).toBe(400);
    }
    expect((await app.request('/users/me/ratings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: 'ext:example', novelId: 'n', rating: 5 }),
    })).status).toBe(401);
    expect(fake().ratingRows).toHaveLength(0);
  });
});

describe('GET /users/me/profile?readingStatsVersion=2 activity counts', () => {
  it('defaults both counts to 0 for a fresh Free account', async () => {
    const token = await loginAs('fresh-1', 'fresh1@test.com');
    const body: any = await (await app.request('/users/me/profile?readingStatsVersion=2', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.readingStats).toMatchObject({ commentsWritten: 0, ratingsGiven: 0 });
  });

  it('sums visible server comments + external comments on Free, and counts seeded ratings', async () => {
    const token = await loginAs('sum-1', 'sum1@test.com');
    const user = await me('sum1@test.com');
    fake().seedComments([
      { userId: user.id, status: 'visible' },
      { userId: user.id, status: 'visible' },
      { userId: user.id, status: 'hidden' },
      { userId: user.id, status: 'pending' },
    ]);
    fake().seedExternalComments([
      { userId: user.id, clientEventId: 'seed-a' },
      { userId: user.id, clientEventId: 'seed-b' },
    ]);
    await app.request('/users/me/activity/comment', {
      method: 'POST', headers: auth(token),
      body: JSON.stringify({ sourceId: 'ext:example', novelId: 'ext-9', clientEventId: 'evt-live' }),
    });
    fake().seedRatings([
      { userId: user.id, sourceId: 'internal:published', novelId: 'server-1', rating: 5 },
      { userId: user.id, sourceId: 'ext:example', novelId: 'ext-1', rating: 4 },
    ]);

    const body: any = await (await app.request('/users/me/profile?readingStatsVersion=2', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.plan).toBe('free');
    expect(body.readingStats.commentsWritten).toBe(5);
    expect(body.readingStats.ratingsGiven).toBe(2);
  });

  it('includes both counts on the Pro payload', async () => {
    const token = await loginAs('pro-1', 'pro1@test.com');
    const user = await me('pro1@test.com');
    await fake().db.update(users)
      .set({ readingStatsPlan: 'pro', readingStatsPlanExpiresAt: Date.now() + 86_400_000 })
      .where(eq(users.id, user.id));
    fake().seedComments([{ userId: user.id, status: 'visible' }]);
    fake().seedExternalComments([{ userId: user.id, clientEventId: 'pro-a' }]);
    fake().seedRatings([{ userId: user.id, sourceId: 'ext:example', novelId: 'ext-1', rating: 5 }]);

    const body: any = await (await app.request('/users/me/profile?readingStatsVersion=2', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.plan).toBe('pro');
    expect(body.readingStats.commentsWritten).toBe(2);
    expect(body.readingStats.ratingsGiven).toBe(1);
  });

  it('keeps the legacy (no version) payload free of readingStats', async () => {
    const token = await loginAs('legacy-1', 'legacy1@test.com');
    const user = await me('legacy1@test.com');
    fake().seedComments([{ userId: user.id, status: 'visible' }]);
    const body: any = await (await app.request('/users/me/profile', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body).not.toHaveProperty('readingStats');
    expect(body.stats).toMatchObject({ library: 0, sessions: 0 });
  });
});
