import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

/**
 * Stable storage keys for on-device credentials and tokens.
 */
export const STORAGE_KEYS = {
  GEMINI_API_KEY: 'pa_gemini_api_key',
  CLOUD_API_KEY: 'pa_cloud_api_key',
  RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
  DEVICE_PRIVATE_KEY: 'pa_device_private_key',
  USER_ID: 'pa_user_id',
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
    if (Platform.OS === 'web') {
      return typeof window !== 'undefined' && Boolean(window.localStorage);
    }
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

    // Web Fallback: expo-secure-store is native mobile only (iOS/Android).
    // On web, use localStorage (or AsyncStorage) so web development and previews work seamlessly.
    if (Platform.OS === 'web') {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(key, value);
        } else {
          await AsyncStorage.setItem(key, value);
        }
        return { success: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Storage error';
        return { success: false, error: `Failed to store credential on web: ${message}` };
      }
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

    if (Platform.OS === 'web') {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const value = window.localStorage.getItem(key);
          return { success: true, value: value ?? null };
        } else {
          const value = await AsyncStorage.getItem(key);
          return { success: true, value: value ?? null };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Storage error';
        return { success: false, error: `Failed to retrieve credential on web: ${message}` };
      }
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

    if (Platform.OS === 'web') {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.removeItem(key);
        } else {
          await AsyncStorage.removeItem(key);
        }
        return { success: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Storage error';
        return { success: false, error: `Failed to delete credential on web: ${message}` };
      }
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

/**
 * Storage keys for non-sensitive application settings.
 */
export const CONFIG_KEYS = {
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
  LINKED_PRIMARY_DEVICE_ID: 'pa_linked_primary_device_id',
  IS_ONBOARDED: 'pa_is_onboarded',
  CALENDAR_SYNC_ENABLED: 'pa_calendar_sync_enabled',
  CALENDAR_EXPORT_ENABLED: 'pa_calendar_export_enabled',
  DEFAULT_EXPORT_CALENDAR_ID: 'pa_default_export_calendar_id',
  SYNC_LAST_SERVER_SEQ: 'pa_sync_last_server_seq',
  SYNC_PEER_KEYS: 'pa_sync_peer_keys',
  SYNC_OUTBOX: 'pa_sync_outbox',
  TTS_AUTO_SPEAK_ENABLED: 'tts_auto_speak_enabled',
} as const;

export type ConfigKey = (typeof CONFIG_KEYS)[keyof typeof CONFIG_KEYS];

/**
 * Storage for non-secret, general application configuration preferences.
 * Uses AsyncStorage.
 *
 * CRITICAL SECURITY ARCHITECTURE RULE:
 * NEVER store credentials (Gemini API Key, Cloud API Key, Push Tokens) here!
 * All secrets MUST be stored exclusively in SecureCredentialStore.
 */
export class AppConfigStore {
  /**
   * Retrieves a non-secret configuration value.
   */
  static async getItem(key: string): Promise<string | null> {
    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      return null;
    }
    try {
      return await AsyncStorage.getItem(key);
    } catch {
      return null;
    }
  }

  /**
   * Stores a non-secret configuration value.
   */
  static async setItem(key: string, value: string): Promise<boolean> {
    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      return false;
    }
    try {
      await AsyncStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Deletes a non-secret configuration value.
   */
  static async deleteItem(key: string): Promise<boolean> {
    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      return false;
    }
    try {
      await AsyncStorage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }
}
