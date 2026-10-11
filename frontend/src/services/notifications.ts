import type * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { getRuntimeCapabilities } from '../config/capabilities';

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
