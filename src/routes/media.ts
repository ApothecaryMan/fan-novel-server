/**
 * Comment GIF and sticker proxy.
 *
 * Why this exists: the KLIPY / GIPHY API keys must stay off the APK, and every
 * user should share one upstream call per cache window instead of each device
 * spending the provider quota. Responses are cached on Workers (`caches.default`)
 * and in a small in-memory map on Node/tests.
 *
 * Read-only and anonymous. Sticker packs can also come from our own R2 bucket
 * (`stickers/manifest.json`), which needs no provider key.
 *
 * SECURITY: API keys are read from the environment only and are never echoed in
 * a response, a log line or an error. Upstream failures degrade to an empty
 * list rather than a 5xx so the comment bar never breaks.
 */
import { Hono, type Context } from 'hono';
import { getEnv, getWorkerBinding } from '../config/env.js';
import { rateLimit } from '../middleware/rateLimit.js';

export const mediaRouter = new Hono();

export interface MediaCatalogItem {
  id: string;
  url: string;
  previewUrl: string;
  width: number;
  height: number;
  kind: 'gif' | 'sticker';
}

type Kind = MediaCatalogItem['kind'];
type Rec = Record<string, unknown>;

const TRENDING_TTL_SECONDS = 1800;
const SEARCH_TTL_SECONDS = 900;
const UPSTREAM_TIMEOUT_MS = 8000;
const MEMORY_CACHE_MAX = 200;
const STICKER_FILE_RE = /^[\w.-]+\.(png|webp|gif)$/i;
const MANIFEST_KEY = 'stickers/manifest.json';

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sub(parent: unknown, key: string): Rec | null {
  if (!isRec(parent)) return null;
  const value = parent[key];
  return isRec(value) ? value : null;
}

function text(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function dimension(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

function httpsUrl(value: unknown): string | null {
  const s = typeof value === 'string' ? value : null;
  return s && s.startsWith('https://') ? s : null;
}

function queryText(raw: string | undefined): string {
  return (raw ?? '').trim().slice(0, 80);
}

function queryLimit(raw: string | undefined): number {
  const n = Math.floor(Number(raw ?? 24) || 24);
  return Math.min(50, Math.max(1, n));
}

const MAX_PAGE = 50;

/** Invalid or missing page values fall back to 1 so older clients never get an error. */
function queryPage(raw: string | undefined): number {
  const n = Math.floor(Number(raw ?? 1));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_PAGE, n);
}

// ---------------------------------------------------------------------------
// Upstream providers
// ---------------------------------------------------------------------------

interface ActiveProvider {
  name: 'klipy' | 'giphy';
  key: string;
}

/** KLIPY wins when both keys are set; GIPHY is the fallback. */
function activeProvider(): ActiveProvider | null {
  const env = getEnv();
  const klipy = (env.KLIPY_API_KEY ?? '').trim();
  if (klipy) return { name: 'klipy', key: klipy };
  const giphy = (env.GIPHY_API_KEY ?? '').trim();
  if (giphy) return { name: 'giphy', key: giphy };
  return null;
}

/** Returns parsed JSON, or null on any failure. Never logs the URL (it holds the key). */
async function fetchJson(url: string, provider: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`[media] ${provider} upstream responded ${res.status}`);
      return null;
    }
    return await res.json();
  } catch {
    console.warn(`[media] ${provider} upstream unavailable`);
    return null;
  }
}

function klipyList(json: unknown): unknown[] {
  const data = isRec(json) ? json.data : undefined;
  if (isRec(data) && Array.isArray(data.data)) return data.data;
  if (Array.isArray(data)) return data;
  return [];
}

function giphyList(json: unknown): unknown[] {
  const data = isRec(json) ? json.data : undefined;
  return Array.isArray(data) ? data : [];
}

