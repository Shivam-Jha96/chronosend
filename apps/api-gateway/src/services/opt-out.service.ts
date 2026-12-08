import {
  computePhoneBlindIndex,
  type AppDekKeyRing,
} from '@chronosend/crypto';
import {
  clearConversationState,
  executeTier1PerSenderOptOutTx,
  executeTier2GlobalOptOutTx,
  listActiveSendersForRecipient,
  upsertConversationState,
  type ConversationStateRow,
} from '@chronosend/database';
import {
  buildScheduledCancelledTemplate,
  buildTier1UnsubscribeListSections,
  formatMaskedPhone,
  type WhatsAppCloudApiAdapter,
} from '@chronosend/adapter-whatsapp-cloud-api';

export type DbPool = Parameters<typeof executeTier1PerSenderOptOutTx>[0];

export interface OptOutDeps {
  pool: DbPool;
  adapter: WhatsAppCloudApiAdapter;
  appDek: AppDekKeyRing;
  blindIndexPepper?: string;
  onOptOutMetric?: (tier: 'GLOBAL' | 'PER_SENDER') => void;
  onCascadeCancelled?: (tier: 'GLOBAL' | 'PER_SENDER', count: number) => void;
  onOptOutDuration?: (tier: 'GLOBAL' | 'PER_SENDER', durationSeconds: number) => void;
}

export interface DisambiguationCandidate {
  senderPhoneHash: string;
  senderE164: string;
  senderName: string;
  maskedPhone: string;
}

const EXCLUDED_WORDS = new Set(['cancel', 'end', 'quit']);

/**
 * Returns true for conversational words (`Cancel`, `End`, `Quit`, case-insensitive)
 * so they NEVER trigger Tier 1 or Tier 2 opt-out.
 */
export function isExcludedConversationalWord(text: string): boolean {
  return EXCLUDED_WORDS.has(text.trim().toLowerCase());
}

function decryptProfile(
  appDek: AppDekKeyRing,
  encrypted: Buffer | string | null | undefined,
): string | null {
  if (!encrypted) return null;
  const buf = Buffer.isBuffer(encrypted)
    ? encrypted
    : Buffer.from(encrypted, 'base64');
  return appDek.decryptProfileField(buf).plaintext;
}

async function cancelSingleSender(
  deps: OptOutDeps,
  recipientE164: string,
  recipientBlindIdx: string,
  candidate: DisambiguationCandidate,
  metaMessageId?: string,
  startNs?: bigint,
): Promise<void> {
  const opStartNs = startNs ?? process.hrtime.bigint();
  const cancelled = await executeTier1PerSenderOptOutTx(deps.pool, {
    recipientPhoneHash: recipientBlindIdx,
    senderPhoneHash: candidate.senderPhoneHash,
    metaMessageId,
  });

  deps.onOptOutMetric?.('PER_SENDER');
  if (cancelled.length > 0) {
    deps.onCascadeCancelled?.('PER_SENDER', cancelled.length);
  }
  deps.onOptOutDuration?.(
    'PER_SENDER',
    Number(process.hrtime.bigint() - opStartNs) / 1e9,
  );

  const tpl = buildScheduledCancelledTemplate({
    recipient: formatMaskedPhone(recipientE164),
    scheduledTime:
      cancelled[0]?.scheduled_at?.toISOString() ?? new Date().toISOString(),
  });
  await deps.adapter.sendTemplate(
    candidate.senderE164,
    tpl,
    `cancel-${candidate.senderPhoneHash}-${Date.now()}`,
  );

  await deps.adapter.sendText(
    recipientE164,
    `You have opted out of scheduled messages from ${candidate.senderName} (${candidate.maskedPhone}).`,
  );
}

