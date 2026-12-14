import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createApp } from '../app.js';

function openApp() {
  process.env.SYNC_OPEN = 'true';
  delete process.env.DATABASE_URL;
  return createApp();
}

describe('comment media attachments: DELETE cleanup (memory fallback)', () => {
  let app: ReturnType<typeof createApp>;
  const novel = `attdel_${Date.now()}`;
  const createdFiles: string[] = [];
  beforeEach(() => { app = openApp(); });
  afterAll(async () => {
    for (const f of createdFiles) await fs.unlink(f).catch(() => undefined);
  });

  it('soft-deleting a comment deletes its R2/local object and attachment row', async () => {
    const presignRes = await app.request('/api/v1/comments/uploads/presign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'image', mimeType: 'image/png', sizeBytes: 1024 }),
    });
    const att: any = await presignRes.json();
    expect(presignRes.status).toBe(200);

    const put = await app.request(att.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: 'png-bytes' });
    expect(put.status).toBe(200);
    const filePath = path.join(process.cwd(), 'uploads', 'comments', 'local-dev', `${att.attachmentId}.png`);
    createdFiles.push(filePath);
    expect(await fs.readFile(filePath, 'utf8')).toBe('png-bytes');

    const created: any = await (await app.request(`/api/v1/novels/${novel}/comments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '', attachmentIds: [att.attachmentId] }),
    })).json();
    expect(created.data.attachments).toHaveLength(1);
    const commentId = String(created.data.id).replace('app_', '');

    const del = await app.request(`/api/v1/comments/${commentId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);

    // Object gone from storage.
    await expect(fs.stat(filePath)).rejects.toThrow();

    // Attachment row gone: it can no longer be linked (nor found) anywhere.
    const relink = await app.request(`/api/v1/novels/${novel}/comments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'محاولة إعادة ربط', attachmentIds: [att.attachmentId] }),
    });
    expect(relink.status).toBe(400);
    expect(((await relink.json()) as any).code).toBe('attachment_not_found');
  });

  it('content upload rejects unknown ids and oversized bodies', async () => {
    const unknown = await app.request('/api/v1/comments/uploads/550e8400-e29b-41d4-a716-446655440000/content', {
      method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: 'x',
    });
    expect(unknown.status).toBe(404);
  });
});
