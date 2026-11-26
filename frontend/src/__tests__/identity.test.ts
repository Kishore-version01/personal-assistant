import nacl from 'tweetnacl';
import {
  generateDeviceKeyPair,
  encodeBase64,
  decodeBase64,
  generateUUID,
  getDeviceIdentity,
  getOrCreateDeviceIdentity,
  getUserProfile,
  saveUserProfile,
  isOnboardingComplete,
  setOnboardingComplete,
  clearDeviceIdentity,
  clearUserProfile,
} from '../services/identityService';
import { syncDeviceToken, _resetDeviceIdCache } from '../services/notifications';
import {
  SecureCredentialStore,
  AppConfigStore,
  STORAGE_KEYS,
  CONFIG_KEYS,
} from '../config/storage';

const inMemorySecureStore: Record<string, string> = {};
const inMemoryAppConfigStore: Record<string, string> = {};

jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(async (key: string) => ({
      success: true,
      value: inMemorySecureStore[key] ?? null,
    })),
    setItem: jest.fn(async (key: string, value: string) => {
      if (!key || typeof key !== 'string' || key.trim().length === 0) {
        return { success: false, error: 'Storage key must be a non-empty string' };
      }
      if (typeof value !== 'string') {
        return { success: false, error: 'Credential value must be a string' };
      }
      inMemorySecureStore[key] = value;
      return { success: true };
    }),
    deleteItem: jest.fn(async (key: string) => {
      delete inMemorySecureStore[key];
      return { success: true };
    }),
    isAvailable: jest.fn().mockResolvedValue(true),
  },
  AppConfigStore: {
    getItem: jest.fn(async (key: string) => inMemoryAppConfigStore[key] ?? null),
    setItem: jest.fn(async (key: string, value: string) => {
      if (!key || typeof key !== 'string' || key.trim().length === 0) {
        return false;
      }
      inMemoryAppConfigStore[key] = value;
      return true;
    }),
    deleteItem: jest.fn(async (key: string) => {
      delete inMemoryAppConfigStore[key];
      return true;
    }),
  },
  STORAGE_KEYS: {
    GEMINI_API_KEY: 'pa_gemini_api_key',
    CLOUD_API_KEY: 'pa_cloud_api_key',
    RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
    DEVICE_PRIVATE_KEY: 'pa_device_private_key',
    USER_ID: 'pa_user_id',
  },
  CONFIG_KEYS: {
    CLOUD_API_BASE_URL: 'pa_config_cloud_api_base_url',
    STRICT_PRIVACY_MODE: 'pa_config_strict_privacy_mode',
    DEVICE_ID: 'pa_device_id',
    USER_DISPLAY_NAME: 'pa_user_display_name',
    USER_TIMEZONE: 'pa_user_timezone',
    USER_CREATED_AT: 'pa_user_created_at',
    DEVICE_NAME: 'pa_device_name',
    DEVICE_ROLE: 'pa_device_role',
    DEVICE_PUBLIC_KEY: 'pa_device_public_key',
    DEVICE_REGISTERED_AT: 'pa_device_registered_at',
    IS_ONBOARDED: 'pa_is_onboarded',
  },
}));

jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    installationId: 'mock-expo-installation-id-1234',
    appOwnership: null,
    executionEnvironment: 'bare',
    expoConfig: {
      extra: {
        eas: {
          projectId: 'mock-eas-project-id-1234',
        },
      },
    },
  },
  ExecutionEnvironment: {
    Bare: 'bare',
    Standalone: 'standalone',
    StoreClient: 'storeClient',
  },
}));

let mockModelName: string | null = 'Pixel 8 Pro';
let mockDeviceName: string | null = 'Pixel 8 Pro Phone';

jest.mock('expo-device', () => ({
  get modelName() {
    return mockModelName;
  },
  get deviceName() {
    return mockDeviceName;
  },
  isDevice: true,
}));

let mockPlatformOS: 'ios' | 'android' | 'web' = 'android';

jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    select: jest.fn((obj: Record<string, unknown>) => obj[mockPlatformOS]),
  },
}));

