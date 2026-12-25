import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { setWorkerEnv } from '../config/env.js';
import { productionBindings } from '../test/identityDb.js';
import { clearMediaCacheForTests } from './media.js';

const KLIPY_KEY = 'klipy-test-key-123';
const GIPHY_KEY = 'giphy-test-key-456';

const klipyGif = {
  id: 501,
  file: {
    md: { gif: { url: 'https://cdn.klipy.test/md.gif', width: 320, height: 240 } },
    sm: { gif: { url: 'https://cdn.klipy.test/sm.gif', width: 160, height: 120 } },
  },
};

const giphyGif = {
  id: 'abc',
  images: {
    fixed_height: { url: 'https://media.giphy.test/fh.gif', width: '200', height: '150' },
    fixed_height_small: { url: 'https://media.giphy.test/fhs.gif', width: '100', height: '75' },
  },
};

interface BucketOptions {
  manifest?: unknown;
  files?: Record<string, { body: string; type?: string }>;
}

function fakeBucket({ manifest, files = {} }: BucketOptions) {
  const objectFor = (bytes: string, type?: string) => ({
    body: new Response(bytes).body,
    httpMetadata: type ? { contentType: type } : undefined,
    text: async () => bytes,
  });
  return {
    get: async (key: string) => {
      if (key === 'stickers/manifest.json') {
        return manifest === undefined ? null : objectFor(JSON.stringify(manifest));
      }
      const file = files[key];
      return file ? objectFor(file.body, file.type) : null;
    },
  };
}

function appWith(env: Record<string, string | undefined>, bucket?: ReturnType<typeof fakeBucket>) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setWorkerEnv({ ...productionBindings, NODE_ENV: 'development', SYNC_OPEN: 'true', DATABASE_URL: undefined, ...env });
  (globalThis as any).__WORKER_BINDINGS__ = bucket ? { DECORATIONS: bucket } : {};
  return createApp();
}

function stubFetch(handler: (url: string) => unknown) {
  const mock = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = handler(url);
    if (body instanceof Error) throw body;
    return Response.json(body);
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

beforeEach(() => {
  clearMediaCacheForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as any).__WORKER_BINDINGS__;
});

describe('media endpoints when unconfigured', () => {
  it('returns configured:false for gifs and stickers without keys or manifest', async () => {
    const app = appWith({});
    const gifs = await app.request('/api/v1/media/gifs');
    expect(gifs.status).toBe(200);
    expect(await gifs.json()).toEqual({ items: [], configured: false, provider: null, nextPage: null });
    const stickers = await app.request('/api/v1/media/stickers');
    expect(await stickers.json()).toEqual({ items: [], configured: false, provider: null, nextPage: null });
  });
});

