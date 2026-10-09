import * as SecureStore from 'expo-secure-store';
import {
  SecureCredentialStore,
  STORAGE_KEYS,
} from '../config/storage';

// Mock expo-secure-store
jest.mock('expo-secure-store', () => ({
  isAvailableAsync: jest.fn(),
  setItemAsync: jest.fn(),
  getItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
}));

describe('SecureCredentialStore (Mocked Native API)', () => {
  const mockedSecureStore = jest.mocked(SecureStore);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('isAvailable', () => {
    it('returns true when native SecureStore is supported', async () => {
      mockedSecureStore.isAvailableAsync.mockResolvedValueOnce(true);
      const available = await SecureCredentialStore.isAvailable();
      expect(available).toBe(true);
      expect(mockedSecureStore.isAvailableAsync).toHaveBeenCalledTimes(1);
    });

    it('returns false when native SecureStore throws or is unavailable', async () => {
      mockedSecureStore.isAvailableAsync.mockRejectedValueOnce(new Error('Hardware unsupported'));
      const available = await SecureCredentialStore.isAvailable();
      expect(available).toBe(false);
    });
  });

  describe('setItem', () => {
    it('successfully stores a valid string credential', async () => {
      mockedSecureStore.setItemAsync.mockResolvedValueOnce();

      const result = await SecureCredentialStore.setItem(
        STORAGE_KEYS.GEMINI_API_KEY,
        'ai_secret_token_12345'
      );

      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
      expect(mockedSecureStore.setItemAsync).toHaveBeenCalledWith(
        STORAGE_KEYS.GEMINI_API_KEY,
        'ai_secret_token_12345',
        { keychainAccessible: 'AFTER_FIRST_UNLOCK' }
      );
    });

    it('rejects empty or whitespace-only keys without calling native storage', async () => {
      const result = await SecureCredentialStore.setItem('   ', 'some_token');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Storage key must be a non-empty string');
      expect(mockedSecureStore.setItemAsync).not.toHaveBeenCalled();
    });

    it('rejects non-string values gracefully', async () => {
      // @ts-expect-error testing runtime validation
      const result = await SecureCredentialStore.setItem(STORAGE_KEYS.CLOUD_API_KEY, 12345);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Credential value must be a string');
      expect(mockedSecureStore.setItemAsync).not.toHaveBeenCalled();
    });

    it('handles native storage errors without leaking sensitive contents', async () => {
      const sensitiveToken = 'super_secret_password_do_not_leak';
      mockedSecureStore.setItemAsync.mockRejectedValueOnce(
        new Error('Keystore access failed: disk full')
      );

      const result = await SecureCredentialStore.setItem(
        STORAGE_KEYS.CLOUD_API_KEY,
        sensitiveToken
      );

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error).toContain('Failed to securely store credential: Keystore access failed: disk full');
      // Ensure the sensitive token was never echoed into the error string
      expect(result.error).not.toContain(sensitiveToken);
    });
  });

  describe('getItem', () => {
    it('successfully retrieves an existing credential', async () => {
      mockedSecureStore.getItemAsync.mockResolvedValueOnce('retrieved_push_token_xyz');

      const result = await SecureCredentialStore.getItem(STORAGE_KEYS.RECIPIENT_PUSH_TOKEN);

      expect(result.success).toBe(true);
      expect(result.value).toBe('retrieved_push_token_xyz');
      expect(mockedSecureStore.getItemAsync).toHaveBeenCalledWith(
        STORAGE_KEYS.RECIPIENT_PUSH_TOKEN
      );
    });

    it('returns value: null for a missing credential entry (non-error absence)', async () => {
      mockedSecureStore.getItemAsync.mockResolvedValueOnce(null);

      const result = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);

      expect(result.success).toBe(true);
      expect(result.value).toBeNull();
      expect(result.error).toBeUndefined();
    });

    it('rejects empty key validation before native call', async () => {
      const result = await SecureCredentialStore.getItem('');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Storage key must be a non-empty string');
      expect(mockedSecureStore.getItemAsync).not.toHaveBeenCalled();
    });

    it('handles native retrieval errors safely', async () => {
      mockedSecureStore.getItemAsync.mockRejectedValueOnce(new Error('Keychain locked'));

      const result = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);

      expect(result.success).toBe(false);
      expect(result.value).toBeUndefined();
      expect(result.error).toContain('Failed to retrieve secure credential: Keychain locked');
    });
  });

  describe('deleteItem', () => {
    it('successfully deletes an existing credential', async () => {
      mockedSecureStore.deleteItemAsync.mockResolvedValueOnce();

      const result = await SecureCredentialStore.deleteItem(STORAGE_KEYS.GEMINI_API_KEY);

      expect(result.success).toBe(true);
      expect(mockedSecureStore.deleteItemAsync).toHaveBeenCalledWith(
        STORAGE_KEYS.GEMINI_API_KEY
      );
    });

    it('rejects empty key validation before native call', async () => {
      const result = await SecureCredentialStore.deleteItem('  ');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Storage key must be a non-empty string');
      expect(mockedSecureStore.deleteItemAsync).not.toHaveBeenCalled();
    });

    it('handles native deletion errors safely', async () => {
      mockedSecureStore.deleteItemAsync.mockRejectedValueOnce(new Error('Permission denied'));

      const result = await SecureCredentialStore.deleteItem(STORAGE_KEYS.CLOUD_API_KEY);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to delete secure credential: Permission denied');
    });
  });
});
