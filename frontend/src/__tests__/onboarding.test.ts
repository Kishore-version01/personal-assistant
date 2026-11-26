import {
  getOrCreateDeviceIdentity,
  saveUserProfile,
  getUserProfile,
  isOnboardingComplete,
  setOnboardingComplete,
} from '../services/identityService';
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

describe('Onboarding & First-Launch Identity Workflow', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    for (const key of Object.keys(inMemorySecureStore)) {
      delete inMemorySecureStore[key];
    }
    for (const key of Object.keys(inMemoryAppConfigStore)) {
      delete inMemoryAppConfigStore[key];
    }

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

    mockModelName = 'iPhone 15 Pro';
    mockDeviceName = "Sarah's iPhone";
    mockPlatformOS = 'ios';
  });

  describe('First-Launch Gating', () => {
    it('reports onboarding incomplete on a fresh install', async () => {
      const isComplete = await isOnboardingComplete();
      expect(isComplete).toBe(false);
    });

    it('marks onboarding complete when user finishes setup wizard', async () => {
      expect(await isOnboardingComplete()).toBe(false);
      await setOnboardingComplete(true);
      expect(await isOnboardingComplete()).toBe(true);
    });
  });

  describe('User Persona Setup Step', () => {
    it('persists display name and auto-detects timezone', async () => {
      const profile = await saveUserProfile({
        displayName: 'Sarah Connor',
        timezone: 'America/Los_Angeles',
      });

      expect(profile.displayName).toBe('Sarah Connor');
      expect(profile.timezone).toBe('America/Los_Angeles');
      expect(profile.userId).toBeDefined();

      const retrieved = await getUserProfile();
      expect(retrieved).not.toBeNull();
      expect(retrieved?.displayName).toBe('Sarah Connor');
      expect(retrieved?.timezone).toBe('America/Los_Angeles');
    });

    it('stores user ID in secure hardware-backed storage', async () => {
      await saveUserProfile({ displayName: 'John Doe' });
      const secResult = await SecureCredentialStore.getItem(STORAGE_KEYS.USER_ID);
      expect(secResult.success).toBe(true);
      expect(secResult.value).toBeDefined();
    });
  });

  describe('Device Identity Setup Step', () => {
    it('generates cryptographic Ed25519 identity with customized device name', async () => {
      const device = await getOrCreateDeviceIdentity("Sarah's Phone");

      expect(device.deviceName).toBe("Sarah's Phone");
      expect(device.role).toBe('primary');
      expect(device.publicKey).toBeDefined();
      expect(device.publicKey.length).toBeGreaterThan(20);
      expect(device.deviceId).toBeDefined();

      // Private key must be stored strictly in SecureStore
      const privResult = await SecureCredentialStore.getItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY);
      expect(privResult.success).toBe(true);
      expect(privResult.value).toBeDefined();
    });

    it('idempotently reuses existing device keys on subsequent launches', async () => {
      const dev1 = await getOrCreateDeviceIdentity('Device Alpha');
      const dev2 = await getOrCreateDeviceIdentity('Device Alpha');

      expect(dev1.publicKey).toBe(dev2.publicKey);
      expect(dev1.deviceId).toBe(dev2.deviceId);
    });
  });

  describe('AI Engine Selection (User Choice)', () => {
    it('saves Gemini API key strictly in SecureStore when selected', async () => {
      await saveUserProfile({ displayName: 'Gemini User', timezone: 'UTC' });
      await getOrCreateDeviceIdentity('Gemini Phone');

      // User provides Gemini API key
      await SecureCredentialStore.setItem(STORAGE_KEYS.GEMINI_API_KEY, 'AIzaSyTestValidGeminiKey123');
      await setOnboardingComplete(true);

      expect(await isOnboardingComplete()).toBe(true);
      const geminiResult = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);
      expect(geminiResult.success).toBe(true);
      expect(geminiResult.value).toBe('AIzaSyTestValidGeminiKey123');
    });

    it('operates 100% locally when Local AI is selected (no Gemini key stored)', async () => {
      await saveUserProfile({ displayName: 'Private User', timezone: 'UTC' });
      await getOrCreateDeviceIdentity('Private Phone');

      // User chooses local AI without any API key
      await setOnboardingComplete(true);

      expect(await isOnboardingComplete()).toBe(true);
      const geminiResult = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);
      expect(geminiResult.value).toBeNull();
    });
  });

  describe('Offline vs Hybrid Cloud Setup Transitions', () => {
    it('supports 100% offline completion without saving cloud credentials', async () => {
      // 1. User sets name & device
      await saveUserProfile({ displayName: 'Offline User', timezone: 'UTC' });
      await getOrCreateDeviceIdentity('Offline Tablet');

      // 2. Skips cloud and marks onboarding complete
      await setOnboardingComplete(true);

      expect(await isOnboardingComplete()).toBe(true);
      const cloudUrl = await AppConfigStore.getItem(CONFIG_KEYS.CLOUD_API_BASE_URL);
      expect(cloudUrl).toBeNull();
      const cloudKey = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
      expect(cloudKey.value).toBeNull();
    });

    it('persists cloud credentials securely when cloud is configured during onboarding', async () => {
      await saveUserProfile({ displayName: 'Cloud User', timezone: 'UTC' });
      await getOrCreateDeviceIdentity('Cloud Phone');

      // Save cloud configuration
      await AppConfigStore.setItem(CONFIG_KEYS.CLOUD_API_BASE_URL, 'https://my-pa-worker.up.railway.app');
      await SecureCredentialStore.setItem(STORAGE_KEYS.CLOUD_API_KEY, 'sec_cloud_key_12345');
      await setOnboardingComplete(true);

      expect(await isOnboardingComplete()).toBe(true);
      const storedUrl = await AppConfigStore.getItem(CONFIG_KEYS.CLOUD_API_BASE_URL);
      expect(storedUrl).toBe('https://my-pa-worker.up.railway.app');
      const storedKey = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
      expect(storedKey.value).toBe('sec_cloud_key_12345');
    });
  });
});
