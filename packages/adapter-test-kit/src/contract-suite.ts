import { IChannelAdapter, ScheduledMessageJob } from '@chronosend/adapter-sdk';

export interface AdapterWebhookSample {
  payload: unknown;
  headers: Record<string, string | string[] | undefined>;
  rawBody?: Buffer | string;
  invalidHeaders?: Record<string, string | string[] | undefined>;
  expectHandled?: boolean;
}

export interface AdapterTestOptions {
  mockRecipient: string;
  mockAccountConfig: {
    accountId: string;
    userId: string;
    channelId: string;
    accountIdentifier: string;
    credentials: Record<string, unknown>;
  };
  webhookSample?: AdapterWebhookSample;
  skipShutdown?: boolean;
}

export async function runAdapterContractSuite(adapter: IChannelAdapter, options: AdapterTestOptions): Promise<void> {
  console.log(`[ContractSuite] Testing adapter contract: ${adapter.displayName} (${adapter.channelId})`);

  // 1. Verify channel identity
  if (!adapter.channelId || typeof adapter.channelId !== 'string') {
    throw new Error('Contract Failure: adapter.channelId must be a non-empty string');
  }

  // 2. Verify capabilities structure
  const caps = adapter.capabilities;
  if (!caps || typeof caps.supportsRichText !== 'boolean' || !Array.isArray(caps.supportsMedia)) {
    throw new Error('Contract Failure: adapter.capabilities missing standard shape');
  }

  // 3. Test initialization
  await adapter.initialize(options.mockAccountConfig);

  // 4. Test health probe
  const health = await adapter.checkHealth(options.mockAccountConfig.accountId);
  if (typeof health.healthy !== 'boolean') {
    throw new Error('Contract Failure: checkHealth must return a boolean healthy field');
  }

  // 5. Test recipient validation
  const validation = await adapter.validateRecipient(options.mockAccountConfig.accountId, options.mockRecipient);
  if (typeof validation.isValid !== 'boolean') {
    throw new Error('Contract Failure: validateRecipient must return a boolean isValid');
  }

  // 6. Test send message dispatch
  const mockJob: ScheduledMessageJob = {
    id: 'test-job-uuid-1234',
    userId: options.mockAccountConfig.userId,
    channelAccountId: options.mockAccountConfig.accountId,
    channelId: adapter.channelId,
    recipientId: options.mockRecipient,
    payload: {
      text: 'Automated contract verification test message'
    },
    scheduledFor: new Date(),
    timezone: 'UTC',
    idempotencyKey: 'idemp-test-1234',
    retryCount: 0
  };

  const receipt = await adapter.sendMessage(mockJob);
  if (!receipt || !receipt.status || receipt.channelId !== adapter.channelId) {
    throw new Error('Contract Failure: sendMessage must return a valid DeliveryReceipt matching the channelId');
  }

  // 7. Test maxPayloadLength enforcement
  if (typeof caps.maxPayloadLength === 'number' && Number.isFinite(caps.maxPayloadLength) && caps.maxPayloadLength > 0) {
    const oversizedJob: ScheduledMessageJob = {
      ...mockJob,
      id: 'test-job-oversized',
      idempotencyKey: 'idemp-test-oversized',
      payload: {
        text: 'x'.repeat(caps.maxPayloadLength + 1)
      }
    };
    let rejectedCleanly = false;
    try {
      const oversizedReceipt = await adapter.sendMessage(oversizedJob);
      rejectedCleanly = oversizedReceipt.status === 'FAILED';
    } catch {
      rejectedCleanly = true;
    }
    if (!rejectedCleanly) {
      throw new Error(
        `Contract Failure: sendMessage accepted payload exceeding maxPayloadLength (${caps.maxPayloadLength})`
      );
    }
  }

  // 8. Optional webhook signature / handling check
  if (options.webhookSample) {
    if (typeof adapter.handleWebhook !== 'function') {
      throw new Error('Contract Failure: webhookSample provided but adapter does not implement handleWebhook');
    }
    const validRes = await adapter.handleWebhook(
      options.webhookSample.payload,
      options.webhookSample.headers,
      options.webhookSample.rawBody
    );
    if (typeof validRes.handled !== 'boolean') {
      throw new Error('Contract Failure: handleWebhook must return a boolean handled field');
    }
    if (options.webhookSample.expectHandled === true && !validRes.handled) {
      throw new Error('Contract Failure: handleWebhook did not handle valid webhookSample');
    }
    if (options.webhookSample.invalidHeaders) {
      let rejectedInvalid = false;
      try {
        const invalidRes = await adapter.handleWebhook(
          options.webhookSample.payload,
          options.webhookSample.invalidHeaders,
          options.webhookSample.rawBody
        );
        rejectedInvalid = !invalidRes.handled;
      } catch {
        rejectedInvalid = true;
      }
      if (!rejectedInvalid) {
        throw new Error('Contract Failure: handleWebhook must reject invalid webhook signature headers');
      }
    }
  }

  // 9. Test graceful shutdown cleanup
  if (!options.skipShutdown) {
    await adapter.shutdown(options.mockAccountConfig.accountId);
  }

  console.log(`[ContractSuite] PASSED for ${adapter.displayName}`);
}
