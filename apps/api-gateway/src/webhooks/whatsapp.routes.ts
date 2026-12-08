import type { FastifyInstance } from 'fastify';
import { computeContentSha256 } from '@chronosend/crypto';
import { tryRecordInboundWebhookEvent } from '@chronosend/database';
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
import type { WabaQualityMonitorService } from '../services/waba-quality-monitor.service.js';

export interface WhatsAppRoutesConfig {
  appSecret: string;
  verifyToken: string;
  pool: DbPool;
  routerDeps: InboundRouterDeps;
  qualityMonitor?: WabaQualityMonitorService;
  onMetaErrorMetric?: (code: string) => void;
  onQualityRatingChange?: (rating: string) => void;
  onIdempotencyConflict?: (reason: string) => void;
  onAsyncError?: (err: unknown) => void;
}

interface MetaStatusEvent {
  id?: string;
  status?: string;
  recipient_id?: string;
  errors?: Array<{
    code?: number;
    title?: string;
    message?: string;
  }>;
}

interface MetaContactEntry {
  wa_id?: string;
  profile?: {
    name?: string;
  };
}

interface MetaWebhookBody {
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        messages?: InboundMessage[];
        contacts?: MetaContactEntry[];
        statuses?: MetaStatusEvent[];
        quality_rating?: string;
        current_limit?: string;
        event?: string;
      };
    }>;
  }>;
}

const QUALITY_SIGNAL_META_ERROR_CODES = new Set([131051, 131056]);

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
      const qualityUpdates: string[] = [];

      for (const entry of body?.entry ?? []) {
        for (const change of entry.changes ?? []) {
          // 1. WABA Quality Rating Downgrade Webhooks
          if (change.field === 'phone_number_quality_update') {
            const rating = (
              change.value?.quality_rating ??
              change.value?.event ??
              ''
            ).toUpperCase();
            if (rating === 'GREEN' || rating === 'YELLOW' || rating === 'RED') {
              qualityUpdates.push(rating);
            }
          }

          // 2. Delivery Status Error Signals (e.g., 131051 / 131056)
          for (const st of change.value?.statuses ?? []) {
            for (const err of st.errors ?? []) {
              if (err.code !== undefined) {
                cfg.onMetaErrorMetric?.(String(err.code));
                if (QUALITY_SIGNAL_META_ERROR_CODES.has(err.code)) {
                  cfg.qualityMonitor?.recordSignal(1);
                }
              }
            }
          }

          // 3. Inbound Messages + Contact Profile Name Enrichment
          const contacts = change.value?.contacts ?? [];
          for (const msg of change.value?.messages ?? []) {
            if (!isTimestampWithinReplayWindow(msg.timestamp)) {
              return reply
                .status(400)
                .send({ error: 'Webhook timestamp outside replay window' });
            }
            const matchedContact =
              contacts.find((c) => c.wa_id && c.wa_id === msg.from) ??
              contacts[0];
            const profileName = matchedContact?.profile?.name?.trim();
            messages.push(profileName ? { ...msg, profileName } : msg);
          }
        }
      }

      // Dispatch WABA quality rating updates asynchronously
      for (const rating of qualityUpdates) {
        cfg.onQualityRatingChange?.(rating);
        if (cfg.qualityMonitor) {
          setImmediate(() => {
            cfg.qualityMonitor!.handleQualityRatingChange(rating).catch((err) => {
              cfg.onAsyncError?.(err);
            });
          });
        }
      }

      // Deduplicate & dispatch inbound messages asynchronously so we ACK <= 50ms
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
        } else {
          cfg.onIdempotencyConflict?.('webhook_duplicate');
        }
      }

      return reply.status(200).send({ status: 'ok' });
    },
  );
}
