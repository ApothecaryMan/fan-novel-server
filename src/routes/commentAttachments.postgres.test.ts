import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as schema from '../database/schema.js';
import { commentAttachments, comments, novels, users } from '../database/schema.js';
import { closeDb, initDb } from '../database/db.js';
import { signToken } from '../middleware/auth.js';
import { commentsNovelsRouter, commentsRouter } from './comments.js';

const baseUrl = process.env.PHASE1_PG_URL;
const DATABASE_NAME = 'comment_attachments_route_test';
let url: string | undefined;
if (baseUrl) {
  const parsed = new URL(baseUrl);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || parsed.search || parsed.hash ||
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) || parsed.pathname !== '/phase1_identity_test') {
    throw new Error('PHASE1_PG_URL must name the isolated local phase1_identity_test database');
  }
  parsed.pathname = `/${DATABASE_NAME}`;
  url = parsed.toString();
}

const JWT_SECRET = 'catt-fixture-signing-key-32-bytes-minimum';
let counter = 0;
const nextSubject = () => `catt-${process.pid.toString(36)}-${(counter += 1)}`;

let pool: pg.Pool;
let database: ReturnType<typeof drizzle<typeof schema>>;
let app: Hono;
let novelId: string;
const createdFiles: string[] = [];

interface TestUser { id: string; externalId: string; token: string }

async function makeUser(plan: 'free' | 'pro' = 'free'): Promise<TestUser> {
  const externalId = nextSubject();
  const [u] = await database.insert(users).values({
    externalId, email: `${externalId}@test.local`, username: externalId, displayName: externalId, role: 'reader',
    ...(plan === 'pro' ? { readingStatsPlan: 'pro', readingStatsPlanExpiresAt: Date.now() + 86_400_000 } : {}),
  }).returning();
  const token = await signToken({ id: externalId, email: `${externalId}@test.local`, role: 'reader' });
  return { id: u.id, externalId, token };
}

beforeAll(async () => {
  if (!url) return;
  vi.stubGlobal('__WORKER_ENV__', undefined);
  const bootstrap = new pg.Client({ connectionString: baseUrl });
  await bootstrap.connect();
  const existing = await bootstrap.query('SELECT 1 FROM pg_database WHERE datname = $1', [DATABASE_NAME]);
  if (existing.rowCount === 0) await bootstrap.query(`CREATE DATABASE ${DATABASE_NAME}`);
  await bootstrap.end();

  process.env.DATABASE_URL = url;
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.SYNC_OPEN = 'false';
  process.env.ADMIN_EMAILS = '';
  delete process.env.R2_ENDPOINT;
  delete process.env.R2_BUCKET;
  delete process.env.R2_ACCESS_KEY;
  delete process.env.R2_SECRET_KEY;
  delete process.env.R2_PUBLIC_URL;

  await initDb();
  pool = new pg.Pool({ connectionString: url });
  database = drizzle(pool, { schema });
  await migrate(database, { migrationsFolder: './drizzle' });

  app = new Hono();
  app.route('/api/v1/novels', commentsNovelsRouter);
  app.route('/api/v1/comments', commentsRouter);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const f of createdFiles) await fs.unlink(f).catch(() => undefined);
  if (pool) await pool.end();
  await closeDb();
});

beforeEach(async () => {
  if (!url) return;
  await database.delete(commentAttachments);
  await database.delete(comments);
  await database.delete(novels);
  await database.delete(users);
  novelId = `nov-${nextSubject()}`;
  await database.insert(novels).values({
    id: novelId, title: 'T', author: 'a', category: 'c',
    coverUrl: 'https://cdn.test/c.png', summary: 's',
  });
});