function klipyItem(raw: unknown, kind: Kind): MediaCatalogItem | null {
  const file = sub(raw, 'file');
  const media = sub(sub(file, 'md'), 'gif') ?? sub(sub(file, 'hd'), 'gif') ?? sub(sub(file, 'sm'), 'gif');
  const url = httpsUrl(media?.url);
  if (!url || !isRec(raw)) return null;
  // Pickers load many previews at once, so prefer the small animated WebP over the much heavier GIF.
  // `url` stays GIF: it is what gets attached to a comment.
  const preview =
    httpsUrl(sub(sub(file, 'sm'), 'webp')?.url) ??
    httpsUrl(sub(sub(file, 'xs'), 'webp')?.url) ??
    httpsUrl(sub(sub(file, 'sm'), 'gif')?.url) ??
    httpsUrl(sub(sub(file, 'xs'), 'gif')?.url) ??
    url;
  return {
    id: text(raw.id) ?? url,
    url,
    previewUrl: preview,
    width: dimension(media?.width),
    height: dimension(media?.height),
    kind,
  };
}

function giphyItem(raw: unknown, kind: Kind): MediaCatalogItem | null {
  const images = sub(raw, 'images');
  const fixed = sub(images, 'fixed_height') ?? sub(images, 'original');
  const url = httpsUrl(fixed?.url);
  if (!url || !isRec(raw)) return null;
  const preview = httpsUrl(sub(images, 'fixed_height_small')?.url) ?? url;
  return {
    id: text(raw.id) ?? url,
    url,
    previewUrl: preview,
    width: dimension(fixed?.width),
    height: dimension(fixed?.height),
    kind,
  };
}

interface ProviderPage {
  items: MediaCatalogItem[];
  /** Next page number, or null when the provider reports no more results. */
  nextPage: number | null;
}

/** Returns one page of mapped items, or null when the upstream call failed (degraded). */
async function fetchProvider(active: ActiveProvider, kind: Kind, q: string, limit: number, page: number): Promise<ProviderPage | null> {
  const isSearch = q.length > 0;
  const path = kind === 'gif' ? 'gifs' : 'stickers';
  if (active.name === 'klipy') {
    const base = `https://api.klipy.com/api/v1/${encodeURIComponent(active.key)}`;
    // KLIPY search rejects per_page below 8; trending accepts 1. Request at least 8
    // so the page size stays equal to what the next page skips over.
    const perPage = isSearch ? Math.max(8, limit) : limit;
    const query = isSearch ? `q=${encodeURIComponent(q)}&` : '';
    const url = `${base}/${path}/${isSearch ? 'search' : 'trending'}?${query}per_page=${perPage}&customer_id=fan-novel&page=${page}`;
    const json = await fetchJson(url, 'klipy');
    if (json === null) return null;
    const list = klipyList(json);
    const data = isRec(json) ? json.data : undefined;
    // The has-next field name is not confirmed in KLIPY's public docs. Use it when
    // present, otherwise treat a full page as "maybe more".
    const hasNext = isRec(data) && typeof data.has_next === 'boolean' ? data.has_next : list.length >= perPage;
    const items = list
      .map((raw) => klipyItem(raw, kind))
      .filter((item): item is MediaCatalogItem => item !== null);
    return { items, nextPage: hasNext ? page + 1 : null };
  }
  const mode = isSearch ? 'search' : 'trending';
  const offset = (page - 1) * limit;
  const url = `https://api.giphy.com/v1/${path}/${mode}?api_key=${encodeURIComponent(active.key)}&limit=${limit}&rating=pg-13&offset=${offset}${isSearch ? `&q=${encodeURIComponent(q)}` : ''}`;
  const json = await fetchJson(url, 'giphy');
  if (json === null) return null;
  const list = giphyList(json);
  const pagination = sub(json, 'pagination');
  const total = typeof pagination?.total_count === 'number' ? pagination.total_count : null;
  const hasNext = total !== null ? offset + list.length < total : list.length >= limit;
  const items = list
    .map((raw) => giphyItem(raw, kind))
    .filter((item): item is MediaCatalogItem => item !== null)
    .slice(0, limit);
  return { items, nextPage: hasNext ? page + 1 : null };
}

