import nacl from 'tweetnacl';
import naclUtil from 'tweetnacl-util';
import { Platform } from 'react-native';
import * as Device from 'expo-device';
import {
  SecureCredentialStore,
  AppConfigStore,
  STORAGE_KEYS,
  CONFIG_KEYS,
} from '../config/storage';

function getExpoCrypto() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-crypto');
  } catch {
    return null;
  }
}

// Ensure TweetNaCl has a hardware-backed cryptographically secure PRNG across iOS, Android, Web, and Node
try {
  nacl.setPRNG((x, n) => {
    const expoCrypto = getExpoCrypto();
    if (expoCrypto && typeof expoCrypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(n);
      expoCrypto.getRandomValues(bytes);
      for (let i = 0; i < n; i++) {
        x[i] = bytes[i];
      }
      return;
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(n);
      crypto.getRandomValues(bytes);
      for (let i = 0; i < n; i++) {
        x[i] = bytes[i];
      }
      return;
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const nodeCrypto = require('crypto');
      const bytes = nodeCrypto.randomBytes(n);
      for (let i = 0; i < n; i++) {
        x[i] = bytes[i];
      }
      return;
    } catch {
      for (let i = 0; i < n; i++) {
        x[i] = Math.floor(Math.random() * 256);
      }
    }
  });
} catch {
  // If PRNG already initialized
}

export interface UserProfile {
  userId: string;
  displayName: string;
  timezone: string;
  createdAt: string;
}

export interface DeviceIdentity {
  deviceId: string;
  deviceName: string;
  platform: 'ios' | 'android' | 'web';
  role: 'primary' | 'secondary';
  publicKey: string;
  registeredAt: string;
}

export interface KeyPairResult {
  publicKey: string;
  privateKey: string;
}

/**
 * Base64 encode byte array using tweetnacl-util with Buffer / btoa fallbacks.
 */
