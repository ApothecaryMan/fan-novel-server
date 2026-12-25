import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { prettyJSON } from 'hono/pretty-json';
import { requestId } from 'hono/request-id';
import { novelsRouter } from './routes/novels.js';
import { chaptersRouter, chaptersTimelineRouter } from './routes/chapters.js';
import { commentsNovelsRouter, commentsRouter, adminCommentsRouter } from './routes/comments.js';
import { uploadRouter } from './routes/upload.js';
import { decorationsRouter } from './routes/decorations.js';
import { imageResizeRouter } from './routes/imageResize.js';
import { authRouter } from './routes/auth.js';
import { profileRouter } from './routes/profile.js';
import { authorKeysRouter } from './routes/authorKeys.js';
import { syncRouter } from './routes/sync.js';
import { authorRouter } from './routes/author.js';
import { adminRouter } from './routes/admin.js';
import { storeRouter, storeAdminRouter } from './routes/store.js';
import { iapRouter } from './routes/iap.js';
import { legalRouter } from './routes/legal.js';
import { appUpdateRouter } from './routes/appUpdate.js';
import { appConfigRouter } from './routes/appConfig.js';
import { statsRouter } from './routes/stats.js';
import { mediaRouter } from './routes/media.js';
import { rateLimit } from './middleware/rateLimit.js';
import { edgeCacheComments } from './middleware/edgeCache.js';
import { checkDb, initDb, isDbAvailable } from './database/db.js';
import { getEnv, isWorkersRuntime } from './config/env.js';