export async function handleTier1PerSenderOptOut(
  deps: OptOutDeps,
  input: {
    recipientE164: string;
    targetSenderName: string;
    metaMessageId?: string;
  },
): Promise<{ status: 'CANCELLED' | 'DISAMBIGUATION_REQUIRED' | 'NOT_FOUND' }> {
  const pepper = deps.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';
  const blindIdx = computePhoneBlindIndex(input.recipientE164, pepper);
  const activeSenders = await listActiveSendersForRecipient(deps.pool, blindIdx);

  const targetLower = input.targetSenderName.trim().toLowerCase();
  const matches: DisambiguationCandidate[] = [];

  for (const row of activeSenders) {
    const senderE164 =
      decryptProfile(deps.appDek, row.sender_phone_encrypted) ?? '';
    const senderName =
      decryptProfile(deps.appDek, row.sender_name_encrypted) ?? '';

    if (senderName.trim().toLowerCase() === targetLower) {
      matches.push({
        senderPhoneHash: row.sender_phone_hash,
        senderE164,
        senderName,
        maskedPhone: formatMaskedPhone(senderE164 || '+10000000000'),
      });
    }
  }

  if (matches.length === 0) {
    await deps.adapter.sendText(
      input.recipientE164,
      `No active scheduled messages found from "${input.targetSenderName}".`,
    );
    return { status: 'NOT_FOUND' };
  }

  if (matches.length === 1) {
    await cancelSingleSender(
      deps,
      input.recipientE164,
      blindIdx,
      matches[0]!,
      input.metaMessageId,
    );
    return { status: 'CANCELLED' };
  }

  const statePayload = JSON.stringify({ candidates: matches });
  const encryptedState = deps.appDek.encryptProfileField(statePayload);
  await upsertConversationState(deps.pool, {
    senderPhoneHash: blindIdx,
    stateStep: 'TIER1_OPT_OUT_DISAMBIGUATION',
    draftPayloadEncrypted: encryptedState,
    ttlMinutes: 15,
  });

  if (typeof deps.adapter.sendInteractiveList === 'function') {
    const sections = buildTier1UnsubscribeListSections(matches);
    await deps.adapter.sendInteractiveList(
      input.recipientE164,
      `Multiple senders match "${input.targetSenderName}". Choose which sender to unsubscribe from:`,
      'Select Sender',
      sections,
      `tier1-list-${blindIdx.slice(0, 12)}-${Date.now()}`,
    );
  } else {
    const lines = matches.map(
      (c, idx) => `${idx + 1}️⃣ ${c.senderName} (${c.maskedPhone})`,
    );
    lines.push(`${matches.length + 1}️⃣ Both`);

    await deps.adapter.sendText(
      input.recipientE164,
      `Multiple senders match "${input.targetSenderName}". Reply with a number:\n${lines.join('\n')}`,
    );
  }

  return { status: 'DISAMBIGUATION_REQUIRED' };
}

export async function handleTier1StatelessListReply(
  deps: OptOutDeps,
  input: {
    recipientE164: string;
    listReplyId: string;
    metaMessageId?: string;
  },
): Promise<{ handled: boolean; tier?: 'GLOBAL' | 'PER_SENDER' }> {
  const pepper = deps.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';
  const blindIdx = computePhoneBlindIndex(input.recipientE164, pepper);

  if (input.listReplyId === 'UNSUB_ALL') {
    await clearConversationState(deps.pool, blindIdx);
    await handleTier2GlobalOptOut(deps, {
      recipientE164: input.recipientE164,
      source: 'INTERACTIVE_LIST_UNSUB_ALL',
      metaMessageId: input.metaMessageId,
    });
    return { handled: true, tier: 'GLOBAL' };
  }

  if (input.listReplyId.startsWith('UNSUB_PAIR:')) {
    const startNs = process.hrtime.bigint();
    const senderPhoneHash = input.listReplyId.slice('UNSUB_PAIR:'.length).trim();
    if (!senderPhoneHash) {
      return { handled: false };
    }

    const cancelled = await executeTier1PerSenderOptOutTx(deps.pool, {
      recipientPhoneHash: blindIdx,
      senderPhoneHash,
      metaMessageId: input.metaMessageId,
    });

    await clearConversationState(deps.pool, blindIdx);
    deps.onOptOutMetric?.('PER_SENDER');
    if (cancelled.length > 0) {
      deps.onCascadeCancelled?.('PER_SENDER', cancelled.length);
    }
    deps.onOptOutDuration?.(
      'PER_SENDER',
      Number(process.hrtime.bigint() - startNs) / 1e9,
    );

    const firstCancelled = cancelled[0];
    if (firstCancelled) {
      const senderE164 = decryptProfile(deps.appDek, firstCancelled.sender_phone_encrypted);
      if (senderE164) {
        const tpl = buildScheduledCancelledTemplate({
          recipient: formatMaskedPhone(input.recipientE164),
          scheduledTime: firstCancelled.scheduled_at.toISOString(),
        });
        await deps.adapter.sendTemplate(
          senderE164,
          tpl,
          `cancel-pair-${senderPhoneHash.slice(0, 12)}-${Date.now()}`,
        );
      }
    }

    await deps.adapter.sendText(
      input.recipientE164,
      'You have opted out of scheduled messages from the selected sender.',
    );
    return { handled: true, tier: 'PER_SENDER' };
  }

  return { handled: false };
}

