import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as schema from '../database/schema.js';
import { commentAttachments, commentHistory, comments, commentVotes, novels, users } from '../database/schema.js';
import { closeDb, initDb } from '../database/db.js';
import { signToken } from '../middleware/auth.js';
import { commentsNovelsRouter, commentsRouter } from './comments.js';

const baseUrl = process.env.PHASE1_PG_URL;
const DATABASE_NAME = 'comment_history_route_test';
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

const JWT_SECRET = 'chist-fixture-signing-key-32-bytes-minimum';
let counter = 0;
const nextSubject = () => `chist-${process.pid.toString(36)}-${(counter += 1)}`;

let pool: pg.Pool;
let database: ReturnType<typeof drizzle<typeof schema>>;
let app: Hono;
let novelId: string;
const createdFiles: string[] = [];

interface TestUser { id: string; externalId: string; token: string }

async function makeUser(): Promise<TestUser> {
  const externalId = nextSubject();
  const [u] = await database.insert(users).values({
    externalId, email: `${externalId}@test.local`, username: externalId, displayName: externalId, role: 'reader',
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
  await database.delete(commentHistory);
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

function localPathFor(userId: string, attachmentId: string, ext: string): string {
  return path.join(process.cwd(), 'uploads', 'comments', userId, `${attachmentId}${ext}`);
}

async function presignAndUpload(user: TestUser, attBody: Record<string, unknown>, bytes = 'file-bytes'): Promise<any> {
  const res = await app.request('/api/v1/comments/uploads/presign', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
    body: JSON.stringify(attBody),
  });
  expect(res.status).toBe(200);
  const att: any = await res.json();
  const put = await app.request(att.uploadUrl, {
    method: 'PUT', headers: { 'Content-Type': att.headers['Content-Type'], Authorization: `Bearer ${user.token}` }, body: bytes,
  });
  expect(put.status).toBe(200);
  return att;
}

const authPost = (user: TestUser, urlPath: string, body: unknown) => app.request(urlPath, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
  body: JSON.stringify(body),
});

const authPatch = (user: TestUser, id: number, body: unknown) => app.request(`/api/v1/comments/${id}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
  body: JSON.stringify(body),
});

async function postComment(user: TestUser, body: Record<string, unknown>): Promise<any> {
  const res = await authPost(user, `/api/v1/novels/${novelId}/comments`, body);
  expect(res.status).toBe(201);
  return res.json();
}

async function historyFor(id: number): Promise<any> {
  const res = await app.request(`/api/v1/comments/${id}/history`);
  expect(res.status).toBe(200);
  return res.json();
}

const numId = (created: any) => Number(String(created.data.id).replace('app_', ''));

describe('comment edit history, media edits and DELETE purge (postgres)', () => {
  it('text edit records text_edited in DB and in the public history endpoint', async () => {
    if (!url) return;
    const user = await makeUser();
    const created = await postComment(user, { body: 'النص قبل التعديل' });
    const id = numId(created);

    const res = await authPatch(user, id, { body: 'النص بعد التعديل' });
    expect(res.status).toBe(200);
    const edited: any = await res.json();
    expect(edited.data.body).toBe('النص بعد التعديل');
    expect(edited.data.editCount).toBe(1);
    expect(edited.data.isEdited).toBe(true);

    const rows = await database.select().from(commentHistory).where(eq(commentHistory.commentId, id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'text_edited', previousBody: 'النص قبل التعديل', newBody: 'النص بعد التعديل',
      mediaKind: null, mediaCount: 0, actorUserId: user.id,
    });

    const hist = await historyFor(id);
    expect(hist.history).toHaveLength(1);
    expect(hist.history[0]).toMatchObject({
      action: 'text_edited', previousBody: 'النص قبل التعديل', newBody: 'النص بعد التعديل',
    });
  });

  it('removing an image deletes the R2 object + row and logs image_removed (no URL stored)', async () => {
    if (!url) return;
    const user = await makeUser();
    const att = await presignAndUpload(user, { kind: 'image', mimeType: 'image/png', sizeBytes: 1024 });
    const filePath = localPathFor(user.id, att.attachmentId, '.png');
    createdFiles.push(filePath);

    const created = await postComment(user, { body: 'مع صورة', attachmentIds: [att.attachmentId] });
    const id = numId(created);

    const res = await authPatch(user, id, { removeAttachmentIds: [att.attachmentId] });
    expect(res.status).toBe(200);
    const edited: any = await res.json();
    expect(edited.data.attachments).toEqual([]);
    expect(edited.data.body).toBe('مع صورة');

    await expect(fs.stat(filePath)).rejects.toThrow();
    const attRows = await database.select().from(commentAttachments).where(eq(commentAttachments.id, att.attachmentId));
    expect(attRows).toHaveLength(0);

    const hist = await historyFor(id);
    expect(hist.history.find((h: any) => h.action === 'image_removed'))
      .toMatchObject({ mediaKind: 'image', mediaCount: 1, previousBody: null, newBody: null });
    expect(JSON.stringify(hist)).not.toContain(att.publicUrl);
    expect(JSON.stringify(hist)).not.toContain(att.attachmentId);
    expect(JSON.stringify(hist)).not.toContain('comments/');
  });

  it('removing audio logs audio_removed; replacing an image logs both events', async () => {
    if (!url) return;
    const user = await makeUser();
    const audio = await presignAndUpload(user, { kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1024, durationMs: 4000 });
    createdFiles.push(localPathFor(user.id, audio.attachmentId, '.mp4'));
    const withAudio = await postComment(user, { body: 'صوت', attachmentIds: [audio.attachmentId] });
    const audioCommentId = numId(withAudio);

    const res1 = await authPatch(user, audioCommentId, { removeAttachmentIds: [audio.attachmentId] });
    expect(res1.status).toBe(200);
    const hist1 = await historyFor(audioCommentId);
    expect(hist1.history.find((h: any) => h.action === 'audio_removed'))
      .toMatchObject({ mediaKind: 'audio', mediaCount: 1 });

    // replace: fresh user to dodge the post cooldown
    const user2 = await makeUser();
    const oldImg = await presignAndUpload(user2, { kind: 'image', mimeType: 'image/png', sizeBytes: 1024 });
    const oldPath = localPathFor(user2.id, oldImg.attachmentId, '.png');
    createdFiles.push(oldPath);
    const withImg = await postComment(user2, { body: 'صورة', attachmentIds: [oldImg.attachmentId] });
    const imgCommentId = numId(withImg);

    const newImg = await presignAndUpload(user2, { kind: 'image', mimeType: 'image/jpeg', sizeBytes: 1024 });
    createdFiles.push(localPathFor(user2.id, newImg.attachmentId, '.jpg'));

    const res2 = await authPatch(user2, imgCommentId, {
      removeAttachmentIds: [oldImg.attachmentId], addAttachmentIds: [newImg.attachmentId],
    });
    expect(res2.status).toBe(200);
    const edited: any = await res2.json();
    expect(edited.data.attachments).toHaveLength(1);
    expect(edited.data.attachments[0].id).toBe(newImg.attachmentId);
    await expect(fs.stat(oldPath)).rejects.toThrow();

    const hist2 = await historyFor(imgCommentId);
    expect(hist2.history.find((h: any) => h.action === 'image_removed')).toMatchObject({ mediaKind: 'image', mediaCount: 1 });
    expect(hist2.history.find((h: any) => h.action === 'image_added')).toMatchObject({ mediaKind: 'image', mediaCount: 1 });
    expect(hist2.history[0].action).toBe('image_added');
  });

  it('removing the only attachment of a media-only comment auto-deletes and purges votes/body, keeping history', async () => {
    if (!url) return;
    const user = await makeUser();
    const voter = await makeUser();
    const att = await presignAndUpload(user, { kind: 'image', mimeType: 'image/png', sizeBytes: 1024 });
    const filePath = localPathFor(user.id, att.attachmentId, '.png');
    createdFiles.push(filePath);

    const created = await postComment(user, { body: '', attachmentIds: [att.attachmentId] });
    const id = numId(created);

    await database.insert(commentVotes).values({ commentId: id, userId: voter.id, value: 1 });
    await database.update(comments).set({ likesCount: 1 }).where(eq(comments.id, id));

    const res = await authPatch(user, id, { removeAttachmentIds: [att.attachmentId] });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toMatchObject({ success: true, deleted: true });
    expect(String(body.commentId)).toContain(String(id));

    await expect(fs.stat(filePath)).rejects.toThrow();
    expect(await database.select().from(commentAttachments).where(eq(commentAttachments.commentId, id))).toHaveLength(0);
    expect(await database.select().from(commentVotes).where(eq(commentVotes.commentId, id))).toHaveLength(0);

    const [row] = await database.select().from(comments).where(eq(comments.id, id));
    expect(row.status).toBe('deleted');
    expect(row.body).toBe('');
    expect(row.bodyHash).toBe('');
    expect(row.likesCount).toBe(0);
    expect(row.deletedAt).not.toBeNull();

    const hist = await historyFor(id);
    expect(hist.history.find((h: any) => h.action === 'image_removed')).toMatchObject({ mediaKind: 'image', mediaCount: 1 });
    expect(hist.history.find((h: any) => h.action === 'comment_deleted')).toBeTruthy();
    expect(JSON.stringify(hist)).not.toContain(att.publicUrl);
  });

  it('DELETE permanently purges R2 objects, attachment rows, votes and body, keeping only comment_history', async () => {
    if (!url) return;
    const user = await makeUser();
    const voter = await makeUser();
    const att = await presignAndUpload(user, { kind: 'image', mimeType: 'image/jpeg', sizeBytes: 1024 });
    const filePath = localPathFor(user.id, att.attachmentId, '.jpg');
    createdFiles.push(filePath);

    const created = await postComment(user, { body: 'محتوى سري للحذف', attachmentIds: [att.attachmentId] });
    const id = numId(created);

    await database.insert(commentVotes).values({ commentId: id, userId: voter.id, value: 1 });
    await database.update(comments).set({ likesCount: 1 }).where(eq(comments.id, id));

    const del = await app.request(`/api/v1/comments/${id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${user.token}` },
    });
    expect(del.status).toBe(200);

    await expect(fs.stat(filePath)).rejects.toThrow();
    expect(await database.select().from(commentAttachments).where(eq(commentAttachments.commentId, id))).toHaveLength(0);
    expect(await database.select().from(commentVotes).where(eq(commentVotes.commentId, id))).toHaveLength(0);

    const [row] = await database.select().from(comments).where(eq(comments.id, id));
    expect(row.status).toBe('deleted');
    expect(row.body).toBe('');
    expect(row.bodyHash).toBe('');
    expect(row.likesCount).toBe(0);
    expect(row.deletedAt).not.toBeNull();

    const histRows = await database.select().from(commentHistory).where(eq(commentHistory.commentId, id));
    expect(histRows).toHaveLength(1);
    expect(histRows[0]).toMatchObject({
      action: 'comment_deleted', previousBody: null, newBody: null, mediaKind: null, actorUserId: user.id,
    });

    const hist = await historyFor(id);
    expect(hist.history).toHaveLength(1);
    expect(hist.history[0].action).toBe('comment_deleted');
    expect(JSON.stringify(hist)).not.toContain('محتوى سري');
    expect(JSON.stringify(hist)).not.toContain(att.publicUrl);
  });

  it('PATCH enforces resulting media combo and ownership of add/remove ids', async () => {
    if (!url) return;
    const user = await makeUser();
    const img = await presignAndUpload(user, { kind: 'image', mimeType: 'image/png', sizeBytes: 512 });
    createdFiles.push(localPathFor(user.id, img.attachmentId, '.png'));
    const created = await postComment(user, { body: 'صورة', attachmentIds: [img.attachmentId] });
    const id = numId(created);

    const audio = await presignAndUpload(user, { kind: 'audio', mimeType: 'audio/ogg', sizeBytes: 512, durationMs: 1000 });
    createdFiles.push(localPathFor(user.id, audio.attachmentId, '.ogg'));
    const mixed = await authPatch(user, id, { addAttachmentIds: [audio.attachmentId] });
    expect(mixed.status).toBe(400);
    expect(((await mixed.json()) as any).code).toBe('mixed_attachments');

    // another user's pending attachment cannot be added
    const thief = await makeUser();
    const stolen = await authPatch(thief, id, { addAttachmentIds: [audio.attachmentId] });
    expect(stolen.status).toBe(403);

    // ownership of the comment itself: a stranger cannot edit it at all
    const stranger = await authPatch(thief, id, { body: 'اختراق' });
    expect(stranger.status).toBe(403);

    const [row] = await database.select().from(comments).where(eq(comments.id, id));
    expect(row.body).toBe('صورة');
    const attRow = (await database.select().from(commentAttachments).where(eq(commentAttachments.id, audio.attachmentId)))[0];
    expect(attRow.commentId).toBeNull();
    const imgRows = await database.select().from(commentAttachments).where(and(eq(commentAttachments.commentId, id)));
    expect(imgRows).toHaveLength(1);
  });
});
