import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createApp } from '../app.js';

function openApp() {
  process.env.SYNC_OPEN = 'true';
  delete process.env.DATABASE_URL;
  return createApp();
}

describe('comment edit history, media edits, auto-delete and DELETE purge (memory fallback)', () => {
  let app: ReturnType<typeof createApp>;
  const createdFiles: string[] = [];
  let seq = 0;
  const novel = () => `hist_${Date.now()}_${(seq += 1)}`;

  beforeEach(() => { app = openApp(); });
  afterAll(async () => {
    for (const f of createdFiles) await fs.unlink(f).catch(() => undefined);
  });

  async function presign(body: Record<string, unknown>): Promise<any> {
    const res = await app.request('/api/v1/comments/uploads/presign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    const att: any = await res.json();
    const put = await app.request(att.uploadUrl, {
      method: 'PUT', headers: { 'Content-Type': att.headers['Content-Type'] }, body: 'file-bytes',
    });
    expect(put.status).toBe(200);
    return att;
  }

  function filePathFor(att: any): string {
    const ext = path.extname(new URL(att.publicUrl, 'http://x.test').pathname);
    const p = path.join(process.cwd(), 'uploads', 'comments', 'local-dev', `${att.attachmentId}${ext}`);
    createdFiles.push(p);
    return p;
  }

  const postComment = (n: string, body: unknown) => app.request(`/api/v1/novels/${n}/comments`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const patch = (id: number | string, body: unknown) => app.request(`/api/v1/comments/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const getHistory = (id: number | string) => app.request(`/api/v1/comments/${id}/history`);

  const numId = (data: any) => Number(String(data.id).replace('app_', ''));

  it('text edit records text_edited with previousBody/newBody and bumps editCount', async () => {
    const n = novel();
    const created: any = await (await postComment(n, { body: 'النص الأصلي' })).json();
    const id = numId(created.data);

    const emptyHist: any = await (await getHistory(id)).json();
    expect(emptyHist).toEqual({ success: true, history: [] });

    const res = await patch(id, { body: 'النص المعدل' });
    expect(res.status).toBe(200);
    const edited: any = await res.json();
    expect(edited.data.body).toBe('النص المعدل');
    expect(edited.data.editCount).toBe(1);
    expect(edited.data.isEdited).toBe(true);
    expect(edited.data.updatedAt).toBeTruthy();

    const histRes = await getHistory(id);
    expect(histRes.status).toBe(200);
    const hist: any = await histRes.json();
    expect(hist.success).toBe(true);
    expect(hist.history).toHaveLength(1);
    expect(hist.history[0]).toMatchObject({
      action: 'text_edited', previousBody: 'النص الأصلي', newBody: 'النص المعدل',
      mediaKind: null, mediaCount: 0,
    });
    expect(typeof hist.history[0].id).toBe('number');
    expect(hist.history[0].createdAt).toBeTruthy();

    const missing = await getHistory(999999999);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as any).code).toBe('comment_not_found');
    const bad = await getHistory('app_abc');
    expect(bad.status).toBe(400);
  });

  it('removing an image deletes its object and records image_removed without leaking the URL', async () => {
    const n = novel();
    const att = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 1024 });
    const filePath = filePathFor(att);
    expect(await fs.readFile(filePath, 'utf8')).toBe('file-bytes');

    const created: any = await (await postComment(n, { body: 'مع صورة', attachmentIds: [att.attachmentId] })).json();
    const id = numId(created.data);

    const res = await patch(id, { removeAttachmentIds: [att.attachmentId] });
    expect(res.status).toBe(200);
    const edited: any = await res.json();
    expect(edited.data.body).toBe('مع صورة');
    expect(edited.data.attachments).toEqual([]);

    await expect(fs.stat(filePath)).rejects.toThrow();

    const hist: any = await (await getHistory(id)).json();
    const ev = hist.history.find((h: any) => h.action === 'image_removed');
    expect(ev).toMatchObject({ mediaKind: 'image', mediaCount: 1, previousBody: null, newBody: null });
    expect(JSON.stringify(hist)).not.toContain(att.publicUrl);
    expect(JSON.stringify(hist)).not.toContain(att.attachmentId);
    expect(JSON.stringify(hist)).not.toContain('comments/local-dev');
  });

  it('removing an audio note records audio_removed', async () => {
    const n = novel();
    const att = await presign({ kind: 'audio', mimeType: 'audio/ogg', sizeBytes: 1024, durationMs: 3000 });
    filePathFor(att);
    const created: any = await (await postComment(n, { body: 'اسمع', attachmentIds: [att.attachmentId] })).json();
    const id = numId(created.data);

    const res = await patch(id, { removeAttachmentIds: [att.attachmentId] });
    expect(res.status).toBe(200);

    const hist: any = await (await getHistory(id)).json();
    expect(hist.history.find((h: any) => h.action === 'audio_removed'))
      .toMatchObject({ mediaKind: 'audio', mediaCount: 1 });
    expect(JSON.stringify(hist)).not.toContain(att.publicUrl);
  });

  it('replacing an image (remove + add in one PATCH) logs both events', async () => {
    const n = novel();
    const oldAtt = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 1024 });
    const oldPath = filePathFor(oldAtt);
    const created: any = await (await postComment(n, { body: 'نص', attachmentIds: [oldAtt.attachmentId] })).json();
    const id = numId(created.data);

    const newAtt = await presign({ kind: 'image', mimeType: 'image/jpeg', sizeBytes: 1024 });
    filePathFor(newAtt);

    const res = await patch(id, { removeAttachmentIds: [oldAtt.attachmentId], addAttachmentIds: [newAtt.attachmentId] });
    expect(res.status).toBe(200);
    const edited: any = await res.json();
    expect(edited.data.attachments).toHaveLength(1);
    expect(edited.data.attachments[0].id).toBe(newAtt.attachmentId);
    await expect(fs.stat(oldPath)).rejects.toThrow();

    const hist: any = await (await getHistory(id)).json();
    expect(hist.history.find((h: any) => h.action === 'image_removed')).toMatchObject({ mediaKind: 'image', mediaCount: 1 });
    expect(hist.history.find((h: any) => h.action === 'image_added')).toMatchObject({ mediaKind: 'image', mediaCount: 1 });
    // newest-first: the add was recorded after the remove in the same PATCH
    expect(hist.history[0].action).toBe('image_added');
  });

  it('adding media to a text-only comment records image_added / audio_added', async () => {
    const n = novel();
    const created: any = await (await postComment(n, { body: 'نص فقط' })).json();
    const id = numId(created.data);
    const att = await presign({ kind: 'image', mimeType: 'image/webp', sizeBytes: 512 });
    filePathFor(att);

    const res = await patch(id, { addAttachmentIds: [att.attachmentId] });
    expect(res.status).toBe(200);
    const edited: any = await res.json();
    expect(edited.data.attachments).toHaveLength(1);
    expect(edited.data.attachments[0].id).toBe(att.attachmentId);

    const hist: any = await (await getHistory(id)).json();
    expect(hist.history.find((h: any) => h.action === 'image_added')).toMatchObject({ mediaKind: 'image', mediaCount: 1 });
  });

  it('removing the ONLY attachment of a media-only comment auto-deletes the whole comment', async () => {
    const n = novel();
    const att = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 1024 });
    const filePath = filePathFor(att);
    const created: any = await (await postComment(n, { body: '', attachmentIds: [att.attachmentId] })).json();
    const id = numId(created.data);

    const res = await patch(id, { removeAttachmentIds: [att.attachmentId] });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toMatchObject({ success: true, deleted: true });
    expect(String(body.commentId)).toContain(String(id));

    await expect(fs.stat(filePath)).rejects.toThrow();

    const hist: any = await (await getHistory(id)).json();
    expect(hist.history.find((h: any) => h.action === 'image_removed')).toMatchObject({ mediaKind: 'image', mediaCount: 1 });
    expect(hist.history.find((h: any) => h.action === 'comment_deleted')).toBeTruthy();

    const list: any = await (await app.request(`/api/v1/novels/${n}/comments`)).json();
    expect(list.data.some((cpt: any) => cpt.id === created.data.id)).toBe(false);

    const again = await patch(id, { body: 'محاولة' });
    expect(again.status).toBe(409);
  });

  it('clearing the text of a text-only comment auto-deletes it', async () => {
    const n = novel();
    const created: any = await (await postComment(n, { body: 'سيتم مسحه' })).json();
    const id = numId(created.data);

    const res = await patch(id, { body: '   ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, deleted: true });

    const hist: any = await (await getHistory(id)).json();
    expect(hist.history.find((h: any) => h.action === 'text_edited'))
      .toMatchObject({ previousBody: 'سيتم مسحه', newBody: '' });
    expect(hist.history.find((h: any) => h.action === 'comment_deleted')).toBeTruthy();
  });

  it('clearing text while attachments remain does NOT delete the comment', async () => {
    const n = novel();
    const att = await presign({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1024, durationMs: 2000 });
    filePathFor(att);
    const created: any = await (await postComment(n, { body: 'نص مع صوت', attachmentIds: [att.attachmentId] })).json();
    const id = numId(created.data);

    const res = await patch(id, { body: '' });
    expect(res.status).toBe(200);
    const edited: any = await res.json();
    expect(edited.deleted).toBeUndefined();
    expect(edited.data.body).toBe('');
    expect(edited.data.attachments).toHaveLength(1);
  });

  it('DELETE permanently purges media and keeps only the audit history', async () => {
    const n = novel();
    const att = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 1024 });
    const filePath = filePathFor(att);
    const created: any = await (await postComment(n, { body: 'سر للحذف النهائي', attachmentIds: [att.attachmentId] })).json();
    const id = numId(created.data);

    // give it a text edit first so history has a text_edited row too
    await patch(id, { body: 'سر معدل' });

    const del = await app.request(`/api/v1/comments/${id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);

    await expect(fs.stat(filePath)).rejects.toThrow();

    const hist: any = await (await getHistory(id)).json();
    const deletedEv = hist.history.find((h: any) => h.action === 'comment_deleted');
    expect(deletedEv).toBeTruthy();
    expect(deletedEv.previousBody).toBeNull();
    expect(deletedEv.newBody).toBeNull();
    expect(JSON.stringify(hist)).not.toContain(att.publicUrl);

    // the attachment row is gone: it cannot be linked to a new comment
    const relink = await postComment(n, { body: 'محاولة ربط', attachmentIds: [att.attachmentId] });
    expect(relink.status).toBe(400);
    expect(((await relink.json()) as any).code).toBe('attachment_not_found');

    // double delete is a no-op success and does not duplicate the audit row
    const del2 = await app.request(`/api/v1/comments/${id}`, { method: 'DELETE' });
    expect(del2.status).toBe(200);
    const hist2: any = await (await getHistory(id)).json();
    expect(hist2.history.filter((h: any) => h.action === 'comment_deleted')).toHaveLength(1);
  });

  it('rejects mixed/too-many resulting sets and foreign or already-linked attachments', async () => {
    const n = novel();
    const img = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 512 });
    filePathFor(img);
    const created: any = await (await postComment(n, { body: 'صورة', attachmentIds: [img.attachmentId] })).json();
    const id = numId(created.data);

    const audio = await presign({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 512, durationMs: 1000 });
    filePathFor(audio);
    const mixed = await patch(id, { addAttachmentIds: [audio.attachmentId] });
    expect(mixed.status).toBe(400);
    expect(((await mixed.json()) as any).code).toBe('mixed_attachments');

    // removing an attachment that belongs to another comment
    const other: any = await (await postComment(n, { body: 'أخرى', attachmentIds: [audio.attachmentId] })).json();
    const otherId = numId(other.data);
    const foreign = await patch(id, { removeAttachmentIds: [audio.attachmentId] });
    expect(foreign.status).toBe(400);

    // adding an already-linked attachment
    const relink = await patch(otherId, { addAttachmentIds: [img.attachmentId] });
    expect(relink.status).toBe(409);
    expect(((await relink.json()) as any).code).toBe('attachment_already_linked');

    // unknown ids
    const unknown = await patch(id, { addAttachmentIds: ['550e8400-e29b-41d4-a716-446655440000'] });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).code).toBe('attachment_not_found');

    // same id in remove + add
    const conflict = await patch(id, { removeAttachmentIds: [img.attachmentId], addAttachmentIds: [img.attachmentId] });
    expect(conflict.status).toBe(400);
  });

  it('empty PATCH and unknown fields are rejected', async () => {
    const n = novel();
    const created: any = await (await postComment(n, { body: 'ثابت' })).json();
    const id = numId(created.data);
    expect((await patch(id, {})).status).toBe(400);
    expect((await patch(id, { nope: 1 })).status).toBe(400);
    expect((await patch(id, { body: 'x'.repeat(2001) })).status).toBe(400);
  });
});
