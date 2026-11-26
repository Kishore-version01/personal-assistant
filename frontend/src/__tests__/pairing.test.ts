// Mock expo-constants to avoid importing native ESM in node test runner
jest.mock('expo-constants', () => ({
  expoConfig: {
    extra: {},
  },
}));

jest.mock('expo-device', () => ({
  modelName: 'Pixel 8 Pro',
  deviceName: 'Pixel 8 Pro Phone',
  isDevice: true,
}));

import nacl from 'tweetnacl';
import { pairingService } from '../services/pairingService';
import {
  SecureCredentialStore,
  AppConfigStore,
  STORAGE_KEYS,
  CONFIG_KEYS,
} from '../config/storage';
import {
  generateDeviceKeyPair,
  getDeviceIdentity,
  getUserProfile,
} from '../services/identityService';

const inMemorySecureStore: Record<string, string> = {};
const inMemoryAppConfigStore: Record<string, string> = {};

jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(async (key: string) => ({
      success: true,
      value: inMemorySecureStore[key] ?? null,
    })),
    setItem: jest.fn(async (key: string, value: string) => {
      inMemorySecureStore[key] = value;
      return { success: true };
    }),
    deleteItem: jest.fn(async (key: string) => {
      delete inMemorySecureStore[key];
      return { success: true };
    }),
  },
  AppConfigStore: {
    getItem: jest.fn(async (key: string) => inMemoryAppConfigStore[key] ?? null),
    setItem: jest.fn(async (key: string, value: string) => {
      inMemoryAppConfigStore[key] = value;
      return true;
    }),
    deleteItem: jest.fn(async (key: string) => {
      delete inMemoryAppConfigStore[key];
      return true;
    }),
  },
  STORAGE_KEYS: {
    DEVICE_PRIVATE_KEY: 'pa_device_private_key',
    CLOUD_API_KEY: 'pa_cloud_api_key',
  },
  CONFIG_KEYS: {
    DEVICE_ID: 'pa_device_id',
    DEVICE_NAME: 'pa_device_name',
    DEVICE_ROLE: 'pa_device_role',
    DEVICE_PUBLIC_KEY: 'pa_device_public_key',
    LINKED_PRIMARY_DEVICE_ID: 'pa_linked_primary_device_id',
    USER_DISPLAY_NAME: 'pa_user_display_name',
    USER_TIMEZONE: 'pa_user_timezone',
    IS_ONBOARDED: 'pa_is_onboarded',
    CLOUD_API_BASE_URL: 'pa_cloud_api_base_url',
  },
}));

jest.mock('../services/identityService', () => {
  const actual = jest.requireActual('../services/identityService');
  return {
    ...actual,
    getDeviceIdentity: jest.fn(),
    getUserProfile: jest.fn(),
  };
});

describe('PairingService Unit Tests', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    globalThis.fetch = jest.fn();
    for (const k of Object.keys(inMemorySecureStore)) delete inMemorySecureStore[k];
    for (const k of Object.keys(inMemoryAppConfigStore)) delete inMemoryAppConfigStore[k];

    jest.mocked(SecureCredentialStore.getItem).mockImplementation(async (key: string) => ({
      success: true,
      value: inMemorySecureStore[key] ?? null,
    }));
    jest.mocked(SecureCredentialStore.setItem).mockImplementation(async (key: string, value: string) => {
      inMemorySecureStore[key] = value;
      return { success: true };
    });
    jest.mocked(SecureCredentialStore.deleteItem).mockImplementation(async (key: string) => {
      delete inMemorySecureStore[key];
      return { success: true };
    });

    jest.mocked(AppConfigStore.getItem).mockImplementation(async (key: string) => {
      return inMemoryAppConfigStore[key] ?? null;
    });
    jest.mocked(AppConfigStore.setItem).mockImplementation(async (key: string, value: string) => {
      inMemoryAppConfigStore[key] = value;
      return true;
    });
    jest.mocked(AppConfigStore.deleteItem).mockImplementation(async (key: string) => {
      delete inMemoryAppConfigStore[key];
      return true;
    });
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it('rejects empty pairing code when claiming', async () => {
    const result = await pairingService.claimAndApprovePairing('');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Please enter a pairing code');
  });

  it('creates pairing session and returns pairing token and code', async () => {
    (getDeviceIdentity as jest.Mock).mockResolvedValueOnce({
      deviceId: 'sec-123',
      deviceName: 'Web Browser',
      platform: 'web',
      role: 'secondary',
      publicKey: 'pub-key-123',
      registeredAt: new Date().toISOString(),
    });

    globalThis.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        pairing_token: 'token-abc',
        pairing_code: 'PA-1234',
        expires_at: '2026-11-18T22:00:00Z',
      }),
    });

    const session = await pairingService.createPairingSession();
    expect(session.pairingToken).toBe('token-abc');
    expect(session.pairingCode).toBe('PA-1234');
    expect(session.secondaryDeviceId).toBe('sec-123');
  });

  it('claims code, signs authorization, and approves pairing', async () => {
    const keypair = generateDeviceKeyPair();
    (getDeviceIdentity as jest.Mock).mockResolvedValueOnce({
      deviceId: 'primary-phone-99',
      deviceName: 'Pixel 9',
      platform: 'android',
      role: 'primary',
      publicKey: keypair.publicKey,
      registeredAt: new Date().toISOString(),
    });

    (getUserProfile as jest.Mock).mockResolvedValueOnce({
      displayName: 'Alice',
      timezone: 'Asia/Kolkata',
    });

    inMemorySecureStore[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = keypair.privateKey;

    // 1. Mock claim response
    // 2. Mock approve response
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          pairing_token: 'tok-xyz',
          secondary_device_name: 'Chrome on Windows',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'approved',
          secondary_device_id: 'sec-web-55',
          secondary_device_name: 'Chrome on Windows',
        }),
      });

    const result = await pairingService.claimAndApprovePairing('PA-XYZ9');
    expect(result.success).toBe(true);
    expect(result.secondaryDeviceId).toBe('sec-web-55');
    expect(result.secondaryDeviceName).toBe('Chrome on Windows');
  });
});
