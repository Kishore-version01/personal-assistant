import type * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { getRuntimeCapabilities } from '../config/capabilities';
import { envConfig } from '../config/env';

function getStorageModule(): typeof import('../config/storage') | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('../config/storage');
  } catch {
    return null;
  }
}

function getValidateCloudUrl(): typeof import('./connection').validateCloudUrl | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('./connection').validateCloudUrl;
  } catch {
    return null;
  }
}

function getIdentityModule(): typeof import('./identityService') | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('./identityService');
  } catch {
    return null;
  }
}

/**
 * Explicit states representing push notification readiness.
 */
export type NotificationRegistrationState =
  | 'not_requested'
  | 'permission_denied'
  | 'permission_granted_token_pending'
  | 'registered'
  | 'configuration_missing'
  | 'registration_failed'
  | 'unsupported_environment';

export interface NotificationRegistrationResult {
  state: NotificationRegistrationState;
  token: string | null;
  error?: string;
  isSimulated?: boolean;
}

export type DevicePlatform = 'ios' | 'android' | 'web' | 'unknown';

export interface DeviceRegistrationPayload {
  device_id: string;
  push_token: string;
  platform: DevicePlatform;
  device_name?: string;
  public_key?: string;
}

export interface DeviceRegistrationResponse {
  status: string;
  device_id: string;
  registered_at: string;
}

export interface DeviceSyncResult {
  success: boolean;
  deviceId?: string;
  registeredAt?: string;
  statusCode?: number;
  error?: string;
  isNetworkError?: boolean;
  isOffline?: boolean;
}

export interface SyncDeviceTokenOptions {
  cloudUrl?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  deviceId?: string | null;
  pushToken?: string | null;
  platform?: DevicePlatform;
  deviceName?: string | null;
  publicKey?: string | null;
  timeoutMs?: number;
  customFetch?: typeof fetch;
  notifyOnError?: boolean;
  checkConnectivity?: () => Promise<boolean> | boolean;
}

export type DeviceSyncNotificationHandler = (title: string, message: string) => void;

let customNotificationHandler: DeviceSyncNotificationHandler | null = null;

export function setDeviceSyncNotificationHandler(
  handler: DeviceSyncNotificationHandler | null
): void {
  customNotificationHandler = handler;
}

