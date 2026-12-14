import { describe, it, expect, beforeEach } from 'vitest';
import { createApp } from '../app.js';

function openApp() {
  process.env.SYNC_OPEN = 'true';
  delete process.env.DATABASE_URL;
  return createApp();
}

describe('comment media attachments: create/list/replies (memory fallback)', () => {
  let app: ReturnType<typeof createApp>;
  const novel = `attflow_${Date.now()}`;
  beforeEach(() => { app = openApp(); });

  async function presign(body: Record<string, unknown>): Promise<any> {
    const res = await app.request('/api/v1/comments/uploads/presign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  const postComment = (body: unknown) => app.request(`/api/v1/novels/${novel}/comments`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('attachment-only comment (empty body) is accepted and listed with attachments', async () => {
    const att = await presign({ kind: 'image', mimeType: 'image/webp', sizeBytes: 4096, width: 640, height: 480 });
    const put = await app.request(att.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/webp' }, body: 'fake-webp-bytes' });
    expect(put.status).toBe(200);

    const res = await postComment({ body: '', attachmentIds: [att.attachmentId] });
    expect(res.status).toBe(201);
    const created: any = await res.json();
    expect(created.data.body).toBe('');
    expect(created.data.attachments).toHaveLength(1);
    expect(created.data.attachments[0]).toEqual({
      id: att.attachmentId, kind: 'image', url: att.publicUrl, mimeType: 'image/webp',
      width: 640, height: 480, durationMs: null,
    });

    const list: any = await (await app.request(`/api/v1/novels/${novel}/comments`)).json();
    const mine = list.data.find((c: any) => c.id === created.data.id);
    expect(mine.attachments).toHaveLength(1);
    expect(mine.attachments[0].id).toBe(att.attachmentId);
  });

  it('text+attachment comment works; plain comments carry attachments: []', async () => {
    const att = await presign({ kind: 'audio', mimeType: 'audio/ogg', sizeBytes: 2048, durationMs: 5000 });
    const res = await postComment({ body: 'اسمعوا هذا الصوت', attachmentIds: [att.attachmentId] });
    expect(res.status).toBe(201);
    const created: any = await res.json();
    expect(created.data.attachments).toHaveLength(1);
    expect(created.data.attachments[0].kind).toBe('audio');
    expect(created.data.attachments[0].durationMs).toBe(5000);
    expect(created.data.attachments[0].width).toBeNull();

    const plain = await postComment({ body: 'تعليق نصي فقط هنا' });
    expect(plain.status).toBe(201);
    const plainBody: any = await plain.json();
    expect(plainBody.data.attachments).toEqual([]);
  });

  it('still rejects an empty body with no attachments, and a missing body', async () => {
    const empty = await postComment({ body: '' });
    expect(empty.status).toBe(400);
    const missing = await postComment({ attachmentIds: [] });
    expect(missing.status).toBe(400);
    const whitespace = await postComment({ body: '   ' });
    expect(whitespace.status).toBe(400);
  });

  it('replies carry their attachments in the replies endpoint and preview', async () => {
    const root: any = await (await postComment({ body: 'جذر مرفقات الردود' })).json();
    const rootId = Number(String(root.data.id).replace('app_', ''));
    const att = await presign({ kind: 'image', mimeType: 'image/gif', sizeBytes: 9999 });
    const reply = await postComment({ body: 'رد مع صورة متحركة', parentId: rootId, attachmentIds: [att.attachmentId] });
    expect(reply.status).toBe(201);

    const reps: any = await (await app.request(`/api/v1/novels/${novel}/comments/${rootId}/replies`)).json();
    expect(reps.data).toHaveLength(1);
    expect(reps.data[0].attachments).toHaveLength(1);
    expect(reps.data[0].attachments[0].mimeType).toBe('image/gif');

    const list: any = await (await app.request(`/api/v1/novels/${novel}/comments`)).json();
    const mine = list.data.find((c: any) => c.id === root.data.id);
    expect(mine.preview[0].attachments[0].id).toBe(att.attachmentId);
  });

  it('rejects two voice notes and mixed image+audio combos', async () => {
    const a1 = await presign({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 1000 });
    const a2 = await presign({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 2000 });
    const twoAudio = await postComment({ body: '', attachmentIds: [a1.attachmentId, a2.attachmentId] });
    expect(twoAudio.status).toBe(400);
    expect(((await twoAudio.json()) as any).code).toBe('too_many_attachments');

    const img = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 1000 });
    const mixed = await postComment({ body: 'خلط', attachmentIds: [img.attachmentId, a1.attachmentId] });
    expect(mixed.status).toBe(400);
    expect(((await mixed.json()) as any).code).toBe('mixed_attachments');
  });

  it('rejects unknown attachment ids and reusing an already-linked attachment', async () => {
    const unknown = await postComment({ body: 'x', attachmentIds: ['550e8400-e29b-41d4-a716-446655440000'] });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).code).toBe('attachment_not_found');

    // A fresh attachment linked once cannot be linked again.
    const att = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 512 });
    const first = await postComment({ body: 'أول ربط', attachmentIds: [att.attachmentId] });
    expect(first.status).toBe(201);
    const second = await postComment({ body: 'ثاني ربط', attachmentIds: [att.attachmentId] });
    expect(second.status).toBe(409);
    expect(((await second.json()) as any).code).toBe('attachment_already_linked');
  });
});
