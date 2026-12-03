import { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

export interface RecordInboundWebhookEventInput {
  webhookEventId: string;
  source?: string;
  eventType: string;
  payloadSha256: string;
}

export async function tryRecordInboundWebhookEvent(
  pool: Queryable,
  input: RecordInboundWebhookEventInput
): Promise<boolean> {
  const source = input.source ?? 'META_WHATSAPP';
  const result = await pool.query<{ webhook_event_id: string }>(
    `INSERT INTO inbound_webhook_events (
       webhook_event_id,
       source,
       event_type,
       payload_sha256
     )
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (webhook_event_id) DO NOTHING
     RETURNING webhook_event_id`,
    [input.webhookEventId, source, input.eventType, input.payloadSha256]
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

export async function markWebhookEventProcessed(
  pool: Queryable,
  webhookEventId: string
): Promise<void> {
  await pool.query(
    `UPDATE inbound_webhook_events
     SET processed_at = NOW()
     WHERE webhook_event_id = $1`,
    [webhookEventId]
  );
}
