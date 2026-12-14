import { describe, it, expect, beforeEach } from 'vitest';
import { createApp } from '../app.js';

function openApp() {
  process.env.SYNC_OPEN = 'true';
  delete process.env.DATABASE_URL;
  return createApp();
}

const MB = 1024 * 1024;

describe('POST /comments/uploads/presign (memory fallback, open mode)', () => {
  let app: ReturnType<typeof createApp>;
  beforeEach(() => { app = openApp(); });

  const presign = (body: unknown) => app.request('/api/v1/comments/uploads/presign', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('returns the presign shape for a valid image', async () => {
    const res = await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 2048, width: 800, height: 600 });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.success).toBe(true);
    expect(body.attachmentId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.method).toBe('PUT');
    expect(body.headers).toEqual({ 'Content-Type': 'image/png' });
    expect(body.uploadUrl).toContain(body.attachmentId);
    expect(body.publicUrl).toContain(`/${body.attachmentId}.png`);
    expect(body.publicUrl).toContain('/uploads/comments/local-dev/');
  });

  it('accepts a GIF at exactly 3MB and rejects 3MB+1', async () => {
    const ok = await presign({ kind: 'image', mimeType: 'image/gif', sizeBytes: 3 * MB });
    expect(ok.status).toBe(200);
    const tooBig = await presign({ kind: 'image', mimeType: 'image/gif', sizeBytes: 3 * MB + 1 });
    expect(tooBig.status).toBe(413);
    expect(((await tooBig.json()) as any).code).toBe('file_too_large');
  });

  it('rejects a static image over 2MB', async () => {
    const res = await presign({ kind: 'image', mimeType: 'image/jpeg', sizeBytes: 2 * MB + 1 });
    expect(res.status).toBe(413);
  });

  it('rejects unsupported mimes and kind/mime mismatches', async () => {
    for (const body of [
      { kind: 'image', mimeType: 'image/svg+xml', sizeBytes: 100 },
      { kind: 'image', mimeType: 'text/plain', sizeBytes: 100 },
      { kind: 'image', mimeType: 'audio/mp4', sizeBytes: 100 },
      { kind: 'audio', mimeType: 'audio/mpeg', sizeBytes: 100, durationMs: 1000 },
      { kind: 'audio', mimeType: 'image/png', sizeBytes: 100, durationMs: 1000 },
    ]) {
      const res = await presign(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).success).toBe(false);
    }
  });

  it('enforces voice-note duration bounds 400..60000', async () => {
    const tooShort = await presign({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 399 });
    expect(tooShort.status).toBe(400);
    expect(((await tooShort.json()) as any).code).toBe('invalid_duration');
    const min = await presign({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 400 });
    expect(min.status).toBe(200);
    const max = await presign({ kind: 'audio', mimeType: 'audio/ogg', sizeBytes: 1000, durationMs: 60_000 });
    expect(max.status).toBe(200);
    const tooLong = await presign({ kind: 'audio', mimeType: 'audio/webm', sizeBytes: 1000, durationMs: 60_001 });
    expect(tooLong.status).toBe(400);
    const missing = await presign({ kind: 'audio', mimeType: 'audio/aac', sizeBytes: 1000 });
    expect(missing.status).toBe(400);
  });

  it('enforces the 1MB audio cap', async () => {
    const res = await presign({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: MB + 1, durationMs: 5000 });
    expect(res.status).toBe(413);
  });

  it('rejects malformed payloads', async () => {
    expect((await presign({ kind: 'image', mimeType: 'image/png' })).status).toBe(400);
    expect((await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: -5 })).status).toBe(400);
    expect((await presign({ kind: 'image', mimeType: 'image/png', sizeBytes: 100, extra: 1 })).status).toBe(400);
    expect((await presign(null)).status).toBe(400);
  });
});
