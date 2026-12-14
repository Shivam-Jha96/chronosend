import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IChannelAdapter, IMessagingTransportAdapter } from '@chronosend/adapter-sdk';
import { AdapterRegistry } from '@chronosend/adapter-registry';
import { computeViberSignature, ViberAdapter } from '@chronosend/adapter-viber';
import { DiscordAdapter } from '@chronosend/adapter-discord';

const ROOT = process.cwd();

describe('M6 Hexagonal Transport SDK & Tier-1 Adapters (EPIC-08 / EPIC-09)', () => {
  afterEach(() => {
    AdapterRegistry.getInstance().clear();
  });

  it('exports IMessagingTransportAdapter alias compatible with IChannelAdapter', () => {
    const viber: IMessagingTransportAdapter = new ViberAdapter();
    const asCanonical: IChannelAdapter = viber;
    expect(asCanonical.channelId).toBe('viber');
    expect(typeof asCanonical.sendMessage).toBe('function');
  });

  it('registers, lists, health-checks, and clears Viber & Discord adapters via AdapterRegistry', async () => {
    const registry = AdapterRegistry.getInstance();
    registry.clear();

    const viber = new ViberAdapter();
    const discord = new DiscordAdapter();

    await viber.initialize({
      accountId: 'viber-1',
      userId: 'user-1',
      channelId: 'viber',
      accountIdentifier: 'viber-bot',
      credentials: { authToken: 'test_viber_tok' }
    });
    await discord.initialize({
      accountId: 'discord-1',
      userId: 'user-1',
      channelId: 'discord',
      accountIdentifier: 'discord-bot',
      credentials: { botToken: 'test_discord_tok' }
    });

    registry.register(viber);
    registry.register(discord);

    expect(registry.has('viber')).toBe(true);
    expect(registry.has('discord')).toBe(true);
    expect(registry.listChannelIds().sort()).toEqual(['discord', 'viber']);
    expect(registry.get('viber').displayName).toBe('Viber REST Bot API');
    expect(registry.get('discord').displayName).toBe('Discord Bot & Gateway v10');

    const health = await registry.checkAllHealth({
      viber: 'viber-1',
      discord: 'discord-1'
    });
    expect(health).toHaveLength(2);
    expect(health.every((h) => h.healthy)).toBe(true);

    expect(registry.unregister('viber')).toBe(true);
    expect(registry.has('viber')).toBe(false);
    expect(registry.listChannelIds()).toEqual(['discord']);

    await viber.shutdown('viber-1');
    await discord.shutdown('discord-1');
  });

  it('scaffolds a valid @chronosend adapter into a temp directory via create-adapter CLI', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronosend-adapter-cli-'));
    try {
      execFileSync(
        process.execPath,
        [
          path.join(ROOT, 'tools/create-adapter/index.js'),
          '--name',
          'demo-channel',
          '--display',
          'Demo Channel',
          '--target-dir',
          tmpRoot
        ],
        { stdio: 'pipe' }
      );

      const scaffoldDir = path.join(tmpRoot, 'demo-channel');
      const pkg = JSON.parse(fs.readFileSync(path.join(scaffoldDir, 'package.json'), 'utf8')) as {
        name: string;
        scripts: Record<string, string>;
        devDependencies: Record<string, string>;
      };

      expect(pkg.name).toBe('@chronosend/adapter-demo-channel');
      expect(pkg.scripts.test).toBe('vitest run');
      expect(pkg.devDependencies.typescript).toBe('^7.0.2');
      expect(fs.existsSync(path.join(scaffoldDir, 'src/demo-channel.adapter.ts'))).toBe(true);
      expect(fs.existsSync(path.join(scaffoldDir, 'src/index.ts'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces zero core-to-transport compile-time coupling', () => {
    const corePackages = [
      'packages/types/package.json',
      'packages/adapter-sdk/package.json',
      'packages/adapter-registry/package.json',
      'packages/temporal/package.json'
    ];
    for (const rel of corePackages) {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      const adapterDeps = Object.keys(allDeps).filter((d) => d.startsWith('@chronosend/adapter-'));
      // Only adapter-sdk is allowed as a core dependency of adapter-registry
      const forbidden = adapterDeps.filter((d) => d !== '@chronosend/adapter-sdk');
      expect(forbidden, `${rel} must not depend on concrete adapters`).toEqual([]);
    }
  });

  it('documents Phase-1 & Phase-2 adapters cleanly without stale whatsapp-baileys references', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'adapters/README.md'), 'utf8');
    expect(readme).not.toContain('whatsapp-baileys');
    for (const channel of ['whatsapp-cloud-api', 'viber', 'discord', 'signal', 'line', 'imessage']) {
      expect(readme).toContain(channel);
    }
  });

  it('verifies cryptographic webhooks end-to-end across Viber HMAC-SHA256 and Discord Ed25519', async () => {
    // Viber HMAC-SHA256
    const viberToken = 'test_viber_e2e_secret';
    const viber = new ViberAdapter({ authToken: viberToken });
    const viberBody = JSON.stringify({ event: 'seen', message_token: 777, user_id: '0123456789abcdef' });
    const viberSig = computeViberSignature(viberBody, viberToken);
    expect(
      (await viber.handleWebhook(JSON.parse(viberBody), { 'x-viber-content-signature': viberSig }, viberBody)).handled
    ).toBe(true);

    // Discord Ed25519
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const pubHex = spki.subarray(spki.length - 32).toString('hex');
    const discord = new DiscordAdapter({ publicKeyHex: pubHex });
    const ts = '1734160001';
    const discBody = JSON.stringify({ type: 2, data: { name: 'schedule' } });
    const discSig = crypto.sign(null, Buffer.from(ts + discBody, 'utf8'), privateKey).toString('hex');
    expect(
      (
        await discord.handleWebhook(
          JSON.parse(discBody),
          { 'x-signature-ed25519': discSig, 'x-signature-timestamp': ts },
          discBody
        )
      ).handled
    ).toBe(true);
  });
});
