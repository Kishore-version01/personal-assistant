import { Platform } from 'react-native';
import * as Device from 'expo-device';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { isRunningInExpoGo } from 'expo';
import { getEnvConfig } from './env';

export interface RuntimeCapabilities {
  isAndroid: boolean;
  isIos: boolean;
  isWeb: boolean;
  isPhysicalDevice: boolean;
  isExpoGo: boolean;
  isAndroidExpoGo: boolean;
  isIosExpoGo: boolean;
  isCustomDevBuild: boolean;
  hasEasProjectConfig: boolean;
  easProjectId: string | null;
  supportsRemotePush: boolean;
  unsupportedReason?: string;
  supportsLocalNotifications: boolean;
  localNotificationsUnsupportedReason?: string;
}

/**
 * Evaluates the runtime environment and native push notification capabilities.
 *
 * CRITICAL SDK 53+ HOTFIX NOTE:
 * Remote push notification support was removed from Expo Go on Android in SDK 53.
 * Invoking or importing remote push token APIs on Android Expo Go triggers an error.
 * Local notifications, however, remain fully supported in Expo Go on Android.
 *
 * This function detects Android Expo Go BEFORE any push notification module is accessed,
 * guaranteeing safe degradation without crashing the application.
 */
export function getRuntimeCapabilities(): RuntimeCapabilities {
  const isAndroid = Platform.OS === 'android';
  const isIos = Platform.OS === 'ios';
  const isWeb = Platform.OS === 'web';
  const isPhysicalDevice = Boolean(Device.isDevice);

  // Detect Expo Go via multiple supported mechanisms
  const expoGoViaFn = typeof isRunningInExpoGo === 'function' ? isRunningInExpoGo() : false;
  const expoGoViaAppOwnership = Constants.appOwnership === 'expo';
  const expoGoViaExecEnv =
    Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
  const expoGoViaVersion = Boolean((Constants as any)?.expoVersion);

  const isExpoGo = Boolean(
    expoGoViaFn || expoGoViaAppOwnership || expoGoViaExecEnv || expoGoViaVersion
  );

  const isAndroidExpoGo = isAndroid && isExpoGo;
  const isIosExpoGo = isIos && isExpoGo;
  const isCustomDevBuild = (isAndroid || isIos) && !isExpoGo;

  const { easProjectId } = getEnvConfig();
  const hasEasProjectConfig = Boolean(easProjectId && easProjectId.trim().length > 0);

  let supportsRemotePush = false;
  let unsupportedReason: string | undefined;

  if (isWeb) {
    supportsRemotePush = false;
    unsupportedReason = 'Web platform does not support native mobile push notifications.';
  } else if (isAndroidExpoGo) {
    supportsRemotePush = false;
    unsupportedReason =
      'Remote push notifications are not supported in Expo Go on Android (SDK 53+). A development build is required.';
  } else if (!isPhysicalDevice) {
    supportsRemotePush = false;
    unsupportedReason = 'Push notifications require a physical device; simulator/emulator detected.';
  } else if (!hasEasProjectConfig) {
    supportsRemotePush = false;
    unsupportedReason =
      'EAS project ID is not configured. Set extra.eas.projectId in app.json or EXPO_PUBLIC_EAS_PROJECT_ID.';
  } else {
    supportsRemotePush = true;
  }

  let supportsLocalNotifications = true;
  let localNotificationsUnsupportedReason: string | undefined;

  if (isWeb) {
    supportsLocalNotifications = false;
    localNotificationsUnsupportedReason =
      'Web platform does not support native mobile OS scheduled notifications.';
  } else {
    // Both iOS and Android support local OS scheduled notifications in Expo Go and custom dev builds
    supportsLocalNotifications = true;
  }

  return {
    isAndroid,
    isIos,
    isWeb,
    isPhysicalDevice,
    isExpoGo,
    isAndroidExpoGo,
    isIosExpoGo,
    isCustomDevBuild,
    hasEasProjectConfig,
    easProjectId,
    supportsRemotePush,
    unsupportedReason,
    supportsLocalNotifications,
    localNotificationsUnsupportedReason,
  };
}