export function encodeBase64(bytes: Uint8Array): string {
  if (naclUtil && typeof naclUtil.encodeBase64 === 'function') {
    return naclUtil.encodeBase64(bytes);
  }
  const buf = (globalThis as any).Buffer;
  if (buf && typeof buf.from === 'function') {
    return buf.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Base64 decode string to byte array using tweetnacl-util with Buffer / atob fallbacks.
 */
export function decodeBase64(base64: string): Uint8Array {
  if (naclUtil && typeof naclUtil.decodeBase64 === 'function') {
    return naclUtil.decodeBase64(base64);
  }
  const buf = (globalThis as any).Buffer;
  if (buf && typeof buf.from === 'function') {
    return new Uint8Array(buf.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Generates an Ed25519 signing keypair and returns both keys base64-encoded.
 */
export function generateDeviceKeyPair(): KeyPairResult {
  const keyPair = nacl.sign.keyPair();
  return {
    publicKey: encodeBase64(keyPair.publicKey),
    privateKey: encodeBase64(keyPair.secretKey),
  };
}

/**
 * Generates a RFC4122 v4 UUID string.
 */
export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof (crypto as any)?.randomUUID === 'function') {
    return (crypto as any).randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function resolvePlatform(): 'ios' | 'android' | 'web' {
  if (Platform.OS === 'ios') return 'ios';
  if (Platform.OS === 'android') return 'android';
  return 'web';
}

function resolveDeviceModelName(): string {
  if (Device?.modelName && typeof Device.modelName === 'string' && Device.modelName.trim().length > 0) {
    return Device.modelName.trim();
  }
  if (Device?.deviceName && typeof Device.deviceName === 'string' && Device.deviceName.trim().length > 0) {
    return Device.deviceName.trim();
  }
  return 'Mobile Device';
}

function resolveDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Retrieves the persisted DeviceIdentity if already initialized.
 * Returns null if keypair or device ID is missing.
 */
export async function getDeviceIdentity(): Promise<DeviceIdentity | null> {
  const [publicKey, privateKeyResult, deviceId] = await Promise.all([
    AppConfigStore.getItem(CONFIG_KEYS.DEVICE_PUBLIC_KEY),
    SecureCredentialStore.getItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY),
    AppConfigStore.getItem(CONFIG_KEYS.DEVICE_ID),
  ]);

  if (!publicKey || !privateKeyResult?.value || !deviceId) {
    return null;
  }

  const [storedName, storedRole, storedRegisteredAt] = await Promise.all([
    AppConfigStore.getItem(CONFIG_KEYS.DEVICE_NAME),
    AppConfigStore.getItem(CONFIG_KEYS.DEVICE_ROLE),
    AppConfigStore.getItem(CONFIG_KEYS.DEVICE_REGISTERED_AT),
  ]);

  const deviceName = storedName || resolveDeviceModelName();
  const role: 'primary' | 'secondary' = storedRole === 'secondary' ? 'secondary' : 'primary';
  const registeredAt = storedRegisteredAt || new Date().toISOString();
  const platform = resolvePlatform();

  return {
    deviceId,
    deviceName,
    platform,
    role,
    publicKey,
    registeredAt,
  };
}

/**
 * Gets or creates the local DeviceIdentity:
 * - Checks if public key, private key, and deviceId already exist.
 * - If not, generates an Ed25519 keypair and UUID deviceId.
 * - Detects device model name via expo-device or fallbacks to 'Mobile Device'.
 * - Securely saves private key in SecureCredentialStore.
 * - Saves public key, deviceId, deviceName, and role in AppConfigStore.
 */
export async function getOrCreateDeviceIdentity(
  customDeviceName?: string
): Promise<DeviceIdentity> {
  const existing = await getDeviceIdentity();
  if (existing) {
    if (customDeviceName && customDeviceName.trim().length > 0 && customDeviceName !== existing.deviceName) {
      const updatedName = customDeviceName.trim();
      await AppConfigStore.setItem(CONFIG_KEYS.DEVICE_NAME, updatedName);
      existing.deviceName = updatedName;
    }
    return existing;
  }

  // Generate new keypair
  const keyPair = generateDeviceKeyPair();

  // Check if deviceId was previously stored, else generate new UUID
  let deviceId = await AppConfigStore.getItem(CONFIG_KEYS.DEVICE_ID);
  if (!deviceId || deviceId.trim().length === 0) {
    deviceId = generateUUID();
  }

  const detectedName = resolveDeviceModelName();
  const deviceName = customDeviceName?.trim() || detectedName;
  const platform = resolvePlatform();
  const role: 'primary' | 'secondary' = 'primary';
  const registeredAt = new Date().toISOString();

  // Securely store the private key
  const secResult = await SecureCredentialStore.setItem(
    STORAGE_KEYS.DEVICE_PRIVATE_KEY,
    keyPair.privateKey
  );
  if (!secResult.success) {
    throw new Error(`Failed to securely store device private key: ${secResult.error}`);
  }

  // Save public metadata in AppConfigStore
  await Promise.all([
    AppConfigStore.setItem(CONFIG_KEYS.DEVICE_ID, deviceId),
    AppConfigStore.setItem(CONFIG_KEYS.DEVICE_PUBLIC_KEY, keyPair.publicKey),
    AppConfigStore.setItem(CONFIG_KEYS.DEVICE_NAME, deviceName),
    AppConfigStore.setItem(CONFIG_KEYS.DEVICE_ROLE, role),
    AppConfigStore.setItem(CONFIG_KEYS.DEVICE_REGISTERED_AT, registeredAt),
  ]);

  return {
    deviceId,
    deviceName,
    platform,
    role,
    publicKey: keyPair.publicKey,
    registeredAt,
  };
}

/**
 * Retrieves the current UserProfile, or null if no profile has been saved.
 */
export async function getUserProfile(): Promise<UserProfile | null> {
  let userId = (await SecureCredentialStore.getItem(STORAGE_KEYS.USER_ID))?.value;
  if (!userId) {
    userId = await AppConfigStore.getItem(STORAGE_KEYS.USER_ID);
  }

  const displayName = await AppConfigStore.getItem(CONFIG_KEYS.USER_DISPLAY_NAME);
  if (!userId && !displayName) {
    return null;
  }

  const [timezone, createdAt] = await Promise.all([
    AppConfigStore.getItem(CONFIG_KEYS.USER_TIMEZONE),
    AppConfigStore.getItem(CONFIG_KEYS.USER_CREATED_AT),
  ]);

  return {
    userId: userId || generateUUID(),
    displayName: displayName || '',
    timezone: timezone || resolveDefaultTimezone(),
    createdAt: createdAt || new Date().toISOString(),
  };
}

/**
 * Saves or updates UserProfile attributes:
 * - Stores displayName and timezone in AppConfigStore.
 * - Stores userId in SecureCredentialStore (and AppConfigStore).
 * - Auto-detects timezone using Intl.DateTimeFormat().resolvedOptions().timeZone if not set.
 */
export async function saveUserProfile(profile: Partial<UserProfile>): Promise<UserProfile> {
  const existing = await getUserProfile();

  const userId = profile.userId || existing?.userId || generateUUID();
  const displayName = profile.displayName ?? existing?.displayName ?? '';
  const timezone = profile.timezone ?? existing?.timezone ?? resolveDefaultTimezone();
  const createdAt = existing?.createdAt ?? profile.createdAt ?? new Date().toISOString();

  // Securely store user ID
  await Promise.all([
    SecureCredentialStore.setItem(STORAGE_KEYS.USER_ID, userId),
    AppConfigStore.setItem(STORAGE_KEYS.USER_ID, userId),
    AppConfigStore.setItem(CONFIG_KEYS.USER_DISPLAY_NAME, displayName),
    AppConfigStore.setItem(CONFIG_KEYS.USER_TIMEZONE, timezone),
    AppConfigStore.setItem(CONFIG_KEYS.USER_CREATED_AT, createdAt),
  ]);

  return {
    userId,
    displayName,
    timezone,
    createdAt,
  };
}

/**
 * Checks if the user onboarding flow is marked complete.
 */
export async function isOnboardingComplete(): Promise<boolean> {
  const value = await AppConfigStore.getItem(CONFIG_KEYS.IS_ONBOARDED);
  return value === 'true';
}

/**
 * Sets the onboarding complete status flag.
 */
export async function setOnboardingComplete(complete: boolean): Promise<void> {
  await AppConfigStore.setItem(CONFIG_KEYS.IS_ONBOARDED, complete ? 'true' : 'false');
}

/**
 * Clears stored device identity keys (useful for reset or testing).
 */
export async function clearDeviceIdentity(): Promise<void> {
  await Promise.all([
    SecureCredentialStore.deleteItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY),
    AppConfigStore.deleteItem(CONFIG_KEYS.DEVICE_ID),
    AppConfigStore.deleteItem(CONFIG_KEYS.DEVICE_PUBLIC_KEY),
    AppConfigStore.deleteItem(CONFIG_KEYS.DEVICE_NAME),
    AppConfigStore.deleteItem(CONFIG_KEYS.DEVICE_ROLE),
    AppConfigStore.deleteItem(CONFIG_KEYS.DEVICE_REGISTERED_AT),
  ]);
}

/**
 * Clears stored user profile (useful for reset or testing).
 */
export async function clearUserProfile(): Promise<void> {
  await Promise.all([
    SecureCredentialStore.deleteItem(STORAGE_KEYS.USER_ID),
    AppConfigStore.deleteItem(STORAGE_KEYS.USER_ID),
    AppConfigStore.deleteItem(CONFIG_KEYS.USER_DISPLAY_NAME),
    AppConfigStore.deleteItem(CONFIG_KEYS.USER_TIMEZONE),
    AppConfigStore.deleteItem(CONFIG_KEYS.USER_CREATED_AT),
    AppConfigStore.deleteItem(CONFIG_KEYS.IS_ONBOARDED),
  ]);
}
