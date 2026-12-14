import type { FastifyInstance } from 'fastify';
import rateLimitPlugin from '@fastify/rate-limit';
import {
  canonicalizeE164,
  computeContentSha256,
  computePhoneBlindIndex,
  type AppDekKeyRing,
  type KmsEnvelopeService,
} from '@chronosend/crypto';
import {
  cancelScheduleForUser,
  completeScheduleImportBatch,
  createScheduleImportBatch,
  createScheduledMessage,
  findScheduleByIdForUser,
  getUserSubscriptionTier,
  listPlatformSessionsForUser,
  listSchedulesForUser,
  setScheduleAutoFallbackForUser,
  updateScheduleMessageContent,
  updateScheduleTimeForUser,
  upsertPlatformSession,
  type ScheduleListFilter,
} from '@chronosend/database';
import { adapterRegistry } from '@chronosend/adapter-registry';
import { SignalAdapter } from '@chronosend/adapter-signal';
import { buildWaMeLink } from '@chronosend/adapter-whatsapp-cloud-api';
import { extractWallClockAnchor, parseRecurrenceRule } from '@chronosend/temporal';
import {
  authenticatePortalRequest,
  type AuthenticatePortalOptions,
} from '../auth/session-auth.js';
import {
  checkSenderQuotasAndSpam,
  validatePlainTextAndMedia,
} from '../services/anti-abuse.service.js';
import { portalEventBus as defaultEventBus, type PortalEventBus } from './portal-event-bus.js';

export type PortalDbPool = Parameters<typeof createScheduledMessage>[0];

export interface PortalRoutesConfig {
  pool?: PortalDbPool;
  appDek?: AppDekKeyRing;
  kmsEnvelope?: KmsEnvelopeService;
  blindIndexPepper?: string;
  jwtSecret: string;
  allowedOrigins?: string[];
  eventBus?: PortalEventBus;
}

export const BULK_CSV_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const BULK_CSV_MAX_ROWS = 1000;

/**
 * Strips leading spreadsheet formula injection prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * per T-M7-03 so exported/stored CSV fields cannot trigger formula execution.
 */