export function createApp() {
  const env = getEnv();
  const app = new Hono();

  app.use('*', requestId());
  app.use('*', logger());
  const corsAllowlist = env.CORS_ORIGIN === '*' ? [] : env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
  app.use('*', cors({
    origin: env.isProd ? corsAllowlist : '*',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  }));
  if (!env.isProd) app.use('*', prettyJSON());

  app.use('/api/v1/auth/*', rateLimit(30));
  app.use('/api/v1/users/*', rateLimit(30));
  app.use('/api/v1/author/keys*', rateLimit(10));
  app.use('/api/v1/upload/*', rateLimit(20));
  app.use('/api/v1/admin/*', rateLimit(60));
  // Sync is the one authenticated write surface a client hits in a tight loop
  // (outbox flush + pull on foreground), so it gets the same budget as the read
  // paths rather than the auth budget — but it IS limited: an unauthenticated
  // or replaying client must not be able to drive a 500-row push per request.
  app.use('/api/v1/sync/*', rateLimit(60));
  app.use('/api/v1/novels/*/comments*', rateLimit(60));
  app.use('/api/v1/comments/*', rateLimit(60));
  app.use('/api/v1/store/*', rateLimit(60));
  app.use('/api/v1/iap/*', rateLimit(60));
  app.use('/api/v1/stats/*', rateLimit(60));
  app.use('/api/v1/media/*', rateLimit(60));

  // Edge cache for anonymous reads. Must run BEFORE the routes so a
  // public read can be served without touching Neon at all. It self-disables
  // for any request carrying Authorization, a moderator `status` param, or in
  // LAN mode, and never caches the comments watermark endpoint. No-ops on Node.
  app.use(edgeCacheComments());

  // Ensure DB is initialized (pg Pool on Node, neon-http on Workers) before routes run.
  app.use('*', async (_c, next) => {
    await initDb();
    await next();
  });

  app.onError((err, c) => {
    console.error(`[${c.get('requestId') ?? 'no-id'}]`, err);
    return c.json({ error: 'internal server error', requestId: c.get('requestId') ?? null }, 500);
  });

  // Upload serving: covers/avatars/banners, one folder per kind in the same
  // bucket. R2 binding → local disk (Node) → 404. One GET route
  // on both runtimes; falls through with next() on miss.
  const uploadFolders = new Set(['covers', 'avatars', 'banners']);
  app.get('/uploads/:folder/:filename', async (c, next) => {
    const folder = c.req.param('folder');
    const name = c.req.param('filename');
    if (!uploadFolders.has(folder)) return c.json({ error: 'not found' }, 404);
    if (!/^[\w.-]+\.(png|jpg|jpeg|webp|gif)$/i.test(name)) return c.json({ error: 'invalid filename' }, 400);
    // 1. R2 binding when present (Workers).
    const bucket = (globalThis as any).__WORKER_BINDINGS__?.COVERS as
      | { get: (k: string) => Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string } } | null> }
      | undefined;
    if (bucket) {
      const obj = await bucket.get(`${folder}/${name}`);
      if (obj) {
        const type = obj.httpMetadata?.contentType ?? 'image/png';
        return new Response(obj.body, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' } });
      }
    }
    await next();
  });
  app.get('/uploads/comments/:userId/:filename', async (c, next) => {
    const userId = c.req.param('userId');
    const name = c.req.param('filename');
    if (!/^[0-9a-f-]{36}$/i.test(userId)) return c.json({ error: 'not found' }, 404);
    if (!/^[\w.-]+\.(png|jpg|jpeg|webp|gif|mp4|aac|ogg|webm)$/i.test(name)) return c.json({ error: 'invalid filename' }, 400);
    const bucket = (globalThis as any).__WORKER_BINDINGS__?.COVERS as
      | { get: (k: string) => Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string } } | null> }
      | undefined;
    if (bucket) {
      const obj = await bucket.get(`comments/${userId}/${name}`);
      if (obj) {
        const type = obj.httpMetadata?.contentType ?? 'application/octet-stream';
        return new Response(obj.body, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' } });
      }
    }
    await next();
  });
  // 3. Local disk (Node only; Workers has no filesystem).
  if (!isWorkersRuntime()) {
    app.use('/uploads/*', serveStatic({ root: './' }));
  }

  // Liveness probe for uptime monitors: never touches the database, so a
  // 1-minute ping cannot keep serverless compute awake. Point monitors here;
  // keep /health (below) for real diagnostics.
  app.get('/health/live', (c) => {
    return c.json({ status: 'ok', service: 'Web Novel Hono API', version: '1.0.0' });
  });

  app.get('/health', async (c) => {
    const db = isDbAvailable() ? await checkDb() : false;
    return c.json({
      status: 'ok', service: 'Web Novel Hono API', version: '1.0.0',
      timestamp: new Date().toISOString(), db: isDbAvailable() ? (db ? 'up' : 'down') : 'memory',
    });
  });

  // Google Search Console ownership verification (URL-prefix property).
  // Serves the exact file content Google expects at the site root.
  app.get('/googleb9eb2d8f3b8ff1cb.html', (c) => {
    return c.text('google-site-verification: googleb9eb2d8f3b8ff1cb.html');
  });

  app.get('/', (c) => {
    return c.html(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Fan Novel</title></head><body style="font-family:system-ui;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.7"><h1>Fan Novel</h1><ul><li><a href="/privacy">سياسة الخصوصية — Privacy Policy</a></li><li><a href="/terms">شروط الاستخدام — Terms of Use</a></li><li><a href="/account-deletion">حذف الحساب — Account Deletion</a></li></ul></body></html>`);
  });
  app.route('/', legalRouter);

  app.route('/api/v1/auth', authRouter);
  app.route('/api/v1/users', profileRouter);
  app.route('/api/v1/author/keys', authorKeysRouter);
  app.route('/api/v1/sync', syncRouter);
  app.route('/api/v1/author', authorRouter);
  app.route('/api/v1/admin', adminRouter);
  app.route('/api/v1/store', storeRouter);
  app.route('/api/v1/admin/store', storeAdminRouter);
  app.route('/api/v1/iap', iapRouter);
  app.route('/api/v1/novels', novelsRouter);
  app.route('/api/v1/novels', chaptersRouter);
  app.route('/api/v1/novels', commentsNovelsRouter);
  app.route('/api/v1/comments', commentsRouter);
  app.route('/api/v1/admin/comments', adminCommentsRouter);
  app.route('/api/v1/chapters', chaptersTimelineRouter);
  app.route('/api/v1/upload', uploadRouter);
  app.route('/api/v1/decorations', decorationsRouter);
  app.route('/api/v1/image', imageResizeRouter);
  app.route('/api/v1/app', appUpdateRouter);
  app.route('/api/v1/app', appConfigRouter);
  app.route('/api/v1/stats', statsRouter);
  app.route('/api/v1/media', mediaRouter);

  app.get('/api/v1', (c) => {
    return c.json({
      message: 'مرحباً بك في واجهة برمجة تطبيقات قارئ الروايات (Web Novel API)',
      endpoints: {
        health: '/health',
        novelsList: '/api/v1/novels?page&limit&category&status&q&sortBy',
        novelDetails: '/api/v1/novels/:id',
        createNovel: 'POST /api/v1/novels',
        updateNovel: 'PUT /api/v1/novels/:id',
        deleteNovel: 'DELETE /api/v1/novels/:id',
        chaptersList: '/api/v1/novels/:novelId/chapters?page&limit&order',
        chapterContent: '/api/v1/novels/:novelId/chapters/:chapterNumber',
        chapterView: 'POST /api/v1/novels/:novelId/chapters/:chapterNumber/view {readSeconds?, progress?}',
        chapterTimeline: 'POST /api/v1/chapters/timeline',
        todayChapters: 'GET /api/v1/chapters/today',
        uploadImage: 'POST /api/v1/upload/image',
        commentsList: 'GET /api/v1/novels/:novelId/comments?chapter&cursor&limit&sort=new|top',
        commentsCount: 'GET /api/v1/novels/:novelId/comments/count',
        commentReplies: 'GET /api/v1/novels/:novelId/comments/:commentId/replies',
        commentPost: 'POST /api/v1/novels/:novelId/comments',
        commentVote: 'POST /api/v1/comments/:id/vote',
        commentAttachmentPresign: 'POST /api/v1/comments/uploads/presign',
      authorMine: 'GET /api/v1/author/mine?kind=author|translator',
      authorRequests: 'POST /api/v1/author/requests',
      myRequests: 'GET /api/v1/author/requests/mine',
      adminUsers: 'GET /api/v1/admin/users',
      adminRequests: 'GET /api/v1/admin/requests?status=pending',
        syncPush: 'POST /api/v1/sync/push',
        syncPull: 'POST /api/v1/sync/pull',
        syncStats: 'POST /api/v1/sync/stats',
        userProfile: 'GET /api/v1/users/me/profile',
        userPublicProfile: 'GET /api/v1/users/:id/profile',
        readersLeaderboard: 'GET /api/v1/stats/leaderboard?period=week|month|all&limit=10',
      },
    });
  });

  app.notFound((c) => c.json({ error: 'not found' }, 404));
  return app;
}
