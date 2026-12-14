import { describe, it, expect } from 'vitest';
import { createApp } from '../app.js';

function openApp() {
  process.env.SYNC_OPEN = 'true';
  delete process.env.DATABASE_URL;
  return createApp();
}

describe('comment media attachments: daily quota (memory fallback)', () => {
  it('free quota allows 10 presigns/day and rejects the 11th with 429', async () => {
    const app = openApp();
    for (let i = 0; i < 10; i++) {
      const res = await app.request('/api/v1/comments/uploads/presign', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'image', mimeType: 'image/png', sizeBytes: 100 }),
      });
      expect(res.status).toBe(200);
    }
    const blocked = await app.request('/api/v1/comments/uploads/presign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'image', mimeType: 'image/png', sizeBytes: 100 }),
    });
    expect(blocked.status).toBe(429);
    const body: any = await blocked.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe('attachment_quota_exceeded');
    expect(body.limit).toBe(10);
    expect(body.retryAfter).toBeGreaterThan(0);
  });
});
