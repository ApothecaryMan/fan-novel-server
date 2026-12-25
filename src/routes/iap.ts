import { Hono } from 'hono';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db, isDbAvailable, noteDbFailure } from '../database/db.js';
import { iapPurchases } from '../database/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { getCaller } from '../middleware/ownership.js';
import { getEnv } from '../config/env.js';
import { PurchaseError, grantPoints, refundPurchase } from '../features/economy/service.js';

export const iapRouter = new Hono();

const PACKAGES: Record<string, { points: number; currency: string }> = {
  pro_pack_small: { points: 500, currency: 'pro' },
  pro_pack_medium: { points: 1200, currency: 'pro' },
  pro_pack_large: { points: 3000, currency: 'pro' },
};

const verifySchema = z.object({ purchaseToken: z.string().min(1).max(255), sku: z.string().min(1).max(100) });

function stubAllowed(): boolean {
  const env = getEnv();
  return !env.isProd && env.IAP_ALLOW_STUB === 'true';
}

iapRouter.post('/verify', requireAuth, async (c) => {
  const caller = await getCaller(c);
  if (!caller.row) return c.json({ error: 'unauthorized' }, 401);
  if (!stubAllowed()) return c.json({ error: 'play_unavailable' }, 503);
  const parsed = verifySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid receipt' }, 400);
  const pack = PACKAGES[parsed.data.sku];
  if (!pack) return c.json({ error: 'unknown sku' }, 400);
  if (!isDbAvailable()) return c.json({ error: 'store unavailable' }, 503);
  try {
    const existing = await db.select().from(iapPurchases).where(eq(iapPurchases.purchaseToken, parsed.data.purchaseToken)).limit(1);
    if (existing.length) return c.json({ success: true, verification: 'stubbed', replayed: true });
    await db.insert(iapPurchases).values({
      purchaseToken: parsed.data.purchaseToken, userId: caller.row!.id, sku: parsed.data.sku,
      pointsGranted: pack.points, currency: pack.currency, status: 'granted',
    });
    await grantPoints(db, {
      userId: caller.row!.id, amount: pack.points, currency: pack.currency, type: 'iap_purchase',
      key: `iap:${parsed.data.purchaseToken}`, source: 'iap', referenceType: 'iap', referenceId: parsed.data.purchaseToken,
    });
    await db.update(iapPurchases).set({ acknowledgedAt: new Date() })
      .where(eq(iapPurchases.purchaseToken, parsed.data.purchaseToken)).catch(() => null);
    return c.json({ success: true, verification: 'stubbed', replayed: false });
  } catch (e: any) {
    if (String(e?.cause?.code ?? e?.code) === '23505') return c.json({ success: true, replayed: true });
    if (e instanceof PurchaseError) return c.json({ error: e.code }, e.status);
    noteDbFailure();
    return c.json({ error: 'store unavailable' }, 503);
  }
});

const SUBSCRIPTION_PLANS: Record<string, { durationDays: number; label: string }> = {
  pro_monthly: { durationDays: 30, label: 'monthly' },
  pro_yearly: { durationDays: 365, label: 'yearly' },
};

const verifySubscriptionSchema = z.object({
  purchaseToken: z.string().min(1).max(512),
  productId: z.enum(['pro_monthly', 'pro_yearly']),
});

iapRouter.post('/subscriptions/verify', requireAuth, async (c) => {
  const caller = await getCaller(c);
  if (!caller.row) return c.json({ error: 'unauthorized' }, 401);
  if (!stubAllowed()) return c.json({ error: 'play_unavailable' }, 503);
  const parsed = verifySubscriptionSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid subscription receipt' }, 400);
  const planMeta = SUBSCRIPTION_PLANS[parsed.data.productId];
  const expiresAt = new Date(Date.now() + planMeta.durationDays * 86_400_000).toISOString();
  return c.json({
    success: true,
    verification: 'stubbed',
    productId: parsed.data.productId,
    plan: 'pro',
    expiresAt,
  });
});

iapRouter.post('/webhook', async (c) => {
  if (!stubAllowed()) return c.json({ error: 'play_unavailable' }, 503);
  const secret = getEnv().IAP_WEBHOOK_SECRET ?? '';
  const auth = c.req.header('Authorization') ?? '';
  if (!secret || auth !== `Bearer ${secret}`) return c.json({ error: 'unauthorized' }, 401);
  const body = await c.req.json().catch(() => null);
  const type = body?.messageType ?? body?.type ?? '';
  if (type === 'subscriptionNotification') {
    const productId = String(body?.subscriptionId ?? body?.productId ?? '');
    const token = String(body?.purchaseToken ?? body?.token ?? '');
    if (!token || !SUBSCRIPTION_PLANS[productId]) {
      return c.json({ success: true, ignored: 'subscription' });
    }
    return c.json({
      success: true,
      handled: 'subscriptionNotification',
      productId,
      verification: 'stubbed',
    });
  }
  const token = body?.purchaseToken ?? body?.token ?? '';
  if (!token || type !== 'voidedPurchase') return c.json({ error: 'invalid notification' }, 400);
  if (!isDbAvailable()) return c.json({ error: 'store unavailable' }, 503);
  try {
    const res = await refundPurchase(db, { purchaseToken: token });
    return c.json({ success: true, ...res });
  } catch (e) {
    // A duplicate delivery racing another refund is an idempotent replay, not
    // an outage: the losing insert hits the ledger's unique key. Treat it like
    // the verify path does, and never trip the breaker for it.
    if (String((e as { cause?: { code?: string }; code?: string })?.cause?.code
      ?? (e as { code?: string })?.code) === '23505') {
      return c.json({ success: true, replayed: true });
    }
    if (e instanceof PurchaseError) return c.json({ error: e.code }, e.status);
    noteDbFailure();
    return c.json({ error: 'store unavailable' }, 503);
  }
});
