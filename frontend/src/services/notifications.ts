import type * as Notifications from 'expo-notifications';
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

/**
 * Lazily loads the expo-notifications module only when remote push is supported.
 *
 * CRITICAL SDK 53+ HOTFIX:
 * Top-level import of 'expo-notifications' on Android Expo Go unconditionally executes
 * DevicePushTokenAutoRegistration.fx which calls addPushTokenListener() and throws
 * a fatal runtime error.
 *
 * Guarding through getNotificationsModule() guarantees expo-notifications is NEVER
 * evaluated on Android Expo Go.
 */
export function getNotificationsModule(): NotificationsModule | null {
  const caps = getRuntimeCapabilities();
  if (caps.isAndroidExpoGo) {
    return null;
  }

  if (!cachedNotificationsModule) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      cachedNotificationsModule = require('expo-notifications') as NotificationsModule;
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
