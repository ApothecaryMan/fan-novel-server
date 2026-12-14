import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import { identityDb, productionBindings } from '../test/identityDb.js';
import { setWorkerEnv } from '../config/env.js';
import { users } from '../database/schema.js';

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

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

const ZEROS = {
  likesReceived: [0, 0, 0],
  comments: [0, 0, 0],
  replies: [0, 0, 0],
  likesGiven: [0, 0, 0],
  wordsWritten: [0, 0, 0],
};

const EXPECTED = {
  likesReceived: [1, 2, 3],
  comments: [1, 2, 3],
  replies: [1, 2, 3],
  likesGiven: [1, 2, 3],
  wordsWritten: [5, 9, 13],
};

const OTHER_UUID = '55555555-5555-4555-8555-555555555555';
const THIRD_UUID = '66666666-6666-4666-8666-666666666666';

async function seedOtherUsers() {
  await fake().db.insert(users).values({ id: OTHER_UUID, externalId: 'google_other_sa',
    email: 'other-sa@test.com', displayName: 'Other', role: 'reader' }).returning();
  await fake().db.insert(users).values({ id: THIRD_UUID, externalId: 'google_third_sa',
    email: 'third-sa@test.com', displayName: 'Third', role: 'reader' }).returning();
}

async function seedActivity(userId: string) {
  const roots = fake().seedComments([
    { userId, status: 'visible', body: 'hello world foo', createdAt: daysAgo(1) },
    { userId, status: 'visible', body: 'مرحبا بالعالم هذا تعليق', createdAt: daysAgo(10) },
    { userId, status: 'visible', body: 'one', createdAt: daysAgo(100) },
    { userId, status: 'visible', body: 'old words here', createdAt: daysAgo(400) },
    { userId, status: 'hidden', body: 'hidden words should not count at all', createdAt: daysAgo(1) },
    { userId, status: 'pending', body: 'pending words', createdAt: daysAgo(1) },
    { userId, status: 'deleted', body: 'deleted words', createdAt: daysAgo(1) },
  ]);
  const replies = fake().seedComments([
    { userId, status: 'visible', body: 'reply words', parentId: roots[0].id, createdAt: daysAgo(2) },
    { userId, status: 'visible', body: '   ', parentId: roots[0].id, createdAt: daysAgo(20) },
    { userId, status: 'visible', body: '  spaced   out  words ', parentId: roots[1].id, createdAt: daysAgo(200) },
    { userId, status: 'hidden', body: 'hidden reply words', parentId: roots[0].id, createdAt: daysAgo(1) },
  ]);
  const others = fake().seedComments([
    { userId: OTHER_UUID, status: 'visible', body: 'other comment', createdAt: daysAgo(300) },
    { userId: OTHER_UUID, status: 'visible', body: 'other second', createdAt: daysAgo(15) },
    { userId: OTHER_UUID, status: 'visible', body: 'other third', createdAt: daysAgo(150) },
    { userId: OTHER_UUID, status: 'hidden', body: 'other hidden', createdAt: daysAgo(1) },
    { userId: OTHER_UUID, status: 'visible', body: 'other downvoted', createdAt: daysAgo(1) },
    { userId: OTHER_UUID, status: 'visible', body: 'other very old', createdAt: daysAgo(1) },
  ]);

  fake().seedVotes([
    { userId: OTHER_UUID, commentId: roots[2].id, value: 1, createdAt: daysAgo(1) },
    { userId: OTHER_UUID, commentId: roots[0].id, value: 1, createdAt: daysAgo(10) },
    { userId: THIRD_UUID, commentId: roots[1].id, value: 1, createdAt: daysAgo(100) },
    { userId: THIRD_UUID, commentId: roots[2].id, value: -1, createdAt: daysAgo(1) },
    { userId: OTHER_UUID, commentId: roots[4].id, value: 1, createdAt: daysAgo(1) },
    { userId: THIRD_UUID, commentId: roots[0].id, value: 1, createdAt: daysAgo(400) },
    { userId, commentId: others[0].id, value: 1, createdAt: daysAgo(2) },
    { userId, commentId: others[1].id, value: 1, createdAt: daysAgo(15) },
    { userId, commentId: others[2].id, value: 1, createdAt: daysAgo(150) },
    { userId, commentId: others[3].id, value: 1, createdAt: daysAgo(1) },
    { userId, commentId: others[4].id, value: -1, createdAt: daysAgo(1) },
    { userId, commentId: others[5].id, value: 1, createdAt: daysAgo(400) },
  ]);
  return { roots, replies, others };
}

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

