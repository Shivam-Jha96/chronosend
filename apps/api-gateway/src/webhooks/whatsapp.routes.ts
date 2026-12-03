import type { FastifyInstance } from 'fastify';
import { computeContentSha256 } from '@scheduler/crypto';
import { tryRecordInboundWebhookEvent } from '@scheduler/database';
import {
  isTimestampWithinReplayWindow,
  verifyMetaSignature,
} from './whatsapp-signature.js';
import {
  routeInboundWhatsAppMessage,
  type InboundMessage,
  type InboundRouterDeps,
} from './inbound-router.js';
import type { DbPool } from '../services/opt-out.service.js';

export interface WhatsAppRoutesConfig {
  appSecret: string;
  verifyToken: string;
  pool: DbPool;
  routerDeps: InboundRouterDeps;
  onAsyncError?: (err: unknown) => void;
}

interface MetaWebhookBody {
  entry?: Array<{
    changes?: Array<{
      value?: {
        messages?: InboundMessage[];
      };
    }>;
  }>;
}

export function registerWhatsAppWebhookRoutes(
  fastify: FastifyInstance,
  cfg: WhatsAppRoutesConfig,
): void {
  // Meta Webhook Verification Handshake
  fastify.get('/webhooks/whatsapp', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const mode = query['hub.mode'];
    const token = query['hub.verify_token'];
    const challenge = query['hub.challenge'];

    if (mode === 'subscribe' && token === cfg.verifyToken && challenge) {
      return reply.status(200).type('text/plain').send(challenge);
    }

    return reply.status(403).send({ error: 'Forbidden' });
  });

  // Meta Inbound Webhook Ingress
  fastify.post(
    '/webhooks/whatsapp',
    { config: { rawBody: true } },
    async (request, reply) => {
      const signature = request.headers['x-hub-signature-256'] as
        | string
        | undefined;
      const rawBody =
        (request as unknown as { rawBody?: string | Buffer }).rawBody ??
        JSON.stringify(request.body ?? {});

      if (!verifyMetaSignature(rawBody, signature, cfg.appSecret)) {
        return reply.status(401).send({ error: 'Invalid signature' });
      }

      const body = request.body as MetaWebhookBody | undefined;
      const messages: InboundMessage[] = [];
      for (const entry of body?.entry ?? []) {
        for (const change of entry.changes ?? []) {
          for (const msg of change.value?.messages ?? []) {
            if (!isTimestampWithinReplayWindow(msg.timestamp)) {
              return reply
                .status(400)
                .send({ error: 'Webhook timestamp outside replay window' });
            }
            messages.push(msg);
          }
        }
      }

      // Deduplicate & dispatch asynchronously so we ACK <= 50ms
      for (const msg of messages) {
        const recorded = await tryRecordInboundWebhookEvent(cfg.pool, {
          webhookEventId: msg.id,
          source: 'whatsapp-cloud-api',
          eventType: msg.type,
          payloadSha256: computeContentSha256(JSON.stringify(msg)),
        });
        if (recorded) {
          setImmediate(() => {
            routeInboundWhatsAppMessage(cfg.routerDeps, msg).catch((err) => {
              cfg.onAsyncError?.(err);
            });
          });
        }
      }

      return reply.status(200).send({ status: 'ok' });
    },
  );
}
