import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import { setWorkerEnv } from '../config/env.js';

const deleteSpy = vi.fn(async (_key: string) => undefined);

vi.mock('../database/db.js', () => ({
  db: {},
  isDbAvailable: () => false,
  noteDbFailure: () => undefined,
}));

vi.mock('../storage/objectStore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/objectStore.js')>();
  return {
    ...actual,
    deleteUploadKey: deleteSpy,
  };
});

describe('novels cover cleanup', () => {
  let app: Hono;

  beforeEach(async () => {
    deleteSpy.mockClear();
    vi.stubGlobal('__WORKER_ENV__', undefined);
    setWorkerEnv({ NODE_ENV: 'test', SYNC_OPEN: 'true' });
    const { novelsRouter, NOVELS_STORE } = await import('./novels.js');
    NOVELS_STORE.clear();
    app = new Hono().use('*', requestId()).route('/novels', novelsRouter);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('deletes the replaced relative or worker cover url on PUT /:id', async () => {
    const oldWorkerUrl =
      'https://fan-novel-server.mohamed1232003.workers.dev/uploads/covers/550e8400-e29b-41d4-a716-446655440000.jpg';
    const nextWorkerUrl =
      'https://fan-novel-server.mohamed1232003.workers.dev/uploads/covers/660e8400-e29b-41d4-a716-446655440001.webp';

    const createRes = await app.request('/novels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'novel-cover-test',
        title: 'Test Novel',
        author: 'Author',
        category: 'فانتازيا',
        coverUrl: oldWorkerUrl,
      }),
    });
    expect(createRes.status).toBe(201);

    const putRes = await app.request('/novels/novel-cover-test', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ coverUrl: nextWorkerUrl }),
    });
    expect(putRes.status).toBe(200);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith('covers/550e8400-e29b-41d4-a716-446655440000.jpg');
  });

  it('deletes the cover url on DELETE /:id', async () => {
    const coverUrl = '/uploads/covers/770e8400-e29b-41d4-a716-446655440002.png';
    await app.request('/novels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'novel-delete-test',
        title: 'Delete Novel',
        author: 'Author',
        category: 'فانتازيا',
        coverUrl,
      }),
    });

    const delRes = await app.request('/novels/novel-delete-test', { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith('covers/770e8400-e29b-41d4-a716-446655440002.png');
  });
});
