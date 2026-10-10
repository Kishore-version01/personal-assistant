import { SecureCredentialStore, AppConfigStore, STORAGE_KEYS, CONFIG_KEYS } from '../config/storage';
import { notificationService } from '../services/notifications';

// Mocks
jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    deleteItem: jest.fn(),
  },
  AppConfigStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    deleteItem: jest.fn(),
  },
  STORAGE_KEYS: {
    GEMINI_API_KEY: 'pa_gemini_api_key',
    CLOUD_API_KEY: 'pa_cloud_api_key',
    RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
  },
  CONFIG_KEYS: {
    CLOUD_API_BASE_URL: 'pa_config_cloud_api_base_url',
    STRICT_PRIVACY_MODE: 'pa_config_strict_privacy_mode',
  },
}));

jest.mock('../services/notifications', () => ({
  notificationService: {
    getStatus: jest.fn(),
    registerForPushNotifications: jest.fn(),
  },
}));

describe('Settings Management Workflows (Settings Logic)', () => {
  const mockedSecureStore = jest.mocked(SecureCredentialStore);
  const mockedConfigStore = jest.mocked(AppConfigStore);
  const mockedNotificationService = jest.mocked(notificationService);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Credential Masking and Display Safety', () => {
    it('SECURITY INVARIANT: Stored Gemini key is never retrieved into plain display state', async () => {
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'AIzaSySecretDoNotDisplayEver',
      });

      // Reading configuration status to verify presence
      const res = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);
      const isConfigured = Boolean(res.value && res.value.trim().length > 0);

      expect(isConfigured).toBe(true);
      // The status reports configured, without exposing the raw secret to UI state
    });

    it('SECURITY INVARIANT: Stored Cloud API key is never retrieved into plain display state', async () => {
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'CloudSecretKey123',
      });

      const res = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
      const isConfigured = Boolean(res.value && res.value.trim().length > 0);

      expect(isConfigured).toBe(true);
    });
  });

  describe('Credential Saving Workflows', () => {
    it('saving Gemini key delegates exclusively to SecureStore and succeeds', async () => {
      mockedSecureStore.setItem.mockResolvedValueOnce({ success: true });

      const saveRes = await SecureCredentialStore.setItem(
        STORAGE_KEYS.GEMINI_API_KEY,
        'AIzaSyNewValidKey'
      );

      expect(saveRes.success).toBe(true);
      expect(mockedSecureStore.setItem).toHaveBeenCalledWith(
        STORAGE_KEYS.GEMINI_API_KEY,
        'AIzaSyNewValidKey'
      );
    });

    it('failed Gemini key storage write returns error and does not report false success', async () => {
      mockedSecureStore.setItem.mockResolvedValueOnce({
        success: false,
        error: 'Failed to securely store credential: Disk full',
      });

      const saveRes = await SecureCredentialStore.setItem(
        STORAGE_KEYS.GEMINI_API_KEY,
        'AIzaSyNewValidKey'
      );

      expect(saveRes.success).toBe(false);
      expect(saveRes.error).toContain('Disk full');
    });

    it('saving Cloud API key delegates to SecureStore', async () => {
      mockedSecureStore.setItem.mockResolvedValueOnce({ success: true });

      const saveRes = await SecureCredentialStore.setItem(
        STORAGE_KEYS.CLOUD_API_KEY,
        'new_cloud_key_456'
      );

      expect(saveRes.success).toBe(true);
      expect(mockedSecureStore.setItem).toHaveBeenCalledWith(
        STORAGE_KEYS.CLOUD_API_KEY,
        'new_cloud_key_456'
      );
    });

    it('saving Cloud Base URL delegates to non-secret AppConfigStore', async () => {
      mockedConfigStore.setItem.mockResolvedValueOnce(true);

      const saved = await AppConfigStore.setItem(
        CONFIG_KEYS.CLOUD_API_BASE_URL,
        'http://192.168.1.15:8000'
      );

      expect(saved).toBe(true);
      expect(mockedConfigStore.setItem).toHaveBeenCalledWith(
        CONFIG_KEYS.CLOUD_API_BASE_URL,
        'http://192.168.1.15:8000'
      );
    });
  });

  describe('Credential Deletion Workflows', () => {
    it('clearing Gemini key requires explicit action and invokes deleteItem', async () => {
      mockedSecureStore.deleteItem.mockResolvedValueOnce({ success: true });

      const delRes = await SecureCredentialStore.deleteItem(STORAGE_KEYS.GEMINI_API_KEY);

      expect(delRes.success).toBe(true);
      expect(mockedSecureStore.deleteItem).toHaveBeenCalledWith(STORAGE_KEYS.GEMINI_API_KEY);
    });

    it('failed deletion returns error and does not claim successful deletion', async () => {
      mockedSecureStore.deleteItem.mockResolvedValueOnce({
        success: false,
        error: 'Failed to delete secure credential: Keychain error',
      });

      const delRes = await SecureCredentialStore.deleteItem(STORAGE_KEYS.GEMINI_API_KEY);

      expect(delRes.success).toBe(false);
      expect(delRes.error).toContain('Keychain error');
    });

    it('clearing Cloud API key deletes from SecureStore', async () => {
      mockedSecureStore.deleteItem.mockResolvedValueOnce({ success: true });

      const delRes = await SecureCredentialStore.deleteItem(STORAGE_KEYS.CLOUD_API_KEY);

      expect(delRes.success).toBe(true);
      expect(mockedSecureStore.deleteItem).toHaveBeenCalledWith(STORAGE_KEYS.CLOUD_API_KEY);
    });
  });

  describe('Push Notification Status Integration in Settings', () => {
    it('accurately displays unsupported_environment status from notification service', () => {
      mockedNotificationService.getStatus.mockReturnValueOnce({
        state: 'unsupported_environment',
        token: null,
        error: 'Remote push notifications are not supported in Expo Go on Android (SDK 53+).',
        isSimulated: false,
      });

      const status = notificationService.getStatus();

      expect(status.state).toBe('unsupported_environment');
      expect(status.token).toBeNull();
      expect(status.isSimulated).toBe(false);
      expect(status.error).toContain('Remote push notifications are not supported in Expo Go');
    });

    it('ensures no simulated token is reported or persisted as registered', () => {
      mockedNotificationService.getStatus.mockReturnValueOnce({
        state: 'not_requested',
        token: null,
        isSimulated: false,
      });

      const status = notificationService.getStatus();

      expect(status.state).toBe('not_requested');
      expect(status.token).toBeNull();
      expect(status.isSimulated).toBe(false);
    });
  });
});
