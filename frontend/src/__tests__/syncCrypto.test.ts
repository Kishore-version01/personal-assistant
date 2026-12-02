jest.mock('expo-device', () => ({
  modelName: 'Test Device',
  deviceName: 'Test Device',
  isDevice: true,
}));
jest.mock('expo-secure-store', () => ({}));
jest.mock('@react-native-async-storage/async-storage', () => ({}));

import nacl from 'tweetnacl';
import {
  deriveX25519KeyPairFromEd25519,
  encryptSyncEnvelope,
  decryptSyncEnvelope,
  type SyncMutationPayload,
} from '../services/syncCryptoService';
import { encodeBase64, decodeBase64 } from '../services/identityService';

function makeEd25519Device() {
  const kp = nacl.sign.keyPair();
  return {
    publicKey: encodeBase64(kp.publicKey),
    secretKey: encodeBase64(kp.secretKey),
    x25519: deriveX25519KeyPairFromEd25519(encodeBase64(kp.secretKey)),
  };
}

describe('syncCryptoService', () => {
  test('derives deterministic 32-byte X25519 keypairs from Ed25519 secret key', () => {
    const kp = nacl.sign.keyPair();
    const secretB64 = encodeBase64(kp.secretKey);

    const first = deriveX25519KeyPairFromEd25519(secretB64);
    const second = deriveX25519KeyPairFromEd25519(secretB64);

    expect(first).toEqual(second);
    expect(decodeBase64(first.publicKey).length).toBe(32);
    expect(decodeBase64(first.secretKey).length).toBe(32);
  });

  test('round-trips encrypt and decrypt between two devices', () => {
    const alice = makeEd25519Device();
    const bob = makeEd25519Device();

    const payload: SyncMutationPayload<{ title: string }> = {
      entityType: 'reminder',
      entityId: 'rem-123',
      operation: 'upsert',
      record: { title: 'Pay rent' },
      updatedAt: '2026-12-02T10:00:00.000Z',
      senderDeviceId: 'device-alice',
    };

    const envelope = encryptSyncEnvelope({
      payload,
      senderDeviceId: 'device-alice',
      senderEd25519SecretKey: alice.secretKey,
      recipientDeviceId: 'device-bob',
      recipientX25519PublicKey: bob.x25519.publicKey,
      envelopeId: 'env-roundtrip-1',
    });

    expect(envelope.envelope_id).toBe('env-roundtrip-1');
    expect(decodeBase64(envelope.nonce).length).toBe(24);

    const decrypted = decryptSyncEnvelope({
      envelope: { ...envelope, sender_device_id: 'device-alice' },
      recipientDeviceId: 'device-bob',
      recipientEd25519SecretKey: bob.secretKey,
      senderEd25519PublicKey: alice.publicKey,
      senderX25519PublicKey: alice.x25519.publicKey,
    });

    expect(decrypted).toEqual(payload);
  });

  test('rejects tampered ciphertext without leaking key material', () => {
    const alice = makeEd25519Device();
    const bob = makeEd25519Device();

    const payload: SyncMutationPayload = {
      entityType: 'memory',
      entityId: 'mem-1',
      operation: 'upsert',
      record: { content: 'secret note' },
      updatedAt: '2026-12-02T10:00:00.000Z',
      senderDeviceId: 'device-alice',
    };

    const envelope = encryptSyncEnvelope({
      payload,
      senderDeviceId: 'device-alice',
      senderEd25519SecretKey: alice.secretKey,
      recipientDeviceId: 'device-bob',
      recipientX25519PublicKey: bob.x25519.publicKey,
    });

    const ctBytes = decodeBase64(envelope.ciphertext);
    ctBytes[0] ^= 0xff;
    const tampered = { ...envelope, ciphertext: encodeBase64(ctBytes), sender_device_id: 'device-alice' };

    let caughtError: Error | null = null;
    try {
      decryptSyncEnvelope({
        envelope: tampered,
        recipientDeviceId: 'device-bob',
        recipientEd25519SecretKey: bob.secretKey,
        senderEd25519PublicKey: alice.publicKey,
        senderX25519PublicKey: alice.x25519.publicKey,
      });
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).not.toBeNull();
    expect(caughtError!.message).not.toContain(alice.secretKey);
    expect(caughtError!.message).not.toContain(bob.secretKey);
  });

  test('rejects tampered nonce', () => {
    const alice = makeEd25519Device();
    const bob = makeEd25519Device();

    const envelope = encryptSyncEnvelope({
      payload: {
        entityType: 'conversation',
        entityId: 'conv-1',
        operation: 'delete',
        record: null,
        updatedAt: '2026-12-02T10:00:00.000Z',
        senderDeviceId: 'device-alice',
      },
      senderDeviceId: 'device-alice',
      senderEd25519SecretKey: alice.secretKey,
      recipientDeviceId: 'device-bob',
      recipientX25519PublicKey: bob.x25519.publicKey,
    });

    const nonceBytes = decodeBase64(envelope.nonce);
    nonceBytes[0] ^= 0x01;
    const tampered = { ...envelope, nonce: encodeBase64(nonceBytes), sender_device_id: 'device-alice' };

    expect(() =>
      decryptSyncEnvelope({
        envelope: tampered,
        recipientDeviceId: 'device-bob',
        recipientEd25519SecretKey: bob.secretKey,
        senderEd25519PublicKey: alice.publicKey,
        senderX25519PublicKey: alice.x25519.publicKey,
      })
    ).toThrow();
  });

  test('rejects invalid Ed25519 signature', () => {
    const alice = makeEd25519Device();
    const bob = makeEd25519Device();
    const mallory = makeEd25519Device();

    const envelope = encryptSyncEnvelope({
      payload: {
        entityType: 'proposal',
        entityId: 'prop-1',
        operation: 'upsert',
        record: { status: 'pending' },
        updatedAt: '2026-12-02T10:00:00.000Z',
        senderDeviceId: 'device-alice',
      },
      senderDeviceId: 'device-alice',
      senderEd25519SecretKey: alice.secretKey,
      recipientDeviceId: 'device-bob',
      recipientX25519PublicKey: bob.x25519.publicKey,
    });

    expect(() =>
      decryptSyncEnvelope({
        envelope: { ...envelope, sender_device_id: 'device-alice' },
        recipientDeviceId: 'device-bob',
        recipientEd25519SecretKey: bob.secretKey,
        senderEd25519PublicKey: mallory.publicKey,
        senderX25519PublicKey: alice.x25519.publicKey,
      })
    ).toThrow(/signature/i);
  });

  test('rejects decryption when wrong recipient key is used', () => {
    const alice = makeEd25519Device();
    const bob = makeEd25519Device();
    const charlie = makeEd25519Device();

    const envelope = encryptSyncEnvelope({
      payload: {
        entityType: 'message',
        entityId: 'msg-1',
        operation: 'upsert',
        record: { content: 'hello' },
        updatedAt: '2026-12-02T10:00:00.000Z',
        senderDeviceId: 'device-alice',
      },
      senderDeviceId: 'device-alice',
      senderEd25519SecretKey: alice.secretKey,
      recipientDeviceId: 'device-bob',
      recipientX25519PublicKey: bob.x25519.publicKey,
    });

    expect(() =>
      decryptSyncEnvelope({
        envelope: { ...envelope, sender_device_id: 'device-alice' },
        recipientDeviceId: 'device-bob',
        recipientEd25519SecretKey: charlie.secretKey,
        senderEd25519PublicKey: alice.publicKey,
        senderX25519PublicKey: alice.x25519.publicKey,
      })
    ).toThrow();
  });
});