export async function handleTier1DisambiguationReply(
  deps: OptOutDeps,
  input: {
    recipientE164: string;
    selectionText: string;
    state: ConversationStateRow;
    metaMessageId?: string;
  },
): Promise<{ resolved: boolean }> {
  const pepper = deps.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';
  const blindIdx = computePhoneBlindIndex(input.recipientE164, pepper);
  const rawJson = decryptProfile(deps.appDek, input.state.draft_payload_encrypted);
  if (!rawJson) {
    await clearConversationState(deps.pool, blindIdx);
    return { resolved: false };
  }

  const { candidates } = JSON.parse(rawJson) as {
    candidates: DisambiguationCandidate[];
  };

  const trimmed = input.selectionText.trim().toLowerCase();
  const bothIndex = String(candidates.length + 1);

  if (trimmed === 'both' || trimmed === bothIndex) {
    for (const c of candidates) {
      await cancelSingleSender(
        deps,
        input.recipientE164,
        blindIdx,
        c,
        input.metaMessageId,
      );
    }
    await clearConversationState(deps.pool, blindIdx);
    return { resolved: true };
  }

  const idx = Number.parseInt(trimmed, 10) - 1;
  if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) {
    await cancelSingleSender(
      deps,
      input.recipientE164,
      blindIdx,
      candidates[idx]!,
      input.metaMessageId,
    );
    await clearConversationState(deps.pool, blindIdx);
    return { resolved: true };
  }

  await deps.adapter.sendText(
    input.recipientE164,
    `Please reply with 1-${candidates.length + 1} or "Both".`,
  );
  return { resolved: false };
}

export async function handleTier2GlobalOptOut(
  deps: OptOutDeps,
  input: {
    recipientE164: string;
    source: string;
    metaMessageId?: string;
  },
): Promise<void> {
  const startNs = process.hrtime.bigint();
  const pepper = deps.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';
  const blindIdx = computePhoneBlindIndex(input.recipientE164, pepper);
  const cancelled = await executeTier2GlobalOptOutTx(deps.pool, {
    recipientPhoneHash: blindIdx,
    metaMessageId: input.metaMessageId,
    source: input.source,
  });

  deps.onOptOutMetric?.('GLOBAL');
  if (cancelled.length > 0) {
    deps.onCascadeCancelled?.('GLOBAL', cancelled.length);
  }
  deps.onOptOutDuration?.(
    'GLOBAL',
    Number(process.hrtime.bigint() - startNs) / 1e9,
  );

  await deps.adapter.sendText(
    input.recipientE164,
    'You have been globally opted out of all future scheduled messages.',
  );

  for (const item of cancelled) {
    const senderE164 = decryptProfile(deps.appDek, item.sender_phone_encrypted);
    if (senderE164) {
      const tpl = buildScheduledCancelledTemplate({
        recipient: formatMaskedPhone(input.recipientE164),
        scheduledTime: item.scheduled_at.toISOString(),
      });
      await deps.adapter.sendTemplate(
        senderE164,
        tpl,
        `cancel-global-${item.id}-${Date.now()}`,
      );
    }
  }
}