// ---------------------------------------------------------------------------
// Edge (Workers) and in-memory (Node/tests) caching
// ---------------------------------------------------------------------------

type EdgeCache = { default: Cache };

function edgeCaches(): EdgeCache | null {
  const c = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
  return c?.default ? ({ default: c.default } as EdgeCache) : null;
}

interface MemoryEntry {
  expiresAt: number;
  ttl: number;
  payload: unknown;
}

const memoryCache = new Map<string, MemoryEntry>();

function memoryGet(key: string, now: number): MemoryEntry | null {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt > now) return entry;
  memoryCache.delete(key);
  return null;
}

function memoryPut(key: string, payload: unknown, ttl: number, now: number): void {
  if (memoryCache.size >= MEMORY_CACHE_MAX) {
    for (const [k, entry] of memoryCache) {
      if (entry.expiresAt <= now) memoryCache.delete(k);
    }
  }
  while (memoryCache.size >= MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
  memoryCache.set(key, { expiresAt: now + ttl * 1000, ttl, payload });
}

/** Test helper: drop every cached media response. */
export function clearMediaCacheForTests(): void {
  memoryCache.clear();
}

function jsonResponse(body: unknown, ttl: number): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': ttl > 0 ? `public, max-age=${ttl}` : 'no-store',
    },
  });
}

interface Loaded {
  body: Rec;
  /** False for degraded results so a transient upstream failure is retried, not cached. */
  cacheable: boolean;
}

/**
 * Serves a cached JSON body for `key` (a path plus query, normalized by the
 * caller) or runs `load` and stores the result when it is cacheable.
 */
async function serveCached(c: Context, key: string, ttl: number, load: () => Promise<Loaded>): Promise<Response> {
  const edge = edgeCaches();
  if (edge) {
    const request = new Request(new URL(key, new URL(c.req.url).origin).toString());
    const hit = await edge.default.match(request);
    if (hit) {
      // Cache responses have immutable headers on Workers; copy before returning
      // so app middleware (CORS and similar) can still set headers on c.res.
      // Same pattern as edgeCache.ts.
      return new Response(hit.body, {
        status: hit.status,
        statusText: hit.statusText,
        headers: new Headers(hit.headers),
      });
    }
    const loaded = await load();
    const res = jsonResponse(loaded.body, loaded.cacheable ? ttl : 0);
    if (loaded.cacheable) await edge.default.put(request, res.clone());
    return res;
  }
  const now = Date.now();
  const entry = memoryGet(key, now);
  if (entry) return jsonResponse(entry.payload, entry.ttl);
  const loaded = await load();
  if (loaded.cacheable) memoryPut(key, loaded.body, ttl, now);
  return jsonResponse(loaded.body, loaded.cacheable ? ttl : 0);
}

// ---------------------------------------------------------------------------
// R2 sticker pack
// ---------------------------------------------------------------------------

interface R2ObjectLike {
  body: ReadableStream | null;
  httpMetadata?: { contentType?: string };
  text: () => Promise<string>;
}

interface BucketLike {
  get: (key: string) => Promise<R2ObjectLike | null>;
}

function stickerBucket(): BucketLike | null {
  return getWorkerBinding<BucketLike>('DECORATIONS') ?? getWorkerBinding<BucketLike>('COVERS');
}

/** Returns the manifest `items` array, or null when absent or invalid. */
async function readStickerManifest(): Promise<unknown[] | null> {
  const bucket = stickerBucket();
  if (!bucket) return null;
  const obj = await bucket.get(MANIFEST_KEY).catch(() => null);
  if (!obj) return null;
  try {
    const parsed: unknown = JSON.parse(await obj.text());
    if (isRec(parsed) && Array.isArray(parsed.items)) return parsed.items;
  } catch {
    // fall through to the warning below
  }
  console.warn('[media] sticker manifest is invalid');
  return null;
}

