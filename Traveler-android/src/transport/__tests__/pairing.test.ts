import { describe, expect, it } from 'vitest';
import {
  encodeBase64,
  generateX25519KeyPair,
  hexToBytes,
  LOW_ORDER_X25519_PUBLIC_KEY_HEXES,
} from '@/transport/crypto/noiseNk';
import {
  buildPairingUri,
  normalizeDirectBaseUrl,
  normalizeRelayEndpoint,
  parsePairingUri,
  validateHostProfileDraft,
} from '@/transport/pairing';
import { getServerIdentityKey } from '@/transport/types';

describe('配对链接 traveler://pair 解析、序列化与表单校验', () => {
  it('Direct 模式配对 URI 完整往返（含中文名称与可选 token）', () => {
    const uri = buildPairingUri(
      {
        mode: 'direct',
        name: '家用主机 (局域网)',
        directBaseUrl: 'http://192.168.1.100:8000///',
      },
      { authToken: 'tok_abc_123' },
    );

    expect(uri.startsWith('traveler://pair?')).toBe(true);
    const parsed = parsePairingUri(uri);
    expect(parsed.mode).toBe('direct');
    expect(parsed.name).toBe('家用主机 (局域网)');
    expect(parsed.directBaseUrl).toBe('http://192.168.1.100:8000');
    expect(parsed.authToken).toBe('tok_abc_123');

    // 不带 token 时不应输出 token 参数
    const uriNoToken = buildPairingUri({
      mode: 'direct',
      name: 'OfficeLAN',
      directBaseUrl: 'https://rp.example.com',
    });
    expect(uriNoToken).not.toContain('token=');
    const parsedNoToken = parsePairingUri(uriNoToken);
    expect(parsedNoToken.authToken).toBeUndefined();
    expect(parsedNoToken.directBaseUrl).toBe('https://rp.example.com');
  });

  it('Relay 模式配对 URI 完整往返（含 rsec 私有节点接入密钥与 token）', () => {
    const pair = generateX25519KeyPair();
    const pkB64 = encodeBase64(pair.publicKey);

    const uri = buildPairingUri(
      {
        mode: 'relay',
        name: '卧室台式机',
        relayEndpoint: 'wss://relay.example.com/ws/',
        relayServerId: 'srv_9d81f03a7c2b4e19a650c812',
        daemonPublicKeyB64: pkB64,
        minimumSecurity: 'protected',
      },
      {
        relayAuthSecret: 'rsec_demo_value',
        authToken: 'auth_demo_value',
      },
    );

    const parsed = parsePairingUri(uri);
    expect(parsed.mode).toBe('relay');
    expect(parsed.name).toBe('卧室台式机');
    expect(parsed.relayEndpoint).toBe('wss://relay.example.com');
    expect(parsed.relayServerId).toBe('srv_9d81f03a7c2b4e19a650c812');
    expect(parsed.daemonPublicKeyB64).toBe(pkB64);
    expect(parsed.minimumSecurity).toBe('protected');
    expect(parsed.relayAuthSecret).toBe('rsec_demo_value');
    expect(parsed.authToken).toBe('auth_demo_value');
  });

  it('拒绝各种畸形配对链接与低阶弱公钥', () => {
    expect(() => parsePairingUri('')).toThrow();
    expect(() => parsePairingUri('https://example.com?mode=direct')).toThrow();
    expect(() => parsePairingUri('traveler://pair')).toThrow();
    expect(() =>
      parsePairingUri('traveler://pair?v=2&mode=direct&url=http%3A%2F%2F127.0.0.1%3A8000'),
    ).toThrow(/版本/);
    expect(() =>
      parsePairingUri('traveler://pair?v=1&mode=ftp&url=http%3A%2F%2F127.0.0.1%3A8000'),
    ).toThrow(/mode/);
    expect(() =>
      parsePairingUri('traveler://pair?v=1&mode=direct&url=ftp%3A%2F%2F127.0.0.1'),
    ).toThrow(/http/);

    // Relay 缺失 sid 或使用低阶弱公钥
    const weakPk = encodeBase64(hexToBytes(LOW_ORDER_X25519_PUBLIC_KEY_HEXES[0]));
    expect(() =>
      parsePairingUri(
        `traveler://pair?v=1&mode=relay&relay=${encodeURIComponent('ws://127.0.0.1:4000')}&pk=${encodeURIComponent(weakPk)}`,
      ),
    ).toThrow(/sid/);
    expect(() =>
      parsePairingUri(
        `traveler://pair?v=1&mode=relay&relay=${encodeURIComponent('ws://127.0.0.1:4000')}&sid=srv_test&pk=${encodeURIComponent(weakPk)}`,
      ),
    ).toThrow(/公钥/);
  });

  it('地址规范化、表单校验与 server_identity_key 隔离键', () => {
    expect(normalizeDirectBaseUrl(' HTTP://192.168.1.2:8000/ ')).toBe(
      'http://192.168.1.2:8000',
    );
    expect(normalizeRelayEndpoint('https://relay.example.com/ws/')).toBe(
      'wss://relay.example.com',
    );
    expect(normalizeRelayEndpoint('http://192.0.2.10:4000')).toBe(
      'ws://192.0.2.10:4000',
    );

    const invalidRelay = validateHostProfileDraft({
      mode: 'relay',
      relayEndpoint: 'invalid-url',
      relayServerId: '',
      daemonPublicKeyB64: 'bad-key',
    });
    expect(invalidRelay.valid).toBe(false);
    expect(invalidRelay.errors.relayEndpoint).toBeTruthy();
    expect(invalidRelay.errors.relayServerId).toBeTruthy();
    expect(invalidRelay.errors.daemonPublicKeyB64).toBeTruthy();

    expect(
      getServerIdentityKey({
        mode: 'direct',
        directBaseUrl: 'HTTP://127.0.0.1:8000/',
      }),
    ).toBe('direct:http://127.0.0.1:8000');

    expect(
      getServerIdentityKey({
        mode: 'relay',
        relayServerId: 'srv_demo_01',
      }),
    ).toBe('relay:srv_demo_01');
  });
});