async function presign(user: TestUser, body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const res = await app.request('/api/v1/comments/uploads/presign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function postComment(user: TestUser, body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const res = await app.request(`/api/v1/novels/${novelId}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function localPathFor(userId: string, attachmentId: string, ext: string): string {
  return path.join(process.cwd(), 'uploads', 'comments', userId, `${attachmentId}${ext}`);
}

describe('comment media attachments (postgres)', () => {
  it('presign requires auth in closed mode', async () => {
    if (!url) return;
    const res = await app.request('/api/v1/comments/uploads/presign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'image', mimeType: 'image/png', sizeBytes: 100 }),
    });
    expect(res.status).toBe(401);
  });

  it('attachment-only comment links the pending row and GET returns attachments', async () => {
    if (!url) return;
    const user = await makeUser();
    const { status, json: att } = await presign(user, { kind: 'image', mimeType: 'image/png', sizeBytes: 1024, width: 320, height: 240 });
    expect(status).toBe(200);
    expect(att.publicUrl).toBe(`/uploads/comments/${user.id}/${att.attachmentId}.png`);

    const put = await app.request(att.uploadUrl, {
      method: 'PUT', headers: { 'Content-Type': 'image/png', Authorization: `Bearer ${user.token}` }, body: 'png-bytes',
    });
    expect(put.status).toBe(200);
    createdFiles.push(localPathFor(user.id, att.attachmentId, '.png'));

    const { status: postStatus, json: created } = await postComment(user, { body: '', attachmentIds: [att.attachmentId] });
    expect(postStatus).toBe(201);
    expect(created.data.attachments).toHaveLength(1);
    expect(created.data.attachments[0]).toMatchObject({ id: att.attachmentId, kind: 'image', mimeType: 'image/png', width: 320, height: 240, durationMs: null });

    const commentId = Number(String(created.data.id).replace('app_', ''));
    const rows = await database.select().from(commentAttachments).where(eq(commentAttachments.id, att.attachmentId));
    expect(rows).toHaveLength(1);
    expect(rows[0].commentId).toBe(commentId);
    expect(rows[0].r2Key).toBe(`comments/${user.id}/${att.attachmentId}.png`);

    const list: any = await (await app.request(`/api/v1/novels/${novelId}/comments`)).json();
    const mine = list.data.find((c: any) => c.id === created.data.id);
    expect(mine.attachments).toHaveLength(1);
    expect(mine.attachments[0].url).toBe(att.publicUrl);

    // A plain comment (inserted directly to dodge the post cooldown) carries [].
    const [plainOther] = await database.insert(users).values({
      externalId: nextSubject(), email: 'plain@test.local', username: `plain-${nextSubject()}`, displayName: 'P', role: 'reader',
    }).returning();
    const [plain] = await database.insert(comments).values({
      novelId, userId: plainOther.id, body: 'plain db comment', bodyHash: `h-${nextSubject()}`, status: 'visible',
    }).returning();
    const list2: any = await (await app.request(`/api/v1/novels/${novelId}/comments`)).json();
    const plainRow = list2.data.find((c: any) => c.id === `app_${plain.id}`);
    expect(plainRow.attachments).toEqual([]);
  });

  it('cannot steal another user\'s attachmentId', async () => {
    if (!url) return;
    const owner = await makeUser();
    const thief = await makeUser();
    const { json: att } = await presign(owner, { kind: 'image', mimeType: 'image/webp', sizeBytes: 100 });
    const attempt = await postComment(thief, { body: 'سرقة', attachmentIds: [att.attachmentId] });
    expect(attempt.status).toBe(403);
    expect(attempt.json.code).toBe('attachment_forbidden');
    const rows = await database.select().from(commentAttachments).where(eq(commentAttachments.id, att.attachmentId));
    expect(rows[0].commentId).toBeNull();
  });

  it('rejects reusing an already-linked attachment (409)', async () => {
    if (!url) return;
    const user = await makeUser();
    const { json: att } = await presign(user, { kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 3000 });
    const first = await postComment(user, { body: '', attachmentIds: [att.attachmentId] });
    expect(first.status).toBe(201);
    const second = await postComment(user, { body: 'again', attachmentIds: [att.attachmentId] });
    expect(second.status).toBe(409);
    expect(second.json.code).toBe('attachment_already_linked');
  });

  it('DELETE soft-deletes the comment, removes attachment rows, and deletes the stored object', async () => {
    if (!url) return;
    const user = await makeUser();
    const { json: att } = await presign(user, { kind: 'image', mimeType: 'image/jpeg', sizeBytes: 2048 });
    const put = await app.request(att.uploadUrl, {
      method: 'PUT', headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${user.token}` }, body: 'jpeg-bytes',
    });
    expect(put.status).toBe(200);
    const filePath = localPathFor(user.id, att.attachmentId, '.jpg');
    createdFiles.push(filePath);
    expect(await fs.readFile(filePath, 'utf8')).toBe('jpeg-bytes');

    const { json: created } = await postComment(user, { body: 'صورة للحذف', attachmentIds: [att.attachmentId] });
    const commentId = String(created.data.id).replace('app_', '');

    const del = await app.request(`/api/v1/comments/${commentId}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${user.token}` },
    });
    expect(del.status).toBe(200);
    await expect(fs.stat(filePath)).rejects.toThrow();
    const rows = await database.select().from(commentAttachments).where(eq(commentAttachments.id, att.attachmentId));
    expect(rows).toHaveLength(0);
    const [comment] = await database.select().from(comments).where(eq(comments.id, Number(commentId)));
    expect(comment.status).toBe('deleted');
  });

  it('daily quota: free user seeded at 10 is blocked, pro user at 10 is not', async () => {
    if (!url) return;
    const free = await makeUser('free');
    const pro = await makeUser('pro');
    for (let i = 0; i < 10; i++) {
      await database.insert(commentAttachments).values({
        userId: free.id, kind: 'image', mimeType: 'image/png',
        r2Key: `comments/${free.id}/seed-${i}.png`, publicUrl: `/uploads/comments/${free.id}/seed-${i}.png`, sizeBytes: 1,
      });
      await database.insert(commentAttachments).values({
        userId: pro.id, kind: 'image', mimeType: 'image/png',
        r2Key: `comments/${pro.id}/seed-${i}.png`, publicUrl: `/uploads/comments/${pro.id}/seed-${i}.png`, sizeBytes: 1,
      });
    }
    const blocked = await presign(free, { kind: 'image', mimeType: 'image/png', sizeBytes: 100 });
    expect(blocked.status).toBe(429);
    expect(blocked.json.code).toBe('attachment_quota_exceeded');
    expect(blocked.json.limit).toBe(10);

    const allowed = await presign(pro, { kind: 'image', mimeType: 'image/png', sizeBytes: 100 });
    expect(allowed.status).toBe(200);
  });
});
