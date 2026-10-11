import * as Notifications from 'expo-notifications';
import {
  NotificationService,
  getNotificationsModule,
  _resetNotificationsModuleCache,
  _setCustomSubmoduleLoaderForTesting,
} from '../services/notifications';
import * as envModule from '../config/env';

// Mutable mock state
let mockIsDevice = true;
let mockPlatformOS = 'ios';
let mockAppOwnership = 'standalone';
let mockIsRunningInExpoGo = false;

// Mocks
jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    select: jest.fn((obj: Record<string, unknown>) => obj[mockPlatformOS]),
  },
}));

jest.mock('expo', () => ({
  isRunningInExpoGo: () => mockIsRunningInExpoGo,
}));

jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  setNotificationChannelAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(),
  addNotificationReceivedListener: jest.fn(),
  addNotificationResponseReceivedListener: jest.fn(),
  AndroidImportance: {
    MAX: 5,
  },
  PermissionStatus: {
    GRANTED: 'granted',
    DENIED: 'denied',
    UNDETERMINED: 'undetermined',
  },
}));

jest.mock('expo-device', () => ({
  get isDevice() {
    return mockIsDevice;
  },
}));

jest.mock('expo-constants', () => ({
  get appOwnership() {
    return mockAppOwnership;
  },
  ExecutionEnvironment: {
    StoreClient: 'storeClient',
    Standalone: 'standalone',
  },
  get executionEnvironment() {
    return mockAppOwnership === 'expo' ? 'storeClient' : 'standalone';
  },
  expoConfig: {
    extra: {
      eas: {
        projectId: 'test-eas-project-id-12345',
      },
    },
  },
}));

