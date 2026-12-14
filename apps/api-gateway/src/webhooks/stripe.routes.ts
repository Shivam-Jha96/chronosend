import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import rateLimitPlugin from '@fastify/rate-limit';
import {
  markWebhookEventProcessed,
  tryRecordInboundWebhookEvent,
  upsertUserSubscription,
  type SubscriptionStatus,
  type SubscriptionTier,
} from '@chronosend/database';
import type { PortalEventBus } from '../portal/portal-event-bus.js';

export type StripeDbPool = Parameters<typeof tryRecordInboundWebhookEvent>[0];

export interface StripeRoutesConfig {
  pool: StripeDbPool;
  webhookSecret: string;
  replayWindowSeconds?: number;
  eventBus?: PortalEventBus;
}

export interface StripeSignatureVerifyResult {
  valid: boolean;
  reason?: 'MISSING_HEADER' | 'MALFORMED_HEADER' | 'TIMESTAMP_EXPIRED' | 'SIGNATURE_MISMATCH';
  timestamp?: number;
}

const DEFAULT_REPLAY_WINDOW_SECONDS = 300;

/**
 * Verifies Stripe `stripe-signature` header (`t=<ts>,v1=<hex>`) against raw body bytes
 * using HMAC-SHA256, `crypto.timingSafeEqual`, and a 300-second replay window (`T-M7-02`).
 */
export function verifyStripeSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
  options?: { toleranceSeconds?: number; nowSeconds?: number },
): StripeSignatureVerifyResult {
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return { valid: false, reason: 'MISSING_HEADER' };
  }

  let timestampRaw: string | undefined;
  const v1Signatures: string[] = [];

  for (const part of signatureHeader.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') {
      timestampRaw = val;
    } else if (key === 'v1' && val) {
      v1Signatures.push(val.toLowerCase());
    }
  }

  if (!timestampRaw || !/^\d+$/.test(timestampRaw) || v1Signatures.length === 0) {
    return { valid: false, reason: 'MALFORMED_HEADER' };
  }

  const timestamp = Number.parseInt(timestampRaw, 10);
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options?.toleranceSeconds ?? DEFAULT_REPLAY_WINDOW_SECONDS;
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { valid: false, reason: 'TIMESTAMP_EXPIRED', timestamp };
  }

  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const signedPayload = `${timestampRaw}.${rawText}`;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('hex')
    .toLowerCase();
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const candidateHex of v1Signatures) {
    if (!/^[0-9a-f]{64}$/.test(candidateHex)) continue;
    const providedBuf = Buffer.from(candidateHex, 'hex');
    if (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { valid: true, timestamp };
    }
  }

  return { valid: false, reason: 'SIGNATURE_MISMATCH', timestamp };
}

function normalizeTier(raw: unknown): SubscriptionTier {
  const upper = typeof raw === 'string' ? raw.toUpperCase() : '';
  if (upper.includes('BUSINESS') || upper.includes('ENTERPRISE')) return 'BUSINESS';
  if (upper.includes('PRO')) return 'PRO';
  return 'FREE';
}

function normalizeStatus(raw: unknown, eventType: string): SubscriptionStatus {
  if (eventType === 'customer.subscription.deleted') return 'CANCELLED';
  const upper = typeof raw === 'string' ? raw.toUpperCase() : '';
  if (upper === 'TRIALING') return 'TRIALING';
  if (upper === 'PAST_DUE') return 'PAST_DUE';
  if (upper === 'CANCELED' || upper === 'CANCELLED') return 'CANCELLED';
  if (upper === 'INCOMPLETE') return 'INCOMPLETE';
  return 'ACTIVE';
}

interface StripeEventPayload {
  id?: string;
  type?: string;
  data?: {
    object?: {
      id?: string;
      customer?: string;
      subscription?: string;
      status?: string;
      current_period_end?: number;
      client_reference_id?: string;
      metadata?: Record<string, string | undefined>;
    };
  };
}

export async function registerStripeWebhookRoutes(
  fastify: FastifyInstance,
  config: StripeRoutesConfig,
): Promise<void> {
  if (!fastify.hasDecorator('rateLimit')) {
    await fastify.register(rateLimitPlugin, {
      global: true,
      max: 600,
      timeWindow: '1 minute',
    });
  }
  fastify.post(
    '/api/webhooks/stripe',
    { config: { rawBody: true } },
    async (request, reply) => {
      const rawBody = (request as unknown as { rawBody?: Buffer | string }).rawBody;
      const bodyPayload =
        rawBody !== undefined
          ? rawBody
          : typeof request.body === 'string'
            ? request.body
            : JSON.stringify(request.body ?? {});

      const sigHeaderRaw = request.headers['stripe-signature'];
      const sigHeader = Array.isArray(sigHeaderRaw) ? sigHeaderRaw[0] : sigHeaderRaw;

      const verify = verifyStripeSignature(bodyPayload, sigHeader, config.webhookSecret, {
        toleranceSeconds: config.replayWindowSeconds ?? DEFAULT_REPLAY_WINDOW_SECONDS,
      });

      if (!verify.valid) {
        return reply.status(401).send({
          error: 'INVALID_STRIPE_SIGNATURE',
          reason: verify.reason,
        });
      }

      const event = (
        typeof request.body === 'string' ? JSON.parse(request.body) : (request.body ?? {})
      ) as StripeEventPayload;

      if (!event.id || !event.type) {
        return reply.status(400).send({
          error: 'INVALID_STRIPE_EVENT',
          message: 'Stripe event payload must include id and type.',
        });
      }

      const rawText = Buffer.isBuffer(bodyPayload) ? bodyPayload.toString('utf8') : bodyPayload;
      const payloadSha256 = crypto.createHash('sha256').update(rawText).digest('hex');

      const isFirstSeen = await tryRecordInboundWebhookEvent(config.pool, {
        webhookEventId: event.id,
        source: 'STRIPE',
        eventType: event.type,
        payloadSha256,
      });

      if (!isFirstSeen) {
        return reply.status(200).send({
          status: 'duplicate',
          eventId: event.id,
        });
      }

      const obj = event.data?.object ?? {};
      const userId = obj.metadata?.userId ?? obj.metadata?.user_id ?? obj.client_reference_id;

      if (
        userId &&
        (event.type === 'customer.subscription.created' ||
          event.type === 'customer.subscription.updated' ||
          event.type === 'customer.subscription.deleted' ||
          event.type === 'checkout.session.completed')
      ) {
        const status = normalizeStatus(obj.status, event.type);
        const tier: SubscriptionTier =
          status === 'CANCELLED'
            ? 'FREE'
            : normalizeTier(obj.metadata?.tier ?? obj.metadata?.plan ?? 'PRO');
        const periodEnd =
          typeof obj.current_period_end === 'number'
            ? new Date(obj.current_period_end * 1000)
            : null;

        await upsertUserSubscription(config.pool, {
          userId,
          tier,
          stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : null,
          stripeSubscriptionId:
            typeof obj.subscription === 'string'
              ? obj.subscription
              : event.type.startsWith('customer.subscription.') && typeof obj.id === 'string'
                ? obj.id
                : null,
          status,
          currentPeriodEnd: periodEnd,
        });

        config.eventBus?.emitUserEvent(userId, {
          type: 'billing.subscription_updated',
          data: { tier, status, eventId: event.id },
        });
      }

      await markWebhookEventProcessed(config.pool, event.id);

      return reply.status(200).send({
        status: 'processed',
        eventId: event.id,
        eventType: event.type,
      });
    },
  );
}