describe('socialActivity on /users/me/profile', () => {
  it('returns all zeros for a fresh account on the legacy payload', async () => {
    const token = await loginAs('sa-fresh', 'sa-fresh@test.com');
    const body: any = await (await app.request('/users/me/profile', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.socialActivity).toEqual(ZEROS);
    expect(Object.keys(body.socialActivity)).toEqual(['likesReceived', 'comments', 'replies', 'likesGiven', 'wordsWritten']);
    for (const bucket of Object.values<any[]>(body.socialActivity)) {
      expect(bucket).toHaveLength(3);
      for (const n of bucket) expect(Number.isInteger(n) && n >= 0).toBe(true);
    }
  });

  it('buckets cumulatively on the legacy payload (roots vs replies, words incl. Arabic, received/given)', async () => {
    const token = await loginAs('sa-leg-1', 'sa-leg@test.com');
    const me = fake().rows.find((r) => r.email === 'sa-leg@test.com')!;
    await seedOtherUsers();
    await seedActivity(me.id);
    const body: any = await (await app.request('/users/me/profile', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.socialActivity).toEqual(EXPECTED);
    expect(body).not.toHaveProperty('readingStats');
  });

  it('returns the same buckets on the v2 Free payload', async () => {
    const token = await loginAs('sa-free-1', 'sa-free@test.com');
    const me = fake().rows.find((r) => r.email === 'sa-free@test.com')!;
    await seedOtherUsers();
    await seedActivity(me.id);
    const body: any = await (await app.request('/users/me/profile?readingStatsVersion=2', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.plan).toBe('free');
    expect(body.socialActivity).toEqual(EXPECTED);
    expect(body.readingStats).not.toHaveProperty('socialActivity');
  });

  it('returns the same buckets on the v2 Pro payload', async () => {
    const token = await loginAs('sa-pro-1', 'sa-pro@test.com');
    const me = fake().rows.find((r) => r.email === 'sa-pro@test.com')!;
    await fake().db.update(users)
      .set({ readingStatsPlan: 'pro', readingStatsPlanExpiresAt: Date.now() + 86_400_000 })
      .where(eq(users.id, me.id));
    await seedOtherUsers();
    await seedActivity(me.id);
    const body: any = await (await app.request('/users/me/profile?readingStatsVersion=2', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.plan).toBe('pro');
    expect(body.socialActivity).toEqual(EXPECTED);
  });

  it('counts a like cast within 7d on an older visible comment in the week bucket', async () => {
    const token = await loginAs('sa-old-1', 'sa-old@test.com');
    const me = fake().rows.find((r) => r.email === 'sa-old@test.com')!;
    await seedOtherUsers();
    const [oldRoot] = fake().seedComments([
      { userId: me.id, status: 'visible', body: 'old root', createdAt: daysAgo(300) },
    ]);
    fake().seedVotes([{ userId: OTHER_UUID, commentId: oldRoot.id, value: 1, createdAt: daysAgo(1) }]);
    const body: any = await (await app.request('/users/me/profile', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.socialActivity.likesReceived).toEqual([1, 1, 1]);
    expect(body.socialActivity.comments).toEqual([0, 0, 1]);
    expect(body.socialActivity.wordsWritten).toEqual([0, 0, 2]);
  });

  it('does not leak another user activity into the caller buckets', async () => {
    const token = await loginAs('sa-leak-1', 'sa-leak@test.com');
    const me = fake().rows.find((r) => r.email === 'sa-leak@test.com')!;
    await seedOtherUsers();
    await seedActivity(OTHER_UUID);
    const body: any = await (await app.request('/users/me/profile', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(body.socialActivity).toEqual(ZEROS);
    expect(me.id).not.toBe(OTHER_UUID);
  });
});

describe('socialActivity on /users/:id/profile (public)', () => {
  it('returns all zeros for a profiled user with no activity', async () => {
    await seedOtherUsers();
    const body: any = await (await app.request(`/users/${OTHER_UUID}/profile`)).json();
    expect(body.socialActivity).toEqual(ZEROS);
  });

  it('returns the same accurate buckets as the private payload, by UUID and externalId', async () => {
    const PUBLIC_UUID = '77777777-7777-4777-8777-777777777777';
    await seedOtherUsers();
    await fake().db.insert(users).values({ id: PUBLIC_UUID, externalId: 'google_public_sa',
      email: 'public-sa@test.com', displayName: 'Public', role: 'reader' }).returning();
    await seedActivity(PUBLIC_UUID);
    const byUuid: any = await (await app.request(`/users/${PUBLIC_UUID}/profile`)).json();
    const byExt: any = await (await app.request(`/users/google_public_sa/profile`)).json();
    expect(byUuid.socialActivity).toEqual(EXPECTED);
    expect(byExt.socialActivity).toEqual(EXPECTED);
    expect(byUuid.user).not.toHaveProperty('email');
  });
});