describe('NotificationService (Mocked Native API)', () => {
  let service: NotificationService;
  const mockedNotifications = jest.mocked(Notifications);

  beforeEach(() => {
    jest.clearAllMocks();
    _resetNotificationsModuleCache();

    // Default healthy dev-build mock states
    mockIsDevice = true;
    mockPlatformOS = 'ios';
    mockAppOwnership = 'standalone';
    mockIsRunningInExpoGo = false;

    service = NotificationService.getInstance();
    service.clearRegistrationCache();
    service.removeListeners();

    jest.spyOn(envModule, 'getEnvConfig').mockReturnValue({
      cloudApiBaseUrl: 'http://localhost:8000',
      easProjectId: 'test-eas-project-id-12345',
      environment: 'test',
    });
  });

  describe('Hotfix Safeguards: Android Expo Go', () => {
    beforeEach(() => {
      mockIsDevice = true;
      mockPlatformOS = 'android';
      mockAppOwnership = 'expo';
      mockIsRunningInExpoGo = true;
    });

    it('does not call getExpoPushTokenAsync when running on Android Expo Go', async () => {
      const result = await service.registerForPushNotifications();

      expect(result.state).toBe('unsupported_environment');
      expect(result.token).toBeNull();
      expect(result.error).toContain(
        'Remote push notifications are not supported in Expo Go on Android (SDK 53+)'
      );
      expect(mockedNotifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    });

    it('does not invoke setNotificationHandler on Android Expo Go', () => {
      service.configureForegroundPresentation();
      expect(mockedNotifications.setNotificationHandler).not.toHaveBeenCalled();
    });

    it('does not call getPermissionsAsync or requestPermissionsAsync on Android Expo Go', async () => {
      const granted = await service.checkPermissions();
      expect(granted).toBe(false);
      expect(mockedNotifications.getPermissionsAsync).not.toHaveBeenCalled();
      expect(mockedNotifications.requestPermissionsAsync).not.toHaveBeenCalled();
    });

    it('does not wire native notification listeners on Android Expo Go', () => {
      const mockCallback = jest.fn();
      const unsubscribe = service.addNotificationReceivedListener(mockCallback);

      expect(mockedNotifications.addNotificationReceivedListener).not.toHaveBeenCalled();
      // Unsubscribe callback is safe no-op
      expect(() => unsubscribe()).not.toThrow();
    });

    it('allows initial application UI initialization without throwing runtime exceptions', () => {
      expect(() => {
        service.configureForegroundPresentation();
        service.getStatus();
      }).not.toThrow();
      expect(service.getStatus().state).toBe('not_requested');
      expect(service.getStatus().token).toBeNull();
    });
  });

  describe('Development Build: Full Remote Push Capability', () => {
    beforeEach(() => {
      mockIsDevice = true;
      mockPlatformOS = 'android';
      mockAppOwnership = 'standalone'; // Custom dev build on Android
      mockIsRunningInExpoGo = false;
    });

    it('successfully acquires and caches push token in a custom development build', async () => {
      mockedNotifications.getPermissionsAsync.mockResolvedValueOnce({
        status: Notifications.PermissionStatus.GRANTED,
        granted: true,
        canAskAgain: true,
        expires: 'never',
      });
      mockedNotifications.getExpoPushTokenAsync.mockResolvedValueOnce({
        data: 'ExponentPushToken[dev_build_token_456]',
        type: 'expo',
      });

      const result = await service.registerForPushNotifications();

      expect(result.state).toBe('registered');
      expect(result.token).toBe('ExponentPushToken[dev_build_token_456]');
      expect(result.isSimulated).toBe(false);
      expect(mockedNotifications.getExpoPushTokenAsync).toHaveBeenCalledWith({
        projectId: 'test-eas-project-id-12345',
      });
      expect(mockedNotifications.setNotificationChannelAsync).toHaveBeenCalledWith(
        'default',
        expect.objectContaining({ name: 'Personal Assistant Alerts' })
      );

      // Check idempotent caching
      const cached = await service.registerForPushNotifications();
      expect(cached.token).toBe('ExponentPushToken[dev_build_token_456]');
      expect(mockedNotifications.getExpoPushTokenAsync).toHaveBeenCalledTimes(1);
    });

    it('requests permissions when undetermined and acquires token', async () => {
      mockedNotifications.getPermissionsAsync.mockResolvedValueOnce({
        status: Notifications.PermissionStatus.UNDETERMINED,
        granted: false,
        canAskAgain: true,
        expires: 'never',
      });
      mockedNotifications.requestPermissionsAsync.mockResolvedValueOnce({
        status: Notifications.PermissionStatus.GRANTED,
        granted: true,
        canAskAgain: true,
        expires: 'never',
      });
      mockedNotifications.getExpoPushTokenAsync.mockResolvedValueOnce({
        data: 'ExponentPushToken[granted_token_789]',
        type: 'expo',
      });

      const result = await service.registerForPushNotifications();

      expect(result.state).toBe('registered');
      expect(result.token).toBe('ExponentPushToken[granted_token_789]');
      expect(mockedNotifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    });

    it('handles permission denial gracefully without acquiring token', async () => {
      mockedNotifications.getPermissionsAsync.mockResolvedValueOnce({
        status: Notifications.PermissionStatus.UNDETERMINED,
        granted: false,
        canAskAgain: true,
        expires: 'never',
      });
      mockedNotifications.requestPermissionsAsync.mockResolvedValueOnce({
        status: Notifications.PermissionStatus.DENIED,
        granted: false,
        canAskAgain: false,
        expires: 'never',
      });

      const result = await service.registerForPushNotifications();

      expect(result.state).toBe('permission_denied');
      expect(result.token).toBeNull();
      expect(mockedNotifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    });

    it('handles native token acquisition failure with registration_failed and allows retry', async () => {
      mockedNotifications.getPermissionsAsync.mockResolvedValueOnce({
        status: Notifications.PermissionStatus.GRANTED,
        granted: true,
        canAskAgain: true,
        expires: 'never',
      });
      mockedNotifications.getExpoPushTokenAsync.mockRejectedValueOnce(
        new Error('Network request failed contacting Expo servers')
      );

      const failResult = await service.registerForPushNotifications();
      expect(failResult.state).toBe('registration_failed');
      expect(failResult.token).toBeNull();

      // Retry
      service.clearRegistrationCache();
      mockedNotifications.getPermissionsAsync.mockResolvedValueOnce({
        status: Notifications.PermissionStatus.GRANTED,
        granted: true,
        canAskAgain: true,
        expires: 'never',
      });
      mockedNotifications.getExpoPushTokenAsync.mockResolvedValueOnce({
        data: 'ExponentPushToken[retry_token_999]',
        type: 'expo',
      });

      const retryResult = await service.registerForPushNotifications();
      expect(retryResult.state).toBe('registered');
      expect(retryResult.token).toBe('ExponentPushToken[retry_token_999]');
    });

    it('registers and cleans up listeners in development build', () => {
      const mockRemove = jest.fn();
      mockedNotifications.addNotificationReceivedListener.mockReturnValueOnce({
        remove: mockRemove,
      } as unknown as Notifications.EventSubscription);

      const unsubscribe = service.addNotificationReceivedListener(jest.fn());
      expect(mockedNotifications.addNotificationReceivedListener).toHaveBeenCalledTimes(1);

      unsubscribe();
      expect(mockRemove).toHaveBeenCalledTimes(1);
    });
  });

  describe('Non-Device & Configuration Fallbacks', () => {
    it('returns unsupported_environment when running on non-device / simulator', async () => {
      mockIsDevice = false;

      const result = await service.registerForPushNotifications();

      expect(result.state).toBe('unsupported_environment');
      expect(result.token).toBeNull();
      expect(result.error).toContain('Push notifications require a physical device');
      expect(mockedNotifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    });

    it('returns configuration_missing when EAS project ID is absent', async () => {
      mockIsDevice = true;
      jest.spyOn(envModule, 'getEnvConfig').mockReturnValueOnce({
        cloudApiBaseUrl: 'http://localhost:8000',
        easProjectId: null,
        environment: 'test',
      });

      const result = await service.registerForPushNotifications();

      expect(result.state).toBe('configuration_missing');
      expect(result.token).toBeNull();
      expect(result.error).toContain('EAS project ID is not configured');
      expect(mockedNotifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    });
  });

  describe('Selective Submodule Loader (Android Expo Go)', () => {
    beforeEach(() => {
      _resetNotificationsModuleCache();
      mockIsDevice = true;
      mockPlatformOS = 'android';
      mockAppOwnership = 'expo';
      mockIsRunningInExpoGo = true;
    });

    afterEach(() => {
      _resetNotificationsModuleCache();
      mockPlatformOS = 'ios';
      mockIsRunningInExpoGo = false;
    });

    it('uses the selective loader in Android Expo Go without evaluating root package', () => {
      const mockSelectiveModule = {
        getPermissionsAsync: jest.fn(),
        requestPermissionsAsync: jest.fn(),
        scheduleNotificationAsync: jest.fn(),
        cancelScheduledNotificationAsync: jest.fn(),
        getAllScheduledNotificationsAsync: jest.fn(),
        setNotificationChannelAsync: jest.fn(),
        AndroidImportance: { MAX: 5 },
      };

      const loaderSpy = jest.fn(() => mockSelectiveModule as any);
      _setCustomSubmoduleLoaderForTesting(loaderSpy);

      const mod = getNotificationsModule();
      expect(loaderSpy).toHaveBeenCalledTimes(1);
      expect(mod).toBe(mockSelectiveModule);
      expect(mod?.scheduleNotificationAsync).toBeDefined();
    });

    it('handles submodule loader failure cleanly and returns null without unhandled exceptions', () => {
      _setCustomSubmoduleLoaderForTesting(() => null);

      const mod = getNotificationsModule();
      expect(mod).toBeNull();
    });

    it('preserves root package loading in non-Android Expo Go environments', () => {
      mockPlatformOS = 'ios';
      mockIsRunningInExpoGo = false;

      const loaderSpy = jest.fn();
      _setCustomSubmoduleLoaderForTesting(loaderSpy);

      const mod = getNotificationsModule();
      // Selective loader should NOT be called for standalone or iOS dev build
      expect(loaderSpy).not.toHaveBeenCalled();
      expect(mod).toBeDefined();
    });
  });
});