export function sanitizeCsvCell(value: string): string {
  return value.trim().replace(/^[=+\-@\t\r]+/, '').trim();
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function isValidE164(phone: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(phone.trim());
}

export async function registerPortalRoutes(
  fastify: FastifyInstance,
  config: PortalRoutesConfig,
): Promise<void> {
  if (!fastify.hasDecorator('rateLimit')) {
    await fastify.register(rateLimitPlugin, {
      global: true,
      max: 600,
      timeWindow: '1 minute',
    });
  }
  const eventBus = config.eventBus ?? defaultEventBus;
  const authOptions: AuthenticatePortalOptions = {
    jwtSecret: config.jwtSecret,
    allowedOrigins: config.allowedOrigins,
  };
  const pepper = config.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';

  // Accept text/csv payloads cleanly for streaming bulk CSV imports
  if (!fastify.hasContentTypeParser('text/csv')) {
    fastify.addContentTypeParser(
      'text/csv',
      { parseAs: 'string', bodyLimit: BULK_CSV_MAX_BYTES + 1024 },
      (_req, body, done) => {
        done(null, body);
      },
    );
  }

  // GET /api/v1/channels
  fastify.get('/api/v1/channels', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    const registeredAdapters = adapterRegistry.list().map((entry) => {
      const adapter = adapterRegistry.get(entry.channelId);
      return {
        channelId: adapter.channelId,
        displayName: adapter.displayName,
        capabilities: adapter.capabilities,
      };
    });

    let sessions: unknown[] = [];
    if (config.pool) {
      const rows = await listPlatformSessionsForUser(config.pool, auth.userId);
      sessions = rows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        accountIdentifier: row.account_identifier,
        status: row.status,
        metadata: row.metadata,
        lastHealthAt: row.last_health_at,
        createdAt: row.created_at,
      }));
    }

    return reply.status(200).send({
      adapters: registeredAdapters,
      sessions,
    });
  });

  // POST /api/v1/channels/signal/pair
  fastify.post('/api/v1/channels/signal/pair', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    if (!adapterRegistry.has('signal')) {
      return reply.status(404).send({
        error: 'ADAPTER_NOT_REGISTERED',
        message: 'Signal adapter is not registered.',
      });
    }

    const adapter = adapterRegistry.get('signal');
    if (!(adapter instanceof SignalAdapter)) {
      return reply.status(500).send({
        error: 'ADAPTER_MISMATCH',
        message: 'Registered signal adapter does not support QR pairing.',
      });
    }

    const body = (request.body ?? {}) as {
      accountId?: string;
      deviceName?: string;
    };
    const accountId = body.accountId?.trim() || `signal-${auth.userId}`;
    const deviceName = body.deviceName?.trim() || 'Chronosend Web Portal';

    const pairing = await adapter.startSecondaryDeviceQrPairing(accountId, deviceName);

    let savedSessionId: string | undefined;
    if (config.pool) {
      const sealed = config.kmsEnvelope
        ? await config.kmsEnvelope.encryptMessage(pairing.provisioningUri)
        : {
            messageContentEncrypted: Buffer.from(pairing.provisioningUri, 'utf8'),
            dekEncrypted: Buffer.from('mock-dek', 'utf8'),
            kmsKeyId: 'local-dev-key',
          };

      const session = await upsertPlatformSession(config.pool, {
        userId: auth.userId,
        channelId: 'signal',
        accountIdentifier: accountId,
        credentialsEncrypted: sealed.messageContentEncrypted,
        dekEncrypted: sealed.dekEncrypted,
        kmsKeyId: sealed.kmsKeyId,
        status: 'PENDING_PAIRING',
        metadata: {
          pairingSessionId: pairing.sessionId,
          deviceName,
        },
      });
      savedSessionId = session.id;
    }

    eventBus.emitUserEvent(auth.userId, {
      type: 'channel.signal_pairing_started',
      data: {
        accountId,
        sessionId: pairing.sessionId,
        status: pairing.status,
      },
    });

    return reply.status(200).send({
      sessionId: savedSessionId ?? pairing.sessionId,
      pairingSessionId: pairing.sessionId,
      provisioningUri: pairing.provisioningUri,
      qrPayload: pairing.qrPayload,
      status: pairing.status,
    });
  });

  // GET /api/v1/schedules
  fastify.get('/api/v1/schedules', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    if (!config.pool) {
      return reply.status(503).send({ error: 'DATABASE_UNAVAILABLE' });
    }

    const query = (request.query ?? {}) as {
      filter?: string;
      limit?: string;
      offset?: string;
    };
    const filter: ScheduleListFilter =
      query.filter === 'sent' || query.filter === 'all' ? query.filter : 'pending';
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 20;
    const offset = query.offset ? Number.parseInt(query.offset, 10) : 0;

    const result = await listSchedulesForUser(config.pool, auth.userId, {
      filter,
      limit: Number.isFinite(limit) ? limit : 20,
      offset: Number.isFinite(offset) ? offset : 0,
    });

    const items = result.rows.map((row) => ({
      id: row.id,
      status: row.status,
      scheduledAt: row.scheduled_at,
      senderTimezone: row.sender_timezone,
      dispatchMode: row.dispatch_mode,
      autoFallback: row.auto_fallback,
      recurrenceRule: row.recurrence_rule ?? null,
      channelId: row.channel_id ?? 'whatsapp-cloud-api',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));

    return reply.status(200).send({
      total: result.total,
      items,
    });
  });

  // POST /api/v1/schedules
  fastify.post('/api/v1/schedules', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    if (!config.pool || !config.appDek || !config.kmsEnvelope) {
      return reply.status(503).send({ error: 'SERVICE_UNAVAILABLE' });
    }

    const body = (request.body ?? {}) as {
      recipientE164?: string;
      recipientName?: string;
      message?: string;
      scheduledAtIso?: string;
      timezone?: string;
      repeatRule?: string;
      channelId?: string;
      platformSessionId?: string | null;
      autoFallback?: boolean;
    };

    const recipientRaw = body.recipientE164?.trim() ?? '';
    if (!isValidE164(recipientRaw)) {
      return reply.status(400).send({
        error: 'INVALID_RECIPIENT',
        message: 'recipientE164 must be a valid E.164 phone number (e.g. +14155550199).',
      });
    }

    const messageText = (body.message ?? '').trim();
    const mediaCheck = validatePlainTextAndMedia('text', messageText);
    if (!mediaCheck.allowed) {
      return reply.status(400).send({
        error: mediaCheck.reason ?? 'INVALID_MESSAGE',
        message: mediaCheck.errorMessage,
      });
    }

    const scheduledAt = body.scheduledAtIso ? new Date(body.scheduledAtIso) : null;
    if (!scheduledAt || Number.isNaN(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now()) {
      return reply.status(400).send({
        error: 'INVALID_SCHEDULE_TIME',
        message: 'scheduledAtIso must be a valid future ISO-8601 timestamp.',
      });
    }

    const contentSha256 = computeContentSha256(messageText);
    const tier =
      auth.tier ?? (await getUserSubscriptionTier(config.pool, auth.userId).catch(() => 'FREE' as const));
    const quotaCheck = await checkSenderQuotasAndSpam(config.pool, {
      userId: auth.userId,
      monthlyScheduledCount: 0,
      contentSha256,
      tier,
    });
    if (!quotaCheck.allowed) {
      return reply.status(429).send({
        error: quotaCheck.reason,
        message: quotaCheck.errorMessage,
      });
    }

    const timezone = body.timezone?.trim() || 'UTC';
    const recipientE164 = canonicalizeE164(recipientRaw);
    const senderPhoneHash = computeContentSha256(`portal:${auth.userId}:${pepper}`);
    const recipientPhoneHash = computePhoneBlindIndex(recipientE164, pepper);
    const sealed = await config.kmsEnvelope.encryptMessage(messageText);
    const waMeLink = buildWaMeLink(recipientE164, messageText);

    let recurrenceExtras: {
      recurrenceRule?: string;
      anchorDayOfMonth?: number;
      wallClockHour?: number;
      wallClockMinute?: number;
      maxOccurrences?: number;
      recurrenceUntilAt?: Date;
    } = {};
    if (body.repeatRule) {
      const parsedRule = parseRecurrenceRule(body.repeatRule);
      const anchor = extractWallClockAnchor(scheduledAt, timezone);
      recurrenceExtras = {
        recurrenceRule: parsedRule.canonical,
        anchorDayOfMonth: parsedRule.byMonthDay ?? anchor.anchorDayOfMonth,
        wallClockHour: anchor.wallClockHour,
        wallClockMinute: anchor.wallClockMinute,
        ...(parsedRule.count !== undefined ? { maxOccurrences: parsedRule.count } : {}),
        ...(parsedRule.until !== undefined ? { recurrenceUntilAt: parsedRule.until } : {}),
      };
    }

    const created = await createScheduledMessage(config.pool, {
      userId: auth.userId,
      senderPhoneHash,
      senderPhoneEncrypted: config.appDek.encryptProfileField(auth.userId),
      recipientPhoneHash,
      recipientPhoneEncrypted: config.appDek.encryptProfileField(recipientE164),
      recipientNameEncrypted: config.appDek.encryptProfileField(body.recipientName?.trim() || 'Recipient'),
      messageContentEncrypted: sealed.messageContentEncrypted,
      dekEncrypted: sealed.dekEncrypted,
      kmsKeyId: sealed.kmsKeyId,
      contentSha256,
      scheduledAt,
      senderTimezone: timezone,
      autoFallback: Boolean(body.autoFallback),
      waMeLink,
      idempotencyKey: `portal-${auth.userId}-${Date.now()}`,
      channelId: body.channelId ?? 'whatsapp-cloud-api',
      platformSessionId: body.platformSessionId ?? null,
      ...recurrenceExtras,
    });

    eventBus.emitUserEvent(auth.userId, {
      type: 'schedule.created',
      data: { id: created.id, status: created.status, scheduledAt: created.scheduled_at },
    });

    return reply.status(201).send({
      id: created.id,
      status: created.status,
      scheduledAt: created.scheduled_at,
      recurrenceRule: created.recurrence_rule ?? null,
      channelId: created.channel_id ?? 'whatsapp-cloud-api',
    });
  });

  // PATCH /api/v1/schedules/:id (strictly userId-scoped IDOR guard)
  fastify.patch('/api/v1/schedules/:id', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    if (!config.pool || !config.appDek || !config.kmsEnvelope) {
      return reply.status(503).send({ error: 'SERVICE_UNAVAILABLE' });
    }

    const { id } = request.params as { id: string };
    const existing = await findScheduleByIdForUser(config.pool, id, auth.userId);
    if (!existing) {
      return reply.status(404).send({
        error: 'NOT_FOUND',
        message: `Schedule ${id} not found for authenticated user.`,
      });
    }

    const body = (request.body ?? {}) as {
      message?: string;
      scheduledAtIso?: string;
      autoFallback?: boolean;
    };

    let updated = existing;

    if (typeof body.message === 'string') {
      const check = validatePlainTextAndMedia('text', body.message);
      if (!check.allowed) {
        return reply.status(400).send({ error: check.reason, message: check.errorMessage });
      }
      const recipientBuf = Buffer.isBuffer(existing.recipient_phone_encrypted)
        ? existing.recipient_phone_encrypted
        : Buffer.from(existing.recipient_phone_encrypted, 'base64');
      const recipientE164 = config.appDek.decryptProfileField(recipientBuf).plaintext;
      const sealed = await config.kmsEnvelope.encryptMessage(body.message);
      const next = await updateScheduleMessageContent(config.pool, id, auth.userId, {
        messageContentEncrypted: sealed.messageContentEncrypted,
        dekEncrypted: sealed.dekEncrypted,
        kmsKeyId: sealed.kmsKeyId,
        contentSha256: computeContentSha256(body.message),
        waMeLink: buildWaMeLink(recipientE164, body.message),
      });
      if (!next) {
        return reply.status(409).send({ error: 'NOT_EDITABLE' });
      }
      updated = next;
    }

    if (typeof body.scheduledAtIso === 'string') {
      const nextDate = new Date(body.scheduledAtIso);
      if (Number.isNaN(nextDate.getTime()) || nextDate.getTime() <= Date.now()) {
        return reply.status(400).send({
          error: 'INVALID_SCHEDULE_TIME',
          message: 'scheduledAtIso must be a valid future ISO-8601 timestamp.',
        });
      }
      const next = await updateScheduleTimeForUser(config.pool, id, auth.userId, nextDate);
      if (!next) {
        return reply.status(409).send({ error: 'NOT_EDITABLE' });
      }
      updated = next;
    }

    if (typeof body.autoFallback === 'boolean') {
      const next = await setScheduleAutoFallbackForUser(
        config.pool,
        id,
        auth.userId,
        body.autoFallback,
      );
      if (!next) {
        return reply.status(409).send({ error: 'AUTO_FALLBACK_NOT_ALLOWED' });
      }
      updated = next;
    }

    eventBus.emitUserEvent(auth.userId, {
      type: 'schedule.updated',
      data: { id: updated.id, status: updated.status, scheduledAt: updated.scheduled_at },
    });

    return reply.status(200).send({
      id: updated.id,
      status: updated.status,
      scheduledAt: updated.scheduled_at,
      autoFallback: updated.auto_fallback,
    });
  });

  // DELETE /api/v1/schedules/:id (strictly userId-scoped IDOR guard)
  fastify.delete('/api/v1/schedules/:id', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    if (!config.pool) {
      return reply.status(503).send({ error: 'DATABASE_UNAVAILABLE' });
    }

    const { id } = request.params as { id: string };
    const cancelled = await cancelScheduleForUser(
      config.pool,
      id,
      auth.userId,
      'PORTAL_CANCEL',
    );
    if (!cancelled) {
      return reply.status(404).send({
        error: 'NOT_FOUND',
        message: `Schedule ${id} not found or already finalized.`,
      });
    }

    eventBus.emitUserEvent(auth.userId, {
      type: 'schedule.cancelled',
      data: { id: cancelled.id, status: cancelled.status },
    });

    return reply.status(200).send({
      id: cancelled.id,
      status: cancelled.status,
    });
  });

  // POST /api/v1/schedules/bulk-csv (streaming CSV batch scheduler, <=2MB, <=1000 rows, formula-sanitized)
  fastify.post('/api/v1/schedules/bulk-csv', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    if (!config.pool || !config.appDek || !config.kmsEnvelope) {
      return reply.status(503).send({ error: 'SERVICE_UNAVAILABLE' });
    }

    let rawCsv = '';
    if (typeof request.body === 'string') {
      rawCsv = request.body;
    } else if (
      request.body &&
      typeof request.body === 'object' &&
      typeof (request.body as { csv?: unknown }).csv === 'string'
    ) {
      rawCsv = (request.body as { csv: string }).csv;
    } else {
      return reply.status(400).send({
        error: 'INVALID_CSV_PAYLOAD',
        message: 'Provide CSV content as text/csv or JSON { "csv": "..." }.',
      });
    }

    const byteLength = Buffer.byteLength(rawCsv, 'utf8');
    if (byteLength > BULK_CSV_MAX_BYTES) {
      return reply.status(413).send({
        error: 'CSV_TOO_LARGE',
        message: `CSV payload exceeds the ${BULK_CSV_MAX_BYTES} byte limit.`,
      });
    }

    const lines = rawCsv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length === 0) {
      return reply.status(400).send({
        error: 'EMPTY_CSV',
        message: 'CSV payload contains no rows.',
      });
    }

    // Optional header row detection
    const firstFields = parseCsvLine(lines[0]!).map((f) => f.trim().toLowerCase());
    const hasHeader =
      firstFields.includes('recipient') ||
      firstFields.includes('recipient_e164') ||
      firstFields.includes('message');
    const dataLines = hasHeader ? lines.slice(1) : lines;

    if (dataLines.length > BULK_CSV_MAX_ROWS) {
      return reply.status(400).send({
        error: 'CSV_ROW_LIMIT_EXCEEDED',
        message: `CSV exceeds maximum of ${BULK_CSV_MAX_ROWS} rows (received ${dataLines.length}).`,
      });
    }

    const batch = await createScheduleImportBatch(
      config.pool,
      auth.userId,
      dataLines.length,
    );

    const tier =
      auth.tier ?? (await getUserSubscriptionTier(config.pool, auth.userId).catch(() => 'FREE' as const));
    const senderPhoneHash = computeContentSha256(`portal:${auth.userId}:${pepper}`);

    let acceptedRows = 0;
    let rejectedRows = 0;
    const errors: Array<{ row: number; reason: string }> = [];
    const sanitizedPreview: Array<{ recipientE164: string; recipientName: string; message: string }> = [];

    for (let idx = 0; idx < dataLines.length; idx += 1) {
      const cols = parseCsvLine(dataLines[idx]!);
      // Expected columns: recipientE164, scheduledAtIso, message[, recipientName[, timezone[, repeatRule]]]
      const rawRecipientCol = (cols[0] ?? '').trim();
      const recipientRaw = isValidE164(rawRecipientCol)
        ? rawRecipientCol
        : sanitizeCsvCell(rawRecipientCol);
      const scheduledAtRaw = sanitizeCsvCell(cols[1] ?? '');
      const messageText = sanitizeCsvCell(cols[2] ?? '');
      const recipientName = sanitizeCsvCell(cols[3] ?? 'Recipient') || 'Recipient';
      const timezone = sanitizeCsvCell(cols[4] ?? 'UTC') || 'UTC';
      const repeatRule = sanitizeCsvCell(cols[5] ?? '');

      if (!isValidE164(recipientRaw)) {
        rejectedRows += 1;
        errors.push({ row: idx + 1, reason: 'INVALID_RECIPIENT_E164' });
        continue;
      }

      const scheduledAt = new Date(scheduledAtRaw);
      if (Number.isNaN(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now()) {
        rejectedRows += 1;
        errors.push({ row: idx + 1, reason: 'INVALID_FUTURE_TIME' });
        continue;
      }

      const mediaCheck = validatePlainTextAndMedia('text', messageText);
      if (!mediaCheck.allowed) {
        rejectedRows += 1;
        errors.push({ row: idx + 1, reason: mediaCheck.reason ?? 'INVALID_MESSAGE' });
        continue;
      }

      const contentSha256 = computeContentSha256(messageText);
      const quotaCheck = await checkSenderQuotasAndSpam(config.pool, {
        userId: auth.userId,
        monthlyScheduledCount: acceptedRows,
        contentSha256,
        tier,
      });
      if (!quotaCheck.allowed) {
        rejectedRows += 1;
        errors.push({ row: idx + 1, reason: quotaCheck.reason ?? 'QUOTA_EXCEEDED' });
        continue;
      }

      const recipientE164 = canonicalizeE164(recipientRaw);
      const sealed = await config.kmsEnvelope.encryptMessage(messageText);
      const waMeLink = buildWaMeLink(recipientE164, messageText);

      let recurrenceExtras: {
        recurrenceRule?: string;
        anchorDayOfMonth?: number;
        wallClockHour?: number;
        wallClockMinute?: number;
        maxOccurrences?: number;
        recurrenceUntilAt?: Date;
      } = {};
      if (repeatRule) {
        try {
          const parsedRule = parseRecurrenceRule(repeatRule);
          const anchor = extractWallClockAnchor(scheduledAt, timezone);
          recurrenceExtras = {
            recurrenceRule: parsedRule.canonical,
            anchorDayOfMonth: parsedRule.byMonthDay ?? anchor.anchorDayOfMonth,
            wallClockHour: anchor.wallClockHour,
            wallClockMinute: anchor.wallClockMinute,
            ...(parsedRule.count !== undefined ? { maxOccurrences: parsedRule.count } : {}),
            ...(parsedRule.until !== undefined ? { recurrenceUntilAt: parsedRule.until } : {}),
          };
        } catch {
          rejectedRows += 1;
          errors.push({ row: idx + 1, reason: 'INVALID_REPEAT_RULE' });
          continue;
        }
      }

      await createScheduledMessage(config.pool, {
        userId: auth.userId,
        senderPhoneHash,
        senderPhoneEncrypted: config.appDek.encryptProfileField(auth.userId),
        recipientPhoneHash: computePhoneBlindIndex(recipientE164, pepper),
        recipientPhoneEncrypted: config.appDek.encryptProfileField(recipientE164),
        recipientNameEncrypted: config.appDek.encryptProfileField(recipientName),
        messageContentEncrypted: sealed.messageContentEncrypted,
        dekEncrypted: sealed.dekEncrypted,
        kmsKeyId: sealed.kmsKeyId,
        contentSha256,
        scheduledAt,
        senderTimezone: timezone,
        autoFallback: false,
        waMeLink,
        idempotencyKey: `csv-${batch.id}-${idx + 1}`,
        ...recurrenceExtras,
      });

      acceptedRows += 1;
      if (sanitizedPreview.length < 5) {
        sanitizedPreview.push({
          recipientE164,
          recipientName,
          message: messageText,
        });
      }

      eventBus.emitUserEvent(auth.userId, {
        type: 'bulk_csv.progress',
        data: {
          batchId: batch.id,
          processed: idx + 1,
          total: dataLines.length,
          acceptedRows,
          rejectedRows,
        },
      });
    }

    const completed = await completeScheduleImportBatch(
      config.pool,
      batch.id,
      auth.userId,
      { acceptedRows, rejectedRows },
    );

    eventBus.emitUserEvent(auth.userId, {
      type: 'bulk_csv.completed',
      data: {
        batchId: batch.id,
        status: completed?.status ?? 'COMPLETED',
        acceptedRows,
        rejectedRows,
      },
    });

    return reply.status(200).send({
      batchId: batch.id,
      status: completed?.status ?? (acceptedRows === 0 && rejectedRows > 0 ? 'FAILED' : rejectedRows > 0 ? 'PARTIAL' : 'COMPLETED'),
      totalRows: dataLines.length,
      acceptedRows,
      rejectedRows,
      errors,
      sanitizedPreview,
    });
  });

  // GET /api/v1/events/stream (Authenticated SSE endpoint)
  fastify.get('/api/v1/events/stream', async (request, reply) => {
    const auth = authenticatePortalRequest(request, reply, authOptions);
    if (!auth) return;

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ userId: auth.userId })}\n\n`);

    const unsubscribe = eventBus.subscribe(auth.userId, (event) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    });

    const keepAlive = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(': keep-alive\n\n');
      }
    }, 25_000);

    request.raw.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
    });

    return reply;
  });
}