export function displayDeviceSyncNotification(title: string, message: string): void {
  try {
    if (customNotificationHandler) {
      customNotificationHandler(title, message);
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native');
    if (
      Platform.OS === 'android' &&
      rn?.ToastAndroid &&
      typeof rn.ToastAndroid.show === 'function'
    ) {
      rn.ToastAndroid.show(`${title}: ${message}`, rn.ToastAndroid.SHORT ?? 0);
    } else if (rn?.Alert && typeof rn.Alert.alert === 'function') {
      rn.Alert.alert(title, message);
    }
  } catch {
    // Non-blocking: never crash on UI notification failure
  }
}

export interface DeviceSyncDiagnostic {
  operation: 'device_registration' | 'device_push_token_sync';
  timestamp: string;
  exceptionType: string;
  statusCode?: number;
}

function logDeviceSyncError(exceptionType: string, statusCode?: number): void {
  const diagnostic: DeviceSyncDiagnostic = {
    operation: 'device_registration',
    timestamp: new Date().toISOString(),
    exceptionType,
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
  // Rule 4 compliance: Log network failures with console.error with operation name, timestamp, and exception type only.
  console.error('[device_registration] Operation failed:', diagnostic);
}

const DEVICE_ID_KEY = 'pa_device_id';
let cachedDeviceId: string | null = null;

export async function getOrGenerateDeviceId(explicitId?: string | null): Promise<string> {
  if (explicitId && explicitId.trim().length > 0) {
    return explicitId.trim();
  }

  if (cachedDeviceId) {
    return cachedDeviceId;
  }

  try {
    const storage = getStorageModule();
    if (storage) {
      const stored = await storage.AppConfigStore.getItem(DEVICE_ID_KEY);
      if (stored && stored.trim().length > 0) {
        cachedDeviceId = stored.trim();
        return cachedDeviceId;
      }
    }
  } catch {
    // Ignore storage read error
  }

  // Generate new UUID v4
  let newId: string;
  if (typeof crypto !== 'undefined' && typeof (crypto as any)?.randomUUID === 'function') {
    newId = (crypto as any).randomUUID();
  } else {
    newId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  cachedDeviceId = newId;
  try {
    const storage = getStorageModule();
    if (storage) {
      await storage.AppConfigStore.setItem(DEVICE_ID_KEY, newId);
    }
  } catch {
    // Ignore storage write error
  }

  return newId;
}

export function _resetDeviceIdCache(): void {
  cachedDeviceId = null;
}

async function isNetworkAvailable(
  customCheck?: () => Promise<boolean> | boolean
): Promise<boolean> {
  if (customCheck) {
    try {
      return Boolean(await customCheck());
    } catch {
      return false;
    }
  }

  if (typeof navigator !== 'undefined' && 'onLine' in navigator) {
    if (navigator.onLine === false) {
      return false;
    }
  }

  return true;
}

function resolvePlatform(explicitPlatform?: DevicePlatform): DevicePlatform {
  if (explicitPlatform) {
    return explicitPlatform;
  }
  if (Platform.OS === 'ios') return 'ios';
  if (Platform.OS === 'android') return 'android';
  if (Platform.OS === 'web') return 'web';
  return 'unknown';
}

export type NotificationReceivedListener = (notification: Notifications.Notification) => void;
export type NotificationResponseListener = (response: Notifications.NotificationResponse) => void;

type NotificationsModule = typeof import('expo-notifications');

let cachedNotificationsModule: NotificationsModule | null = null;

type SubmoduleLoader = () => NotificationsModule | null;
let customSubmoduleLoader: SubmoduleLoader | null = null;

/**
 * Injects a custom submodule loader for unit testing.
 */
export function _setCustomSubmoduleLoaderForTesting(loader: SubmoduleLoader | null): void {
  customSubmoduleLoader = loader;
}

/**
 * Selective submodule loader for Android Expo Go.
 *
 * In SDK 53+, importing root 'expo-notifications' on Android in Expo Go executes
 * DevicePushTokenAutoRegistration.fx which calls addPushTokenListener() and throws
 * a fatal error ("expo-notifications: Android Push notifications functionality was removed...").
 *
 * This function bypasses the root index entirely and loads only the specific submodules
 * needed for permissions, scheduling, cancellation, enumeration, and channels.
 */
export function loadSelectiveAndroidExpoGoModules(): NotificationsModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const permissions = require('expo-notifications/build/NotificationPermissions');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const scheduler = require('expo-notifications/build/scheduleNotificationAsync');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const canceller = require('expo-notifications/build/cancelScheduledNotificationAsync');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getter = require('expo-notifications/build/getAllScheduledNotificationsAsync');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const channel = require('expo-notifications/build/setNotificationChannelAsync');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const channelTypes = require('expo-notifications/build/NotificationChannelManager.types');

    return {
      getPermissionsAsync: permissions.getPermissionsAsync,
      requestPermissionsAsync: permissions.requestPermissionsAsync,
      scheduleNotificationAsync: scheduler.scheduleNotificationAsync,
      cancelScheduledNotificationAsync: canceller.cancelScheduledNotificationAsync,
      getAllScheduledNotificationsAsync: getter.getAllScheduledNotificationsAsync,
      setNotificationChannelAsync: channel.setNotificationChannelAsync,
      AndroidImportance: channelTypes.AndroidImportance,
    } as unknown as NotificationsModule;
  } catch {
    return null;
  }
}

/**
 * Lazily loads the expo-notifications module for local scheduling and push notifications.
 *
 * - On Android (Expo Go and all Android environments): ALWAYS uses selective submodule loading
 *   to guarantee the fatal root push auto-registration error cannot be executed.
 * - On iOS: loads full expo-notifications package where root push registration is supported.
 * - On Web: returns null since native mobile notifications are unsupported.
 */
export function getNotificationsModule(): NotificationsModule | null {
  const caps = getRuntimeCapabilities();
  if (!caps.supportsLocalNotifications && !caps.supportsRemotePush) {
    return null;
  }

  if (!cachedNotificationsModule) {
    try {
      if (caps.isAndroidExpoGo || (caps.isAndroid && !caps.supportsRemotePush)) {
        if (customSubmoduleLoader) {
          cachedNotificationsModule = customSubmoduleLoader();
        } else {
          cachedNotificationsModule = loadSelectiveAndroidExpoGoModules();

          // Node Jest test fallback: In unit test environments where React Native native
          // subpaths are not present in Node, extract methods from root mock without side effects
          if (
            !cachedNotificationsModule &&
            (process.env.JEST_WORKER_ID !== undefined || process.env.NODE_ENV === 'test')
          ) {
            try {
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              const root = require('expo-notifications');
              cachedNotificationsModule = {
                getPermissionsAsync: root.getPermissionsAsync,
                requestPermissionsAsync: root.requestPermissionsAsync,
                scheduleNotificationAsync: root.scheduleNotificationAsync,
                cancelScheduledNotificationAsync: root.cancelScheduledNotificationAsync,
                getAllScheduledNotificationsAsync: root.getAllScheduledNotificationsAsync,
                setNotificationChannelAsync: root.setNotificationChannelAsync,
                AndroidImportance: root.AndroidImportance,
              } as unknown as NotificationsModule;
            } catch {
              cachedNotificationsModule = null;
            }
          }
        }
      } else {
        // Non-Android Expo Go environments where root package is safe and supported
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        cachedNotificationsModule = require('expo-notifications') as NotificationsModule;
      }
    } catch {
      return null;
    }
  }

  return cachedNotificationsModule;
}

/**
 * Reset module cache for test isolation.
 */
export function _resetNotificationsModuleCache(): void {
  cachedNotificationsModule = null;
  customSubmoduleLoader = null;
}

/**
 * Service managing client-side push notification initialization, permissions,
 * Expo push token resolution, and event listener subscriptions.
 */
export class NotificationService {
  private static instance: NotificationService;

  private registrationState: NotificationRegistrationState = 'not_requested';
  private cachedPushToken: string | null = null;
  private lastErrorMessage: string | null = null;

  private activeReceivedSubscriptions: Notifications.EventSubscription[] = [];
  private activeResponseSubscriptions: Notifications.EventSubscription[] = [];

  private isConfigured = false;

  private constructor() {}

  public static getInstance(): NotificationService {
    if (!NotificationService.instance) {
      NotificationService.instance = new NotificationService();
    }
    return NotificationService.instance;
  }

  /**
   * Configures foreground notification display behavior.
   * Safe to call multiple times (idempotent).
   * No-op on unsupported environments.
   */
  public configureForegroundPresentation(): void {
    if (this.isConfigured) return;

    const caps = getRuntimeCapabilities();
    if (caps.isAndroidExpoGo) {
      return;
    }

    const mod = getNotificationsModule();
    if (!mod) return;

    try {
      mod.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowAlert: true,
          shouldPlaySound: true,
          shouldSetBadge: false,
          shouldShowBanner: true,
          shouldShowList: true,
        }),
      });
      this.isConfigured = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown handler configuration error';
      this.lastErrorMessage = message;
    }
  }

  /**
   * Current registration result snapshot.
   */
  public getStatus(): NotificationRegistrationResult {
    return {
      state: this.registrationState,
      token: this.cachedPushToken,
      error: this.lastErrorMessage ?? undefined,
      isSimulated: false,
    };
  }

  /**
   * Checks current permission status without prompting the user.
   */
  public async checkPermissions(): Promise<boolean> {
    const caps = getRuntimeCapabilities();
    if (caps.isAndroidExpoGo) {
      return false;
    }

    const mod = getNotificationsModule();
    if (!mod) return false;

    try {
      const { status } = await mod.getPermissionsAsync();
      return status === 'granted';
    } catch {
      return false;
    }
  }

  /**
   * Ensures the Android default notification channel is configured.
   */
  public async ensureAndroidNotificationChannel(): Promise<void> {
    const caps = getRuntimeCapabilities();
    if (caps.isAndroidExpoGo || !caps.isAndroid) {
      return;
    }

    const mod = getNotificationsModule();
    if (!mod) return;

    try {
      await mod.setNotificationChannelAsync('default', {
        name: 'Personal Assistant Alerts',
        importance: mod.AndroidImportance?.MAX ?? 5,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#2563EB',
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to create Android notification channel';
      this.lastErrorMessage = message;
    }
  }

  /**
   * Deliberately requests push notification permissions and resolves
   * an Expo push token if environment and permissions allow.
   *
   * Idempotent: If already successfully registered, returns cached result.
   * Can be retried if a previous attempt failed.
   */
  public async registerForPushNotifications(): Promise<NotificationRegistrationResult> {
    // 1. Return cached registration if already successfully acquired
    if (this.registrationState === 'registered' && this.cachedPushToken) {
      return this.getStatus();
    }

    // 2. Pre-flight environment capabilities check BEFORE any native push invocation
    const caps = getRuntimeCapabilities();

    if (caps.isAndroidExpoGo) {
      this.registrationState = 'unsupported_environment';
      this.lastErrorMessage =
        caps.unsupportedReason ??
        'Remote push notifications are not supported in Expo Go on Android (SDK 53+). A development build is required.';
      return this.getStatus();
    }

    if (!caps.isPhysicalDevice) {
      this.registrationState = 'unsupported_environment';
      this.lastErrorMessage =
        caps.unsupportedReason ??
        'Push notifications require a physical device; simulator/emulator detected.';
      return this.getStatus();
    }

    if (!caps.hasEasProjectConfig || !caps.easProjectId) {
      this.registrationState = 'configuration_missing';
      this.lastErrorMessage =
        caps.unsupportedReason ??
        'EAS project ID is not configured. Set extra.eas.projectId in app.json or EXPO_PUBLIC_EAS_PROJECT_ID.';
      return this.getStatus();
    }

    // 3. Obtain native module safely
    const mod = getNotificationsModule();
    if (!mod) {
      this.registrationState = 'registration_failed';
      this.lastErrorMessage = 'Native notifications module is unavailable in this environment.';
      return this.getStatus();
    }

    // 4. Ensure foreground presentation & Android channel
    this.configureForegroundPresentation();
    await this.ensureAndroidNotificationChannel();

    // 5. Check and request permissions
    try {
      const existingPermissions = await mod.getPermissionsAsync();
      let finalStatus = existingPermissions.status;

      if (finalStatus !== 'granted') {
        const requested = await mod.requestPermissionsAsync();
        finalStatus = requested.status;
      }

      if (finalStatus !== 'granted') {
        this.registrationState = 'permission_denied';
        this.lastErrorMessage = 'User denied or did not grant push notification permissions.';
        return this.getStatus();
      }

      this.registrationState = 'permission_granted_token_pending';

      // 6. Obtain Expo Push Token using EAS Project ID
      const tokenResult = await mod.getExpoPushTokenAsync({
        projectId: caps.easProjectId,
      });

      if (
        !tokenResult?.data ||
        typeof tokenResult.data !== 'string' ||
        tokenResult.data.trim().length === 0
      ) {
        throw new Error('Push token response did not contain valid token data.');
      }

      this.cachedPushToken = tokenResult.data.trim();
      this.registrationState = 'registered';
      this.lastErrorMessage = null;

      return this.getStatus();
    } catch (err) {
      this.registrationState = 'registration_failed';
      this.cachedPushToken = null;
      const message = err instanceof Error ? err.message : 'Unknown push token acquisition error';
      this.lastErrorMessage = `Push token registration failed: ${message}`;
      return this.getStatus();
    }
  }

  /**
   * Subscribes a listener for notifications received while app is in foreground.
   * Returns a cleanup unsubscribe function.
   * Safe no-op on unsupported environments.
   */
  public addNotificationReceivedListener(listener: NotificationReceivedListener): () => void {
    const caps = getRuntimeCapabilities();
    if (caps.isAndroidExpoGo) {
      return () => {};
    }

    const mod = getNotificationsModule();
    if (!mod) {
      return () => {};
    }

    try {
      const subscription = mod.addNotificationReceivedListener(listener);
      this.activeReceivedSubscriptions.push(subscription);

      return () => {
        this.removeSubscription(subscription, this.activeReceivedSubscriptions);
      };
    } catch {
      return () => {};
    }
  }

  /**
   * Subscribes a listener for user interaction with a notification (tap/action).
   * Returns a cleanup unsubscribe function.
   * Safe no-op on unsupported environments.
   */
  public addNotificationResponseReceivedListener(
    listener: NotificationResponseListener
  ): () => void {
    const caps = getRuntimeCapabilities();
    if (caps.isAndroidExpoGo) {
      return () => {};
    }

    const mod = getNotificationsModule();
    if (!mod) {
      return () => {};
    }

    try {
      const subscription = mod.addNotificationResponseReceivedListener(listener);
      this.activeResponseSubscriptions.push(subscription);

      return () => {
        this.removeSubscription(subscription, this.activeResponseSubscriptions);
      };
    } catch {
      return () => {};
    }
  }

  /**
   * Removes all active notification listeners (useful for unmounting).
   */
  public removeListeners(): void {
    for (const sub of this.activeReceivedSubscriptions) {
      try {
        sub.remove();
      } catch {
        // Safe unsubscribe
      }
    }
    this.activeReceivedSubscriptions = [];

    for (const sub of this.activeResponseSubscriptions) {
      try {
        sub.remove();
      } catch {
        // Safe unsubscribe
      }
    }
    this.activeResponseSubscriptions = [];
  }

  /**
   * Clears the in-memory token cache to permit a full retry.
   */
  public clearRegistrationCache(): void {
    this.cachedPushToken = null;
    this.registrationState = 'not_requested';
    this.lastErrorMessage = null;
  }

  /**
   * Synchronizes the push token with the cloud backend (POST /api/v1/devices/register).
   *
   * Network resilience & privacy rules:
   * - Gracefully handles offline state and connection failures without crashing.
   * - Shows non-blocking popup/toast on error.
   * - Logs diagnostic details (operation, timestamp, exceptionType) with console.error.
   * - Never exposes API keys, push tokens, or credentials in error messages or logs.
   * - Preserves application state and allows idempotent retry.
   */
  public async syncDeviceToken(options: SyncDeviceTokenOptions = {}): Promise<DeviceSyncResult> {
    const shouldNotify = options.notifyOnError ?? true;
    const storage = getStorageModule();

    // 1. Resolve Push Token
    let pushToken = options.pushToken?.trim();
    if (!pushToken) {
      pushToken = this.cachedPushToken ?? undefined;
    }
    if (!pushToken && storage) {
      const stored = await storage.SecureCredentialStore.getItem(
        storage.STORAGE_KEYS.RECIPIENT_PUSH_TOKEN
      );
      pushToken = stored?.value?.trim() ?? undefined;
    }

    if (!pushToken) {
      return {
        success: false,
        error: 'No push token available to register. Acquire token first.',
      };
    }

    // 2. Check network connectivity using platform / custom APIs
    const isOnline = await isNetworkAvailable(options.checkConnectivity);
    if (!isOnline) {
      const exceptionType = 'NetworkOfflineError';
      logDeviceSyncError(exceptionType);
      if (shouldNotify) {
        displayDeviceSyncNotification(
          'Network Unavailable',
          'Internet connection is offline. Device registration will retry once connected.'
        );
      }
      return {
        success: false,
        error: 'Network unavailable. Internet connection is required to sync device.',
        isNetworkError: true,
        isOffline: true,
      };
    }

    // 3. Resolve Cloud URL
    const storedUrl = storage
      ? await storage.AppConfigStore.getItem(storage.CONFIG_KEYS.CLOUD_API_BASE_URL)
      : null;
    const rawUrl =
      options.cloudUrl ??
      options.baseUrl ??
      storedUrl ??
      envConfig.cloudApiBaseUrl;

    if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
      return {
        success: false,
        error: 'Cloud backend URL is not configured.',
      };
    }

    const validator = getValidateCloudUrl();
    const validation = validator
      ? validator(rawUrl)
      : {
          isValid: typeof rawUrl === 'string' && rawUrl.trim().length > 0,
          normalizedUrl: typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : null,
        };
    if (!validation.isValid || !validation.normalizedUrl) {
      return {
        success: false,
        error: validation.error ?? 'Invalid cloud backend URL.',
      };
    }
    const normalizedUrl = validation.normalizedUrl;

    // 4. Resolve Cloud API Key
    let apiKey = options.apiKey?.trim();
    if (!apiKey && storage) {
      const storedKey = await storage.SecureCredentialStore.getItem(
        storage.STORAGE_KEYS.CLOUD_API_KEY
      );
      apiKey = storedKey?.value?.trim() ?? undefined;
    }

    // 5. Resolve Device ID, Platform & Identity metadata
    const deviceId = await getOrGenerateDeviceId(options.deviceId);
    const platform = resolvePlatform(options.platform);

    let deviceName = options.deviceName?.trim();
    let publicKey = options.publicKey?.trim();

    if (!deviceName || !publicKey) {
      try {
        const identityMod = getIdentityModule();
        if (identityMod) {
          const identity = await identityMod.getDeviceIdentity();
          if (identity) {
            if (!deviceName && identity.deviceName) {
              deviceName = identity.deviceName;
            }
            if (!publicKey && identity.publicKey) {
              publicKey = identity.publicKey;
            }
          }
        }
      } catch {
        // Safe degradation: non-blocking if identity lookup fails
      }
    }

    const payload: DeviceRegistrationPayload = {
      device_id: deviceId,
      push_token: pushToken,
      platform,
      ...(deviceName ? { device_name: deviceName } : {}),
      ...(publicKey ? { public_key: publicKey } : {}),
    };

    const endpoint = `${normalizedUrl}/api/v1/devices/register`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
      headers['X-API-Key'] = apiKey;
    }

    const timeoutMs = options.timeoutMs ?? 10000;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const fetchImpl = options.customFetch ?? globalThis.fetch;

    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (response.ok) {
        const data = (await response.json().catch(() => ({}))) as Partial<DeviceRegistrationResponse>;
        return {
          success: true,
          deviceId: data.device_id || deviceId,
          registeredAt: data.registered_at,
          statusCode: response.status,
        };
      }

      // Handle HTTP error responses
      const exceptionType =
        response.status === 401
          ? 'HttpAuthenticationError'
          : response.status === 400 || response.status === 422
          ? 'HttpValidationError'
          : response.status >= 500
          ? 'HttpServerError'
          : 'HttpResponseError';

      logDeviceSyncError(exceptionType, response.status);

      const errorMessage =
        response.status === 401
          ? `Cloud rejected device registration (HTTP 401). Verify your API key.`
          : `Device registration returned HTTP ${response.status}.`;

      if (shouldNotify) {
        displayDeviceSyncNotification(
          'Registration Error',
          'Failed to sync device with cloud server. Please check your settings.'
        );
      }

      return {
        success: false,
        statusCode: response.status,
        error: errorMessage,
        isNetworkError: false,
      };
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      const isTimeout =
        err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'));
      const exceptionType = isTimeout
        ? 'TimeoutError'
        : err instanceof Error
        ? err.name || 'NetworkError'
        : 'NetworkError';

      logDeviceSyncError(exceptionType);

      const errorMessage = isTimeout
        ? `Device registration request timed out after ${timeoutMs / 1000} seconds.`
        : 'Network unavailable or failed to connect to cloud backend.';

      if (shouldNotify) {
        displayDeviceSyncNotification(
          'Connection Failed',
          'Could not reach cloud server. Device registration will retry when connected.'
        );
      }

      return {
        success: false,
        error: errorMessage,
        isNetworkError: true,
      };
    }
  }

  private removeSubscription(
    subscription: Notifications.EventSubscription,
    list: Notifications.EventSubscription[]
  ): void {
    try {
      subscription.remove();
    } catch {
      // Safe unsubscribe
    }
    const idx = list.indexOf(subscription);
    if (idx !== -1) {
      list.splice(idx, 1);
    }
  }
}

export const notificationService = NotificationService.getInstance();
export const syncDeviceToken = (options?: SyncDeviceTokenOptions) =>
  notificationService.syncDeviceToken(options);