describe('KLIPY gifs', () => {
  it('prefers the small WebP rendition for previews and keeps the GIF for the full url', async () => {
    const withWebp = {
      id: 502,
      file: {
        md: { gif: { url: 'https://cdn.klipy.test/md.gif', width: 320, height: 240 } },
        sm: {
          gif: { url: 'https://cdn.klipy.test/sm.gif', width: 160, height: 120 },
          webp: { url: 'https://cdn.klipy.test/sm.webp', width: 160, height: 120 },
        },
      },
    };
    stubFetch(() => ({ data: { data: [withWebp] } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    const body = await (await app.request('/api/v1/media/gifs')).json() as any;
    expect(body.items[0].previewUrl).toBe('https://cdn.klipy.test/sm.webp');
    expect(body.items[0].url).toBe('https://cdn.klipy.test/md.gif');
  });

  it('requests trending with the key in the path and maps the response', async () => {
    const fetchMock = stubFetch(() => ({ data: { data: [klipyGif] } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    const res = await app.request('/api/v1/media/gifs');
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body).toEqual({
      items: [{
        id: '501',
        url: 'https://cdn.klipy.test/md.gif',
        previewUrl: 'https://cdn.klipy.test/sm.gif',
        width: 320,
        height: 240,
        kind: 'gif',
      }],
      configured: true,
      provider: 'klipy',
      nextPage: null,
    });
    const called = String(fetchMock.mock.calls[0][0]);
    expect(called).toContain(`https://api.klipy.com/api/v1/${KLIPY_KEY}/gifs/trending?per_page=24&customer_id=fan-novel`);
    expect(JSON.stringify(body)).not.toContain(KLIPY_KEY);
  });

  it('searches with q and dedupes repeated requests through the cache', async () => {
    const fetchMock = stubFetch(() => ({ data: { data: [klipyGif] } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    const first = await app.request('/api/v1/media/gifs?q=cats&limit=10');
    const second = await app.request('/api/v1/media/gifs?q=cats&limit=10');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const called = String(fetchMock.mock.calls[0][0]);
    expect(called).toContain(`/gifs/search?q=cats&per_page=10&customer_id=fan-novel`);
  });
});

describe('GIPHY fallback', () => {
  it('uses GIPHY trending with pg-13 rating when KLIPY is not set', async () => {
    const fetchMock = stubFetch(() => ({ data: [giphyGif] }));
    const app = appWith({ GIPHY_API_KEY: GIPHY_KEY });
    const res = await app.request('/api/v1/media/gifs?limit=5');
    const body = await res.json() as any;
    expect(body.provider).toBe('giphy');
    expect(body.items).toEqual([{
      id: 'abc',
      url: 'https://media.giphy.test/fh.gif',
      previewUrl: 'https://media.giphy.test/fhs.gif',
      width: 200,
      height: 150,
      kind: 'gif',
    }]);
    const called = String(fetchMock.mock.calls[0][0]);
    expect(called).toContain(`https://api.giphy.com/v1/gifs/trending?api_key=${GIPHY_KEY}&limit=5&rating=pg-13`);
    expect(called).not.toContain('&q=');
  });
});

describe('degraded upstream', () => {
  it('answers 200 with degraded:true and does not cache the failure', async () => {
    const fetchMock = stubFetch(() => new Error('network down'));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    const first = await app.request('/api/v1/media/gifs?q=dogs');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ items: [], configured: true, provider: 'klipy', degraded: true, nextPage: null });
    const second = await app.request('/api/v1/media/gifs?q=dogs');
    expect(await second.json()).toMatchObject({ degraded: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(KLIPY_KEY);
  });
});

describe('R2 sticker pack', () => {
  const manifest = {
    items: [
      { id: 'wave', file: 'wave.png', width: 128, height: 128, tags: ['hello', 'hi'] },
      { id: 'bad', file: '../escape.png', width: 1, height: 1 },
      { id: 'sad', file: 'sad.webp', width: 96, height: 96, tags: ['cry'] },
    ],
  };

  it('lists valid manifest entries and filters by id or tag', async () => {
    const app = appWith({}, fakeBucket({ manifest }));
    const all = await (await app.request('/api/v1/media/stickers')).json() as any;
    expect(all.configured).toBe(true);
    expect(all.provider).toBe('r2');
    expect(all.items.map((i: any) => i.id)).toEqual(['wave', 'sad']);
    expect(all.items[0]).toEqual({
      id: 'wave',
      url: '/api/v1/media/stickers/file/wave.png',
      previewUrl: '/api/v1/media/stickers/file/wave.png',
      width: 128,
      height: 128,
      kind: 'sticker',
    });
    const byTag = await (await app.request('/api/v1/media/stickers?q=hello')).json() as any;
    expect(byTag.items.map((i: any) => i.id)).toEqual(['wave']);
  });

  it('appends deduped KLIPY stickers after the R2 pack', async () => {
    stubFetch(() => ({
      data: { data: [{ id: 'wave', file: { md: { gif: { url: 'https://cdn.klipy.test/wave.gif', width: 10, height: 10 } } } }, klipyGif] },
    }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY }, fakeBucket({ manifest }));
    const body = await (await app.request('/api/v1/media/stickers')).json() as any;
    expect(body.provider).toBe('r2');
    expect(body.items.map((i: any) => i.id)).toEqual(['wave', 'sad', '501']);
  });

  it('streams a sticker file with immutable caching', async () => {
    const app = appWith({}, fakeBucket({
      files: { 'stickers/wave.png': { body: 'PNGDATA', type: 'image/png' } },
    }));
    const res = await app.request('/api/v1/media/stickers/file/wave.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await res.text()).toBe('PNGDATA');
  });

  it('404s a missing sticker file', async () => {
    const app = appWith({}, fakeBucket({}));
    const res = await app.request('/api/v1/media/stickers/file/missing.png');
    expect(res.status).toBe(404);
  });

  it('400s an invalid sticker filename without touching storage', async () => {
    const app = appWith({}, fakeBucket({}));
    const res = await app.request('/api/v1/media/stickers/file/bad%20name.exe');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid filename' });
  });
});

/** Workers cache hits carry immutable headers; mirror that so a mutation would throw. */
function immutableHeaders(res: Response): Response {
  const inner = new Headers(res.headers);
  const frozen = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'set' || prop === 'append' || prop === 'delete') {
        return () => { throw new TypeError('immutable headers'); };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  Object.defineProperty(res, 'headers', { value: frozen });
  return res;
}

describe('Workers edge cache (caches.default)', () => {
  it('stores a miss, then serves a hit with mutable headers through createApp', async () => {
    const store = new Map<string, Response>();
    const cache = {
      match: vi.fn(async (req: Request) => {
        const stored = store.get(req.url);
        return stored ? immutableHeaders(stored.clone()) : undefined;
      }),
      put: vi.fn(async (req: Request, res: Response) => { store.set(req.url, res); }),
    };
    vi.stubGlobal('caches', { default: cache });
    const fetchMock = stubFetch(() => ({ data: { data: [klipyGif] } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });

    const miss = await app.request('/api/v1/media/gifs?q=owls&limit=12');
    expect(miss.status).toBe(200);
    const missBody = await miss.json() as any;
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const hit = await app.request('/api/v1/media/gifs?q=owls&limit=12');
    expect(hit.status).toBe(200);
    expect(await hit.json()).toEqual(missBody);
    expect(cache.match).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The app's CORS middleware writes headers on the response; this must not throw on a hit.
    expect(hit.headers.get('access-control-allow-origin')).toBeTruthy();
  });
});


describe('paging', () => {
  it('sends page to KLIPY and reports nextPage from has_next', async () => {
    const fetchMock = stubFetch((url) => ({ data: { data: [klipyGif], has_next: url.includes('page=2') } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    const body = await (await app.request('/api/v1/media/gifs?q=pg-a&page=2')).json() as any;
    expect(String(fetchMock.mock.calls[0][0])).toContain('page=2');
    expect(body.nextPage).toBe(3);
    const last = await (await app.request('/api/v1/media/gifs?q=pg-b&page=1')).json() as any;
    expect(last.nextPage).toBe(2);
  });

  it('falls back to a full-page check when KLIPY has no has_next field', async () => {
    stubFetch(() => ({ data: { data: Array.from({ length: 24 }, (_, i) => ({ ...klipyGif, id: i })) } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    const body = await (await app.request('/api/v1/media/gifs?q=pg-c')).json() as any;
    expect(body.nextPage).toBe(2);
  });

  it('uses GIPHY offset and total_count for nextPage', async () => {
    const fetchMock = stubFetch(() => ({ data: [giphyGif], pagination: { total_count: 11, count: 1, offset: 10 } }));
    const app = appWith({ GIPHY_API_KEY: GIPHY_KEY });
    const body = await (await app.request('/api/v1/media/gifs?q=pg-d&limit=5&page=3')).json() as any;
    expect(String(fetchMock.mock.calls[0][0])).toContain('limit=5&rating=pg-13&offset=10&q=pg-d');
    expect(body.nextPage).toBeNull();
  });

  it('keeps pages in separate cache entries', async () => {
    const fetchMock = stubFetch(() => ({ data: { data: [klipyGif], has_next: true } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    await app.request('/api/v1/media/gifs?q=pg-e&page=1');
    await app.request('/api/v1/media/gifs?q=pg-e&page=2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await app.request('/api/v1/media/gifs?q=pg-e&page=2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clamps invalid page values', async () => {
    const fetchMock = stubFetch(() => ({ data: { data: [] } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY });
    await app.request('/api/v1/media/gifs?q=pg-f&page=0');
    await app.request('/api/v1/media/gifs?q=pg-g&page=abc');
    await app.request('/api/v1/media/gifs?q=pg-h&page=9999');
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls[0]).toContain('page=1');
    expect(urls[1]).toContain('page=1');
    expect(urls[2]).toContain('page=50');
  });

  it('returns the R2 pack on page 1 only and provider stickers on later pages', async () => {
    const manifest = { items: [{ id: 'wave', file: 'wave.png', width: 1, height: 1 }] };
    stubFetch(() => ({ data: { data: [klipyGif], has_next: true } }));
    const app = appWith({ KLIPY_API_KEY: KLIPY_KEY }, fakeBucket({ manifest }));
    const first = await (await app.request('/api/v1/media/stickers?page=1')).json() as any;
    expect(first.items.map((i: any) => i.id)).toEqual(['wave', '501']);
    expect(first.nextPage).toBe(2);
    const second = await (await app.request('/api/v1/media/stickers?page=2')).json() as any;
    expect(second.items.map((i: any) => i.id)).toEqual(['501']);
    expect(second.provider).toBe('klipy');
    expect(second.nextPage).toBe(3);
  });
});
