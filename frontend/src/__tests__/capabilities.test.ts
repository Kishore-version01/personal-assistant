import { getRuntimeCapabilities } from '../config/capabilities';
import * as envModule from '../config/env';

// Mutable mock state
let mockIsDevice = true;
let mockPlatformOS = 'ios';
let mockAppOwnership: string | null = 'standalone';
let mockIsRunningInExpoGo = false;

jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
  },
}));

jest.mock('expo-device', () => ({
  get isDevice() {
    return mockIsDevice;
  },
}));

jest.mock('expo', () => ({
  isRunningInExpoGo: () => mockIsRunningInExpoGo,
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
}));

describe('Runtime Capabilities Detection (capabilities.ts)', () => {
  beforeEach(() => {
    mockIsDevice = true;
    mockPlatformOS = 'android';
    mockAppOwnership = 'standalone';
    mockIsRunningInExpoGo = false;

    jest.spyOn(envModule, 'getEnvConfig').mockReturnValue({
      cloudApiBaseUrl: 'http://localhost:8000',
      easProjectId: 'test-eas-project-id-12345',
      environment: 'test',
    });
  });

  it('detects Android Expo Go, keeps local notifications enabled, but disables remote push', () => {
    mockPlatformOS = 'android';
    mockAppOwnership = 'expo';
    mockIsRunningInExpoGo = true;

    const caps = getRuntimeCapabilities();

    expect(caps.isAndroid).toBe(true);
    expect(caps.isExpoGo).toBe(true);
    expect(caps.isAndroidExpoGo).toBe(true);
    expect(caps.isCustomDevBuild).toBe(false);

    // Local notifications are supported in Expo Go on Android
    expect(caps.supportsLocalNotifications).toBe(true);
    expect(caps.localNotificationsUnsupportedReason).toBeUndefined();

    // Remote push notifications remain strictly unsupported in Expo Go on Android (SDK 53+)
    expect(caps.supportsRemotePush).toBe(false);
    expect(caps.unsupportedReason).toContain(
      'Remote push notifications are not supported in Expo Go on Android (SDK 53+)'
    );
  });

  it('detects Android custom development build with physical device and EAS project ID as supported for both', () => {
    mockPlatformOS = 'android';
    mockAppOwnership = 'standalone';
    mockIsRunningInExpoGo = false;
    mockIsDevice = true;

    const caps = getRuntimeCapabilities();

    expect(caps.isAndroid).toBe(true);
    expect(caps.isExpoGo).toBe(false);
    expect(caps.isAndroidExpoGo).toBe(false);
    expect(caps.isCustomDevBuild).toBe(true);
    expect(caps.supportsLocalNotifications).toBe(true);
    expect(caps.supportsRemotePush).toBe(true);
    expect(caps.unsupportedReason).toBeUndefined();
  });

  it('detects iOS custom development build as supported', () => {
    mockPlatformOS = 'ios';
    mockAppOwnership = 'standalone';
    mockIsRunningInExpoGo = false;
    mockIsDevice = true;

    const caps = getRuntimeCapabilities();

    expect(caps.isIos).toBe(true);
    expect(caps.isExpoGo).toBe(false);
    expect(caps.isCustomDevBuild).toBe(true);
    expect(caps.supportsLocalNotifications).toBe(true);
    expect(caps.supportsRemotePush).toBe(true);
  });

  it('detects simulator/emulator and disables remote push', () => {
    mockIsDevice = false;

    const caps = getRuntimeCapabilities();

    expect(caps.isPhysicalDevice).toBe(false);
    expect(caps.supportsLocalNotifications).toBe(true);
    expect(caps.supportsRemotePush).toBe(false);
    expect(caps.unsupportedReason).toContain('Push notifications require a physical device');
  });

  it('detects missing EAS project ID and reports configuration_missing condition', () => {
    jest.spyOn(envModule, 'getEnvConfig').mockReturnValueOnce({
      cloudApiBaseUrl: 'http://localhost:8000',
      easProjectId: null,
      environment: 'test',
    });

    const caps = getRuntimeCapabilities();

    expect(caps.hasEasProjectConfig).toBe(false);
    expect(caps.supportsLocalNotifications).toBe(true);
    expect(caps.supportsRemotePush).toBe(false);
    expect(caps.unsupportedReason).toContain('EAS project ID is not configured');
  });

  it('detects web environment and disables native push and local notifications', () => {
    mockPlatformOS = 'web';

    const caps = getRuntimeCapabilities();

    expect(caps.isWeb).toBe(true);
    expect(caps.supportsLocalNotifications).toBe(false);
    expect(caps.localNotificationsUnsupportedReason).toContain(
      'Web platform does not support native mobile OS scheduled notifications'
    );
    expect(caps.supportsRemotePush).toBe(false);
    expect(caps.unsupportedReason).toContain('Web platform does not support native mobile push');
  });
});
