#!/usr/bin/env node
/**
 * Key Management Bootstrap Utility (EPIC-13 / EP13-T1 / #35)
 *
 * Generates a fresh 256-bit APP_DEK and 64-hex PHONE_PEPPER for local dev,
 * Modal/local MockAPI KMS, or AWS KMS CMK (`alias/schedulerbot-dek`).
 *
 * Usage:
 *   npx tsx scripts/bootstrap-app-dek.ts [--mode=local|mock|aws] [--kms-key-id=alias/schedulerbot-dek] [--kms-url=http://localhost:8080] [--version=1]
 */
import crypto from 'node:crypto';
import {
  AwsKmsProvider,
  HttpMockKmsProvider,
  LocalDevKmsProvider,
  zeroizeBuffer
} from '../packages/crypto/src/index.js';

interface CliOptions {
  mode: 'local' | 'mock' | 'aws';
  kmsKeyId: string;
  kmsUrl: string;
  version: number;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    mode: 'local',
    kmsKeyId: process.env.KMS_KEY_ID ?? 'alias/schedulerbot-dek',
    kmsUrl: process.env.KMS_ENDPOINT_URL ?? process.env.MOCK_API_BASE_URL ?? 'http://localhost:8080',
    version: 1
  };

  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      const m = arg.slice('--mode='.length);
      if (m === 'local' || m === 'mock' || m === 'aws') opts.mode = m;
    } else if (arg.startsWith('--kms-key-id=')) {
      opts.kmsKeyId = arg.slice('--kms-key-id='.length);
    } else if (arg.startsWith('--kms-url=')) {
      opts.kmsUrl = arg.slice('--kms-url='.length);
    } else if (arg.startsWith('--version=')) {
      opts.version = Number(arg.slice('--version='.length)) || 1;
    }
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const phonePepper = crypto.randomBytes(32).toString('hex');

  const provider =
    opts.mode === 'aws'
      ? new AwsKmsProvider()
      : opts.mode === 'mock'
        ? new HttpMockKmsProvider({ baseUrl: opts.kmsUrl })
        : new LocalDevKmsProvider();

  const { plaintextDek, encryptedDek, kmsKeyId } = await provider.generateDataKey(opts.kmsKeyId);

  try {
    const appDekMap = JSON.stringify({
      [String(opts.version)]: plaintextDek.toString('base64')
    });

    const lines = [
      `# SchedulerBot Model C v4.4 HYBRID — Bootstrapped Key Material (mode=${opts.mode})`,
      `# Store APP_DEK_CIPHERTEXT and PHONE_PEPPER in AWS Secrets Manager / SSM Parameter Store.`,
      `KMS_KEY_ID=${kmsKeyId}`,
      `PHONE_PEPPER=${phonePepper}`,
      `APP_DEK_CIPHERTEXT=${encryptedDek.toString('base64')}`,
      ...(opts.mode !== 'aws' ? [`APP_DEK_MAP='${appDekMap}'`] : [])
    ];

    process.stdout.write(`${lines.join('\n')}\n`);
  } finally {
    zeroizeBuffer(plaintextDek);
  }
}

main().catch((err) => {
  process.stderr.write(`bootstrap-app-dek failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