describe('Identity Service (Device & User Identification)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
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

    mockModelName = 'Pixel 8 Pro';
    mockDeviceName = 'Pixel 8 Pro Phone';
    mockPlatformOS = 'android';
    _resetDeviceIdCache();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  describe('1. Keypair generation and Base64 encoding/decoding', () => {
    it('generates valid Ed25519 keypairs of expected lengths (32-byte public key, 64-byte secret key)', () => {
      const keyPair = generateDeviceKeyPair();

      expect(keyPair.publicKey).toBeDefined();
      expect(keyPair.privateKey).toBeDefined();

      const decodedPub = decodeBase64(keyPair.publicKey);
      const decodedPriv = decodeBase64(keyPair.privateKey);

      expect(decodedPub.length).toBe(32);
      expect(decodedPriv.length).toBe(64);
    });

    it('roundtrips arbitrary byte arrays accurately through encodeBase64 and decodeBase64', () => {
      const testBytes = new Uint8Array([0, 15, 255, 128, 42, 99, 17, 240]);
      const encoded = encodeBase64(testBytes);
      const decoded = decodeBase64(encoded);

      expect(Array.from(decoded)).toEqual(Array.from(testBytes));
    });

    it('can sign data using private key and verify with public key', () => {
      const keyPair = generateDeviceKeyPair();
      const message = new TextEncoder().encode('challenge-device-auth-12345');

      const privKeyBytes = decodeBase64(keyPair.privateKey);
      const pubKeyBytes = decodeBase64(keyPair.publicKey);

      const signature = nacl.sign.detached(message, privKeyBytes);
      const isValid = nacl.sign.detached.verify(message, signature, pubKeyBytes);

      expect(isValid).toBe(true);

      const tamperedMessage = new TextEncoder().encode('challenge-tampered');
      const isTamperedValid = nacl.sign.detached.verify(tamperedMessage, signature, pubKeyBytes);
      expect(isTamperedValid).toBe(false);
    });

    it('generates unique RFC4122 v4 UUIDs', () => {
      const uuid1 = generateUUID();
      const uuid2 = generateUUID();

      expect(uuid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(uuid2).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(uuid1).not.toBe(uuid2);
    });
  });

  describe('2. Device Identity Lifecycle (getOrCreateDeviceIdentity & getDeviceIdentity)', () => {
    it('returns null from getDeviceIdentity when identity has not been created', async () => {
      const identity = await getDeviceIdentity();
      expect(identity).toBeNull();
    });

    it('generates a new DeviceIdentity and persists private key strictly in SecureStore', async () => {
      const identity = await getOrCreateDeviceIdentity();

      expect(identity.deviceId).toBeDefined();
      expect(identity.publicKey).toBeDefined();
      expect(identity.deviceName).toBe('Pixel 8 Pro');
      expect(identity.platform).toBe('android');
      expect(identity.role).toBe('primary');
      expect(identity.registeredAt).toBeDefined();

      // Verify private key is in SecureCredentialStore, NEVER in AppConfigStore
      const securePriv = await SecureCredentialStore.getItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY);
      expect(securePriv.success).toBe(true);
      expect(securePriv.value).toBeDefined();
      expect(decodeBase64(securePriv.value!).length).toBe(64);

      // Verify private key is NOT in AppConfigStore (AsyncStorage)
      const leakedPriv = await AppConfigStore.getItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY);
      expect(leakedPriv).toBeNull();

      // Verify public metadata is in AppConfigStore
      const storedPub = await AppConfigStore.getItem(CONFIG_KEYS.DEVICE_PUBLIC_KEY);
      expect(storedPub).toBe(identity.publicKey);

      const storedDeviceId = await AppConfigStore.getItem(CONFIG_KEYS.DEVICE_ID);
      expect(storedDeviceId).toBe(identity.deviceId);
    });

    it('recovers existing DeviceIdentity without re-generating keys on subsequent calls', async () => {
      const first = await getOrCreateDeviceIdentity();
      const second = await getOrCreateDeviceIdentity();

      expect(second.deviceId).toBe(first.deviceId);
      expect(second.publicKey).toBe(first.publicKey);
      expect(second.registeredAt).toBe(first.registeredAt);

      const retrieved = await getDeviceIdentity();
      expect(retrieved).not.toBeNull();
      expect(retrieved?.deviceId).toBe(first.deviceId);
      expect(retrieved?.publicKey).toBe(first.publicKey);
    });

    it('accepts and persists customDeviceName override', async () => {
      const identity = await getOrCreateDeviceIdentity('Alice Work iPad');
      expect(identity.deviceName).toBe('Alice Work iPad');

      const retrieved = await getDeviceIdentity();
      expect(retrieved?.deviceName).toBe('Alice Work iPad');
    });

    it('updates deviceName if a new customDeviceName is passed to an existing identity', async () => {
      await getOrCreateDeviceIdentity('Initial Name');
      const updated = await getOrCreateDeviceIdentity('Updated Name');

      expect(updated.deviceName).toBe('Updated Name');
    });

    it('falls back to "Mobile Device" when expo-device reports null model and device names', async () => {
      mockModelName = null;
      mockDeviceName = null;

      const identity = await getOrCreateDeviceIdentity();
      expect(identity.deviceName).toBe('Mobile Device');
    });

    it('detects platform correctly for iOS and Web', async () => {
      mockPlatformOS = 'ios';
      const iosIdentity = await getOrCreateDeviceIdentity();
      expect(iosIdentity.platform).toBe('ios');

      await clearDeviceIdentity();

      mockPlatformOS = 'web';
      const webIdentity = await getOrCreateDeviceIdentity();
      expect(webIdentity.platform).toBe('web');
    });

    it('can clear device identity keys completely', async () => {
      await getOrCreateDeviceIdentity();
      expect(await getDeviceIdentity()).not.toBeNull();

      await clearDeviceIdentity();
      expect(await getDeviceIdentity()).toBeNull();
    });
  });

  describe('3. User Profile Management (getUserProfile & saveUserProfile)', () => {
    it('returns null when no user profile has been created', async () => {
      const profile = await getUserProfile();
      expect(profile).toBeNull();
    });

    it('saves user profile and auto-detects timezone when timezone is omitted', async () => {
      const saved = await saveUserProfile({
        displayName: 'John Doe',
      });

      expect(saved.userId).toBeDefined();
      expect(saved.displayName).toBe('John Doe');
      expect(saved.timezone).toBeDefined();
      expect(saved.createdAt).toBeDefined();

      const retrieved = await getUserProfile();
      expect(retrieved).not.toBeNull();
      expect(retrieved?.userId).toBe(saved.userId);
      expect(retrieved?.displayName).toBe('John Doe');
      expect(retrieved?.timezone).toBe(saved.timezone);
    });

    it('stores user ID in secure store', async () => {
      const customId = 'user-uuid-9999';
      await saveUserProfile({
        userId: customId,
        displayName: 'Jane Doe',
        timezone: 'America/New_York',
      });

      const secVal = await SecureCredentialStore.getItem(STORAGE_KEYS.USER_ID);
      expect(secVal.value).toBe(customId);
    });

    it('updates existing profile attributes while preserving existing fields', async () => {
      const first = await saveUserProfile({
        displayName: 'First Name',
        timezone: 'Europe/London',
      });

      const updated = await saveUserProfile({
        displayName: 'Second Name',
      });

      expect(updated.userId).toBe(first.userId);
      expect(updated.displayName).toBe('Second Name');
      expect(updated.timezone).toBe('Europe/London');
      expect(updated.createdAt).toBe(first.createdAt);
    });

    it('can clear user profile data', async () => {
      await saveUserProfile({ displayName: 'Temp User' });
      expect(await getUserProfile()).not.toBeNull();

      await clearUserProfile();
      expect(await getUserProfile()).toBeNull();
    });
  });

  describe('4. Onboarding Status Flag', () => {
    it('defaults to false when onboarding flag has not been set', async () => {
      const complete = await isOnboardingComplete();
      expect(complete).toBe(false);
    });

    it('persists onboarding complete status when set to true and false', async () => {
      await setOnboardingComplete(true);
      expect(await isOnboardingComplete()).toBe(true);

      await setOnboardingComplete(false);
      expect(await isOnboardingComplete()).toBe(false);
    });
  });

  describe('5. Integration with notifications (syncDeviceToken)', () => {
    it('includes device_name and public_key in syncDeviceToken payload when device identity exists', async () => {
      const identity = await getOrCreateDeviceIdentity('Alice Galaxy S24');

      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'registered',
          device_id: identity.deviceId,
          registered_at: identity.registeredAt,
        }),
      });
      globalThis.fetch = mockFetch;

      const syncResult = await syncDeviceToken({
        cloudUrl: 'https://cloud.pa.local',
        apiKey: 'test_api_key',
        pushToken: 'ExponentPushToken[device_token_xyz]',
        platform: 'android',
      });

      expect(syncResult.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [, callOpts] = mockFetch.mock.calls[0];
      const body = JSON.parse(callOpts.body);

      expect(body.device_id).toBe(identity.deviceId);
      expect(body.device_name).toBe('Alice Galaxy S24');
      expect(body.public_key).toBe(identity.publicKey);
      expect(body.push_token).toBe('ExponentPushToken[device_token_xyz]');
      expect(body.platform).toBe('android');
    });

    it('omits device_name and public_key in syncDeviceToken payload if identity has not been created', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'registered',
          device_id: 'test-device-uuid',
          registered_at: '2026-11-14T06:00:00Z',
        }),
      });
      globalThis.fetch = mockFetch;

      const syncResult = await syncDeviceToken({
        cloudUrl: 'https://cloud.pa.local',
        apiKey: 'test_api_key',
        pushToken: 'ExponentPushToken[device_token_xyz]',
        deviceId: 'explicit-id-123',
        platform: 'ios',
      });

      expect(syncResult.success).toBe(true);
      const [, callOpts] = mockFetch.mock.calls[0];
      const body = JSON.parse(callOpts.body);

      expect(body.device_id).toBe('explicit-id-123');
      expect(body.device_name).toBeUndefined();
      expect(body.public_key).toBeUndefined();
    });
  });
});
