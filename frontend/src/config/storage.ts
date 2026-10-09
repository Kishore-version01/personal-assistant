import * as SecureStore from 'expo-secure-store';

/**
 * Stable storage keys for on-device credentials and tokens.
 */
export const STORAGE_KEYS = {
  GEMINI_API_KEY: 'pa_gemini_api_key',
  CLOUD_API_KEY: 'pa_cloud_api_key',
  RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
} as const;

export type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS];

export interface SecureStorageResult<T = void> {
  success: boolean;
  value?: T;
  error?: string;
}

/**
 * Asynchronous, typed wrapper around expo-secure-store for sensitive credentials.
 *
 * Security rules:
 * 1. Values are NEVER logged or printed to consoles, diagnostics, or error objects.
 * 2. Missing entries return success: true with value: null (safe non-error absence).
 * 3. Never falls back to plaintext storage or AsyncStorage for secrets.
 * 4. Errors are caught and sanitized before returning.
 */
export class SecureCredentialStore {
  /**
   * Checks whether SecureStore is available in the current runtime environment.
   */
  static async isAvailable(): Promise<boolean> {
    try {
      return await SecureStore.isAvailableAsync();
    } catch {
      return false;
    }
  }

  /**
   * Securely stores a string credential under the specified key.
   *
   * @param key Storage key identifier.
   * @param value Credential string to store securely.
   */
  static async setItem(key: string, value: string): Promise<SecureStorageResult<void>> {
    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      return { success: false, error: 'Storage key must be a non-empty string' };
    }
    if (typeof value !== 'string') {
      return { success: false, error: 'Credential value must be a string' };
    }

    try {
      await SecureStore.setItemAsync(key, value, {
        keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
      });
      return { success: true };
    } catch (err) {
      // Intentionally never log or include the credential value in the error message
      const message = err instanceof Error ? err.message : 'Unknown native storage error';
      return { success: false, error: `Failed to securely store credential: ${message}` };
    }
  }

  /**
   * Securely retrieves a credential by key.
   *
   * @param key Storage key identifier.
   * @returns Success with stored string or null if not found.
   */
  static async getItem(key: string): Promise<SecureStorageResult<string | null>> {
    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      return { success: false, error: 'Storage key must be a non-empty string' };
    }

    try {
      const value = await SecureStore.getItemAsync(key);
      return { success: true, value: value ?? null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown native storage error';
      return { success: false, error: `Failed to retrieve secure credential: ${message}` };
    }
  }

  /**
   * Deletes a stored credential by key.
   *
   * @param key Storage key identifier.
   */
  static async deleteItem(key: string): Promise<SecureStorageResult<void>> {
    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      return { success: false, error: 'Storage key must be a non-empty string' };
    }

    try {
      await SecureStore.deleteItemAsync(key);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown native storage error';
      return { success: false, error: `Failed to delete secure credential: ${message}` };
    }
  }
}