function manifestStickers(items: unknown[], q: string): MediaCatalogItem[] {
  const needle = q.toLowerCase();
  const out: MediaCatalogItem[] = [];
  for (const raw of items) {
    if (!isRec(raw)) continue;
    const id = text(raw.id);
    const file = text(raw.file);
    if (!id || !file || !STICKER_FILE_RE.test(file) || file.includes('..')) continue;
    const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [];
    if (needle && !id.toLowerCase().includes(needle) && !tags.some((t) => t.toLowerCase().includes(needle))) continue;
    const path = `/api/v1/media/stickers/file/${file}`;
    out.push({ id, url: path, previewUrl: path, width: dimension(raw.width), height: dimension(raw.height), kind: 'sticker' });
  }
  return out;
}

function dedupeById(items: MediaCatalogItem[]): MediaCatalogItem[] {
  const seen = new Map<string, MediaCatalogItem>();
  for (const item of items) {
    if (!seen.has(item.id)) seen.set(item.id, item);
  }
  return [...seen.values()];
}

function contentTypeFor(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

mediaRouter.get('/gifs', async (c) => {
  const q = queryText(c.req.query('q'));
  const limit = queryLimit(c.req.query('limit'));
  const page = queryPage(c.req.query('page'));
  const active = activeProvider();
  if (!active) return c.json({ items: [], configured: false, provider: null, nextPage: null });
  const key = `/api/v1/media/gifs?q=${encodeURIComponent(q)}&limit=${limit}&page=${page}`;
  return serveCached(c, key, q ? SEARCH_TTL_SECONDS : TRENDING_TTL_SECONDS, async () => {
    const result = await fetchProvider(active, 'gif', q, limit, page);
    if (result === null) {
      return { body: { items: [], configured: true, provider: active.name, degraded: true, nextPage: null }, cacheable: false };
    }
    return { body: { items: result.items, configured: true, provider: active.name, nextPage: result.nextPage }, cacheable: true };
  });
});

mediaRouter.get('/stickers', async (c) => {
  const q = queryText(c.req.query('q'));
  const limit = queryLimit(c.req.query('limit'));
  const page = queryPage(c.req.query('page'));
  const active = activeProvider();
  const key = `/api/v1/media/stickers?q=${encodeURIComponent(q)}&limit=${limit}&page=${page}`;
  return serveCached(c, key, q ? SEARCH_TTL_SECONDS : TRENDING_TTL_SECONDS, async () => {
    const manifest = await readStickerManifest();
    if (!manifest && !active) return { body: { items: [], configured: false, provider: null, nextPage: null }, cacheable: true };

    // The R2 pack is a small curated set: it is returned in full on page 1 only and
    // does not count against `limit`. Pages 2+ carry provider stickers only.
    const pack = page === 1 ? manifest : null;
    let items: MediaCatalogItem[] = pack ? manifestStickers(pack, q) : [];
    let provider: string | null = pack ? 'r2' : (active?.name ?? null);
    let nextPage: number | null = null;
    let degraded = false;
    if (active) {
      const remote = await fetchProvider(active, 'sticker', q, limit, page);
      if (remote === null) {
        degraded = true;
      } else {
        items = dedupeById([...items, ...remote.items]);
        nextPage = remote.nextPage;
        if (provider === null) provider = active.name;
      }
    }
    const body: Rec = { items, configured: true, provider, nextPage };
    if (degraded) body.degraded = true;
    return { body, cacheable: !degraded };
  });
});

mediaRouter.get('/stickers/file/:filename', async (c) => {
  const filename = c.req.param('filename');
  if (!STICKER_FILE_RE.test(filename) || filename.includes('..')) {
    return c.json({ error: 'invalid filename' }, 400);
  }
  const bucket = stickerBucket();
  if (!bucket) return c.json({ error: 'not found' }, 404);
  const obj = await bucket.get(`stickers/${filename}`).catch(() => null);
  if (!obj || !obj.body) return c.json({ error: 'not found' }, 404);
  const type = obj.httpMetadata?.contentType ?? contentTypeFor(filename);
  return new Response(obj.body, {
    headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
});
