import nacl from 'tweetnacl';
import naclUtil from 'tweetnacl-util';
import { decodeBase64, encodeBase64, generateUUID } from './identityService';

export type SyncEntityType =
  | 'conversation'
  | 'message'
  | 'memory'
  | 'reminder'
  | 'proposal';

export type SyncOperation = 'upsert' | 'delete';

export interface SyncMutationPayload<T = unknown> {
  entityType: SyncEntityType;
  entityId: string;
  operation: SyncOperation;
  record: T | null;
  updatedAt: string; // ISO-8601 UTC
  senderDeviceId: string;
}

export interface EncryptedSyncEnvelope {
  envelope_id: string;
  recipient_device_id: string;
  nonce: string; // base64 (24 bytes)
  ciphertext: string; // base64
  signature: string; // base64 Ed25519 detached signature
  sender_created_at: string;
}

function utf8Encode(text: string): Uint8Array {
  if (naclUtil && typeof naclUtil.decodeUTF8 === 'function') {
    return naclUtil.decodeUTF8(text);
  }
  return new TextEncoder().encode(text);
}

function utf8Decode(bytes: Uint8Array): string {
  if (naclUtil && typeof naclUtil.encodeUTF8 === 'function') {
    return naclUtil.encodeUTF8(bytes);
  }
  return new TextDecoder().decode(bytes);
}

function buildSignatureTranscript(params: {
  envelope_id: string;
  sender_device_id: string;
  recipient_device_id: string;
  nonce: string;
  ciphertext: string;
}): Uint8Array {
  const transcript = `sync:${params.envelope_id}:${params.sender_device_id}:${params.recipient_device_id}:${params.nonce}:${params.ciphertext}`;
  return utf8Encode(transcript);
}

/**
 * Deterministically derives an X25519 (Curve25519) encryption keypair from
 * the device's Ed25519 signing secret key seed:
 *   SHA-512(ed25519SecretKey[0..32])[0..32] -> nacl.box.keyPair.fromSecretKey
 */
export function deriveX25519KeyPairFromEd25519(ed25519SecretKeyBase64: string): {
  publicKey: string;
  secretKey: string;
} {
  const edSecretBytes = decodeBase64(ed25519SecretKeyBase64);
  if (edSecretBytes.length < 32) {
    throw new Error('Invalid Ed25519 secret key length.');
  }
  const seed = edSecretBytes.slice(0, 32);
  const hashed = nacl.hash(seed);
  const x25519Secret = hashed.slice(0, 32);
  const x25519Pair = nacl.box.keyPair.fromSecretKey(x25519Secret);
  return {
    publicKey: encodeBase64(x25519Pair.publicKey),
    secretKey: encodeBase64(x25519Pair.secretKey),
  };
}

/**
 * Encrypts a sync mutation payload with XSalsa20-Poly1305 (nacl.box) and
 * signs the envelope metadata + ciphertext with a detached Ed25519 signature.
 */
export function encryptSyncEnvelope(params: {
  payload: SyncMutationPayload;
  senderDeviceId: string;
  senderEd25519SecretKey: string;
  recipientDeviceId: string;
  recipientX25519PublicKey: string;
  envelopeId?: string;
}): EncryptedSyncEnvelope {
  const envelopeId = params.envelopeId ?? generateUUID();
  const senderCreatedAt = new Date().toISOString();

  const senderX25519 = deriveX25519KeyPairFromEd25519(params.senderEd25519SecretKey);
  const senderX25519SecretBytes = decodeBase64(senderX25519.secretKey);
  const recipientX25519PublicBytes = decodeBase64(params.recipientX25519PublicKey);
  const senderEd25519SecretBytes = decodeBase64(params.senderEd25519SecretKey);

  const nonceBytes = nacl.randomBytes(nacl.box.nonceLength);
  const messageBytes = utf8Encode(JSON.stringify(params.payload));
  const ciphertextBytes = nacl.box(
    messageBytes,
    nonceBytes,
    recipientX25519PublicBytes,
    senderX25519SecretBytes
  );

  const nonce = encodeBase64(nonceBytes);
  const ciphertext = encodeBase64(ciphertextBytes);

  const transcriptBytes = buildSignatureTranscript({
    envelope_id: envelopeId,
    sender_device_id: params.senderDeviceId,
    recipient_device_id: params.recipientDeviceId,
    nonce,
    ciphertext,
  });
  const signatureBytes = nacl.sign.detached(transcriptBytes, senderEd25519SecretBytes);

  return {
    envelope_id: envelopeId,
    recipient_device_id: params.recipientDeviceId,
    nonce,
    ciphertext,
    signature: encodeBase64(signatureBytes),
    sender_created_at: senderCreatedAt,
  };
}

/**
 * Verifies the Ed25519 detached signature and decrypts an incoming sync envelope.
 * Throws a sanitized error without leaking key bytes if verification or decryption fails.
 */
export function decryptSyncEnvelope(params: {
  envelope: EncryptedSyncEnvelope & { sender_device_id: string };
  recipientDeviceId: string;
  recipientEd25519SecretKey: string;
  senderEd25519PublicKey: string;
  senderX25519PublicKey: string;
}): SyncMutationPayload {
  const { envelope } = params;

  if (envelope.recipient_device_id !== params.recipientDeviceId) {
    throw new Error('Sync envelope recipient mismatch.');
  }

  const transcriptBytes = buildSignatureTranscript({
    envelope_id: envelope.envelope_id,
    sender_device_id: envelope.sender_device_id,
    recipient_device_id: envelope.recipient_device_id,
    nonce: envelope.nonce,
    ciphertext: envelope.ciphertext,
  });

  const signatureBytes = decodeBase64(envelope.signature);
  const senderEd25519PublicBytes = decodeBase64(params.senderEd25519PublicKey);
  const signatureValid = nacl.sign.detached.verify(
    transcriptBytes,
    signatureBytes,
    senderEd25519PublicBytes
  );
  if (!signatureValid) {
    throw new Error('Sync envelope signature verification failed.');
  }

  const recipientX25519 = deriveX25519KeyPairFromEd25519(params.recipientEd25519SecretKey);
  const recipientX25519SecretBytes = decodeBase64(recipientX25519.secretKey);
  const senderX25519PublicBytes = decodeBase64(params.senderX25519PublicKey);
  const nonceBytes = decodeBase64(envelope.nonce);
  const ciphertextBytes = decodeBase64(envelope.ciphertext);

  if (nonceBytes.length !== nacl.box.nonceLength) {
    throw new Error('Sync envelope has invalid nonce length.');
  }

  const plaintextBytes = nacl.box.open(
    ciphertextBytes,
    nonceBytes,
    senderX25519PublicBytes,
    recipientX25519SecretBytes
  );
  if (!plaintextBytes) {
    throw new Error('Sync envelope decryption failed.');
  }

  try {
    return JSON.parse(utf8Decode(plaintextBytes)) as SyncMutationPayload;
  } catch {
    throw new Error('Sync envelope payload is not valid JSON.');
  }
}
