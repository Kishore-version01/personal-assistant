import React, { useEffect, useState, useCallback } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  SecureCredentialStore,
  AppConfigStore,
  STORAGE_KEYS,
  CONFIG_KEYS,
} from '../config/storage';
import { envConfig } from '../config/env';
import { getRuntimeCapabilities } from '../config/capabilities';
import {
  notificationService,
  NotificationRegistrationResult,
} from '../services/notifications';
import {
  validateCloudUrl,
  testGeminiConnection,
  testCloudConnection,
  ConnectionTestResult,
} from '../services/connection';
import { privacyPolicyService } from '../services/privacyPolicy';
import { ttsService } from '../services/ttsService';
import { voiceService } from '../services/voiceService';
import {
  getUserProfile,
  getDeviceIdentity,
  saveUserProfile,
  clearUserProfile,
  clearDeviceIdentity,
  setOnboardingComplete,
  UserProfile,
  DeviceIdentity,
} from '../services/identityService';
import { pairingService, LinkedDevice } from '../services/pairingService';
import { calendarService, CalendarPermissionStatus } from '../services/calendarService';

interface SettingsScreenProps {
  onBack: () => void;
  onOpenPairing?: () => void;
}

function formatFingerprint(key?: string): string {
  if (!key || key.length < 16) return key || 'Not Registered';
  return `${key.slice(0, 8)}...${key.slice(-8)}`;
}

export function SettingsScreen({ onBack, onOpenPairing }: SettingsScreenProps) {
  // --- Section 0: Identity & Device State ---
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [deviceIdentity, setDeviceIdentity] = useState<DeviceIdentity | null>(null);
  const [isEditingProfile, setIsEditingProfile] = useState(false);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  // Companion Device Linking State (Signal / QR Model)
  const [linkedDevices, setLinkedDevices] = useState<LinkedDevice[]>([]);
  const [isLoadingDevices, setIsLoadingDevices] = useState(false);
  const [isLinkingDevice, setIsLinkingDevice] = useState(false);
  const [pairingCodeInput, setPairingCodeInput] = useState('');
  const [isApprovingPairing, setIsApprovingPairing] = useState(false);
  const [pairingStatusMessage, setPairingStatusMessage] = useState<{ text: string; isError?: boolean } | null>(null);
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null);

  // --- Section A: Gemini API State ---
  const [geminiKeyInput, setGeminiKeyInput] = useState('');
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [isGeminiConfigured, setIsGeminiConfigured] = useState(false);
  const [geminiTesting, setGeminiTesting] = useState(false);
  const [geminiTestResult, setGeminiTestResult] = useState<ConnectionTestResult | null>(null);

  // --- Section B: Cloud Backend State ---
  const [cloudUrlInput, setCloudUrlInput] = useState('');
  const [cloudKeyInput, setCloudKeyInput] = useState('');
  const [showCloudKey, setShowCloudKey] = useState(false);
  const [isCloudKeyConfigured, setIsCloudKeyConfigured] = useState(false);
  const [cloudTesting, setCloudTesting] = useState(false);
  const [cloudTestResult, setCloudTestResult] = useState<ConnectionTestResult | null>(null);
  const [cloudSaveStatus, setCloudSaveStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [cloudUrlWarning, setCloudUrlWarning] = useState<string | null>(null);
  const [cloudUrlError, setCloudUrlError] = useState<string | null>(null);
  const [showCustomServerConfig, setShowCustomServerConfig] = useState(false);

  // --- Section C: Notification State ---
  const [notificationStatus, setNotificationStatus] = useState<NotificationRegistrationResult>(() =>
    notificationService.getStatus()
  );
  const [isRegisteringPush, setIsRegisteringPush] = useState(false);

  // --- Section D: Privacy State ---
  const [strictPrivacyMode, setStrictPrivacyMode] = useState(true);
  const [isTogglingPrivacy, setIsTogglingPrivacy] = useState(false);

  // --- Section E: Device Calendar State ---
  const [calendarPermStatus, setCalendarPermStatus] =
    useState<CalendarPermissionStatus>('undetermined');
  const [calendarSyncEnabled, setCalendarSyncEnabled] = useState(false);
  const [calendarExportEnabled, setCalendarExportEnabled] = useState(false);
  const [isRequestingCalendarPerm, setIsRequestingCalendarPerm] = useState(false);

  // --- Section F: Voice & TTS State ---
  const [autoSpeakEnabled, setAutoSpeakEnabled] = useState(false);
  const [isTogglingAutoSpeak, setIsTogglingAutoSpeak] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState<boolean>(
    () => voiceService.getState().isAvailable
  );

  // General feedback
  const [statusMessage, setStatusMessage] = useState<{ text: string; isError?: boolean } | null>(
    null
  );

  // Load existing credential statuses and stored non-secret config
  const loadConfigurationStatus = useCallback(async () => {
    // 0. Load User Profile and Device Identity
    try {
      const profile = await getUserProfile();
      setUserProfile(profile);
      if (profile?.displayName) {
        setEditDisplayName(profile.displayName);
      }
      const identity = await getDeviceIdentity();
      setDeviceIdentity(identity);
      if (identity?.role === 'primary') {
        try {
          const devices = await pairingService.listLinkedDevices();
          setLinkedDevices(devices);
        } catch {
          // Graceful fallback
        }
      }
    } catch {
      // Ignore identity fetch errors in settings
    }

    // 1. Check Gemini key presence (do NOT read the key into visible state)
    const geminiResult = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);
    setIsGeminiConfigured(Boolean(geminiResult.value && geminiResult.value.trim().length > 0));

    // 2. Check Cloud API key presence
    const cloudKeyResult = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
    setIsCloudKeyConfigured(Boolean(cloudKeyResult.value && cloudKeyResult.value.trim().length > 0));

    // 3. Load saved Cloud API URL
    const savedUrl = await AppConfigStore.getItem(CONFIG_KEYS.CLOUD_API_BASE_URL);
    const initialUrl = savedUrl || envConfig.cloudApiBaseUrl || '';
    setCloudUrlInput(initialUrl);

    if (initialUrl) {
      const validation = validateCloudUrl(initialUrl);
      setCloudUrlWarning(validation.warning ?? null);
      setCloudUrlError(validation.error ?? null);
    }

    // 4. Load Strict Privacy Mode setting (defaults to ON)
    const isStrict = await privacyPolicyService.isStrictPrivacyModeEnabled();
    setStrictPrivacyMode(isStrict);

    // 5. Load Device Calendar permission & preferences
    try {
      const calPerm = await calendarService.getPermissionStatus();
      setCalendarPermStatus(calPerm.status);
    } catch {
      setCalendarPermStatus('unavailable');
    }
    const calSync = await AppConfigStore.getItem(CONFIG_KEYS.CALENDAR_SYNC_ENABLED);
    setCalendarSyncEnabled(calSync === 'true');
    const calExport = await AppConfigStore.getItem(CONFIG_KEYS.CALENDAR_EXPORT_ENABLED);
    setCalendarExportEnabled(calExport === 'true');

    // 6. Load Voice & TTS settings
    const autoSpeak = await ttsService.isAutoSpeakEnabled();
    setAutoSpeakEnabled(autoSpeak);
    setVoiceAvailable(voiceService.getState().isAvailable);
  }, []);

  useEffect(() => {
    loadConfigurationStatus();
  }, [loadConfigurationStatus]);

  // Handle Profile Update
  const handleSaveProfile = async () => {
    const trimmed = editDisplayName.trim();
    if (!trimmed) {
      setStatusMessage({ text: 'Display name cannot be empty.', isError: true });
      return;
    }
    setIsSavingProfile(true);
    try {
      const updated = await saveUserProfile({ displayName: trimmed });
      setUserProfile(updated);
      setIsEditingProfile(false);
      setStatusMessage({ text: 'Display name updated successfully.' });
    } catch {
      setStatusMessage({ text: 'Failed to update display name.', isError: true });
    } finally {
      setIsSavingProfile(false);
    }
  };

  // Handle Identity Reset
  const handleResetIdentity = async () => {
    setIsResetting(true);
    try {
      await clearUserProfile();
      await clearDeviceIdentity();
      await setOnboardingComplete(false);
      setStatusMessage({ text: 'Identity and keys reset. Restart the app to re-run onboarding.' });
      onBack();
    } catch {
      setStatusMessage({ text: 'Failed to reset device identity.', isError: true });
    } finally {
      setIsResetting(false);
    }
  };

  // --- Companion Device Pairing Handlers ---
  const refreshLinkedDevices = async () => {
    setIsLoadingDevices(true);
    try {
      const devices = await pairingService.listLinkedDevices();
      setLinkedDevices(devices);
    } catch {
      // Graceful fallback
    } finally {
      setIsLoadingDevices(false);
    }
  };

  const handleApprovePairing = async () => {
    const code = pairingCodeInput.trim().toUpperCase();
    if (!code) {
      setPairingStatusMessage({ text: 'Please enter the pairing code from your computer (e.g. PA-A1B2)', isError: true });
      return;
    }
    setIsApprovingPairing(true);
    setPairingStatusMessage(null);
    try {
      const res = await pairingService.claimAndApprovePairing(code);
      if (!res.success) {
        setPairingStatusMessage({ text: res.error || 'Failed to authorize companion device.', isError: true });
      } else {
        setPairingStatusMessage({ text: `Successfully linked ${res.secondaryDeviceName || 'Companion Device'}!` });
        setPairingCodeInput('');
        setIsLinkingDevice(false);
        await refreshLinkedDevices();
      }
    } catch (err) {
      setPairingStatusMessage({
        text: err instanceof Error ? err.message : 'Error authorizing pairing session.',
        isError: true,
      });
    } finally {
      setIsApprovingPairing(false);
    }
  };

  const handleRevokeDevice = async (secondaryDeviceId: string) => {
    setRevokingDeviceId(secondaryDeviceId);
    try {
      const ok = await pairingService.revokeLinkedDevice(secondaryDeviceId);
      if (ok) {
        setStatusMessage({ text: 'Companion device revoked successfully.' });
        await refreshLinkedDevices();
      } else {
        setStatusMessage({ text: 'Failed to revoke companion device.', isError: true });
      }
    } catch {
      setStatusMessage({ text: 'Error revoking companion device.', isError: true });
    } finally {
      setRevokingDeviceId(null);
    }
  };

  // Handle URL text changes
  const handleUrlChange = (text: string) => {
    setCloudUrlInput(text);
    if (text.trim().length > 0) {
      const validation = validateCloudUrl(text);
      setCloudUrlWarning(validation.warning ?? null);
      setCloudUrlError(validation.error ?? null);
    } else {
      setCloudUrlWarning(null);
      setCloudUrlError(null);
    }
  };

  // --- Gemini Actions ---
  const handleSaveGeminiKey = async () => {
    const trimmed = geminiKeyInput.trim();
    if (!trimmed) {
      setStatusMessage({ text: 'Please enter a Gemini API key before saving.', isError: true });
      return;
    }

    const result = await SecureCredentialStore.setItem(STORAGE_KEYS.GEMINI_API_KEY, trimmed);
    if (result.success) {
      setIsGeminiConfigured(true);
      setGeminiKeyInput(''); // Always clear visible secret input after saving
      setStatusMessage({ text: 'Gemini API key saved securely.' });
      setGeminiTestResult(null);
    } else {
      setStatusMessage({ text: result.error ?? 'Failed to save Gemini key.', isError: true });
    }
  };

  const handleClearGeminiKey = async () => {
    const result = await SecureCredentialStore.deleteItem(STORAGE_KEYS.GEMINI_API_KEY);
    if (result.success) {
      setIsGeminiConfigured(false);
      setGeminiKeyInput('');
      setGeminiTestResult(null);
      setStatusMessage({ text: 'Gemini API key cleared from secure storage.' });
    } else {
      setStatusMessage({ text: result.error ?? 'Failed to clear Gemini key.', isError: true });
    }
  };

  const handleTestGemini = async () => {
    setGeminiTesting(true);
    setGeminiTestResult(null);
    try {
      // Use currently entered key if present, otherwise stored key
      const keyToTest = geminiKeyInput.trim() || undefined;
      const res = await testGeminiConnection(keyToTest);
      setGeminiTestResult(res);
    } finally {
      setGeminiTesting(false);
    }
  };

  // --- Cloud Actions ---
  const handleSaveCloudConfig = async () => {
    setCloudSaveStatus(null);
    const trimmedUrl = cloudUrlInput.trim();
    if (!trimmedUrl) {
      const msg = 'Please provide a Cloud Base URL.';
      setCloudSaveStatus({ text: msg, isError: true });
      setStatusMessage({ text: msg, isError: true });
      return;
    }

    const validation = validateCloudUrl(trimmedUrl);
    if (!validation.isValid || !validation.normalizedUrl) {
      const msg = validation.error ?? 'Invalid cloud URL.';
      setCloudSaveStatus({ text: msg, isError: true });
      setStatusMessage({ text: msg, isError: true });
      return;
    }

    // Save non-secret URL to AppConfigStore
    await AppConfigStore.setItem(CONFIG_KEYS.CLOUD_API_BASE_URL, validation.normalizedUrl);

    // Save cloud API key if entered
    if (cloudKeyInput.trim().length > 0) {
      const keyRes = await SecureCredentialStore.setItem(
        STORAGE_KEYS.CLOUD_API_KEY,
        cloudKeyInput.trim()
      );
      if (!keyRes.success) {
        const msg = keyRes.error ?? 'Failed to save Cloud API key.';
        setCloudSaveStatus({ text: msg, isError: true });
        setStatusMessage({ text: msg, isError: true });
        return;
      }
      setIsCloudKeyConfigured(true);
      setCloudKeyInput(''); // Clear visible secret input
    }

    setCloudUrlInput(validation.normalizedUrl);
    const successMsg = '✓ Cloud server configuration saved successfully.';
    setCloudSaveStatus({ text: successMsg });
    setStatusMessage({ text: successMsg });
    setCloudTestResult(null);
  };

  const handleClearCloudKey = async () => {
    const result = await SecureCredentialStore.deleteItem(STORAGE_KEYS.CLOUD_API_KEY);
    if (result.success) {
      setIsCloudKeyConfigured(false);
      setCloudKeyInput('');
      setCloudTestResult(null);
      setStatusMessage({ text: 'Cloud API key cleared from secure storage.' });
    } else {
      setStatusMessage({ text: result.error ?? 'Failed to clear Cloud API key.', isError: true });
    }
  };

  const handleTestCloud = async () => {
    setCloudTesting(true);
    setCloudTestResult(null);
    try {
      const keyToTest = cloudKeyInput.trim() || undefined;
      const res = await testCloudConnection(cloudUrlInput, keyToTest);
      setCloudTestResult(res);
    } finally {
      setCloudTesting(false);
    }
  };

  // --- Notification Actions ---
  const handleRegisterPush = async () => {
    setIsRegisteringPush(true);
    try {
      const res = await notificationService.registerForPushNotifications();
      setNotificationStatus(res);
    } finally {
      setIsRegisteringPush(false);
    }
  };

  const caps = getRuntimeCapabilities();

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.container}>
        {/* Navigation Header */}
        <View style={styles.navBar}>
          <TouchableOpacity style={styles.backButton} onPress={onBack}>
            <Text style={styles.backButtonText}>← Back</Text>
          </TouchableOpacity>
          <Text style={styles.navTitle}>Settings</Text>
          <View style={{ width: 60 }} />
        </View>

        {/* Global Feedback Banner */}
        {statusMessage && (
          <View
            style={[
              styles.feedbackBox,
              statusMessage.isError ? styles.feedbackBoxError : styles.feedbackBoxSuccess,
            ]}
          >
            <Text
              style={[
                styles.feedbackText,
                statusMessage.isError ? styles.feedbackTextError : styles.feedbackTextSuccess,
              ]}
            >
              {statusMessage.text}
            </Text>
          </View>
        )}

        {/* SECTION 0: This Device & Profile */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.sectionTitle}>0. Device & User Identity</Text>
            <View style={[styles.badge, { backgroundColor: '#DCFCE7' }]}>
              <Text style={[styles.badgeText, { color: '#15803D' }]}>
                {deviceIdentity?.role === 'primary' ? 'PRIMARY CONTROLLER' : 'SECONDARY'}
              </Text>
            </View>
          </View>

          <Text style={styles.cardDescription}>
            Cryptographic identity generated locally. No central user database or password required.
          </Text>

          {/* Profile details */}
          <View style={styles.identityList}>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>User Persona:</Text>
              <Text style={styles.identityValue}>{userProfile?.displayName || 'Anonymous User'}</Text>
            </View>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>Timezone:</Text>
              <Text style={styles.identityValue}>{userProfile?.timezone || 'Auto-detected'}</Text>
            </View>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>Device Model:</Text>
              <Text style={styles.identityValue}>{deviceIdentity?.deviceName || 'Local Device'}</Text>
            </View>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>Platform:</Text>
              <Text style={styles.identityValue}>{deviceIdentity?.platform?.toUpperCase() || 'UNKNOWN'}</Text>
            </View>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>Public Key Fingerprint:</Text>
              <Text style={[styles.identityValue, styles.monospaceText]}>
                {formatFingerprint(deviceIdentity?.publicKey)}
              </Text>
            </View>
          </View>

          {/* Edit Display Name */}
          {isEditingProfile ? (
            <View style={{ marginTop: 12 }}>
              <Text style={styles.inputLabel}>Edit Display Name</Text>
              <TextInput
                style={styles.textInputFull}
                value={editDisplayName}
                onChangeText={setEditDisplayName}
                placeholder="Enter your name"
                placeholderTextColor="#94A3B8"
              />
              <View style={styles.buttonRow}>
                <TouchableOpacity
                  style={[styles.primaryButton, isSavingProfile && styles.buttonDisabled]}
                  onPress={handleSaveProfile}
                  disabled={isSavingProfile}
                >
                  {isSavingProfile ? (
                    <ActivityIndicator color="#FFFFFF" size="small" />
                  ) : (
                    <Text style={styles.primaryButtonText}>Save Name</Text>
                  )}
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={() => setIsEditingProfile(false)}
                >
                  <Text style={styles.secondaryButtonText}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <View style={[styles.buttonRow, { marginTop: 12 }]}>
              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={() => setIsEditingProfile(true)}
              >
                <Text style={styles.secondaryButtonText}>✏️ Edit Display Name</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.secondaryButton, { borderColor: '#FECACA' }]}
                onPress={handleResetIdentity}
                disabled={isResetting}
              >
                <Text style={[styles.secondaryButtonText, { color: '#DC2626' }]}>
                  {isResetting ? 'Resetting...' : '🔄 Reset Identity'}
                </Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Companion Devices Management (Signal Model) */}
          {deviceIdentity?.role === 'primary' && (
            <View style={styles.companionSection}>
              <View style={styles.cardDivider} />
              <View style={styles.cardHeaderRow}>
                <Text style={styles.subSectionTitle}>🔗 Linked Companion Devices (Web / PC)</Text>
                <TouchableOpacity
                  style={styles.smallOutlineButton}
                  onPress={refreshLinkedDevices}
                  disabled={isLoadingDevices}
                >
                  <Text style={styles.smallOutlineButtonText}>
                    {isLoadingDevices ? 'Refreshing...' : '🔄 Refresh'}
                  </Text>
                </TouchableOpacity>
              </View>

              <Text style={styles.cardDescription}>
                Authorize desktop computers or web browsers to access your personal assistant without passwords or email accounts.
              </Text>

              {pairingStatusMessage && (
                <View
                  style={[
                    styles.resultBox,
                    pairingStatusMessage.isError ? styles.resultBoxError : styles.resultBoxSuccess,
                    { marginVertical: 8 },
                  ]}
                >
                  <Text
                    style={[
                      styles.resultText,
                      pairingStatusMessage.isError ? styles.resultTextError : styles.resultTextSuccess,
                    ]}
                  >
                    {pairingStatusMessage.text}
                  </Text>
                </View>
              )}

              {isLinkingDevice ? (
                <View style={styles.linkFormBox}>
                  <Text style={styles.inputLabel}>Enter 6-Character Code from Computer:</Text>
                  <TextInput
                    style={[styles.textInputFull, styles.pairingCodeInput]}
                    placeholder="e.g. PA-XXXX"
                    placeholderTextColor="#94A3B8"
                    value={pairingCodeInput}
                    onChangeText={setPairingCodeInput}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    maxLength={10}
                  />
                  <View style={styles.buttonRow}>
                    <TouchableOpacity
                      style={[styles.primaryButton, isApprovingPairing && styles.buttonDisabled]}
                      onPress={handleApprovePairing}
                      disabled={isApprovingPairing}
                    >
                      {isApprovingPairing ? (
                        <ActivityIndicator color="#FFFFFF" size="small" />
                      ) : (
                        <Text style={styles.primaryButtonText}>Authorize Device</Text>
                      )}
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.secondaryButton}
                      onPress={() => {
                        setIsLinkingDevice(false);
                        setPairingStatusMessage(null);
                      }}
                    >
                      <Text style={styles.secondaryButtonText}>Cancel</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : (
                <TouchableOpacity
                  style={[styles.primaryButton, { marginVertical: 8 }]}
                  onPress={() => {
                    setIsLinkingDevice(true);
                    setPairingStatusMessage(null);
                  }}
                >
                  <Text style={styles.primaryButtonText}>➕ Link New Companion Device</Text>
                </TouchableOpacity>
              )}

              {/* List of active linked companion devices */}
              <View style={styles.linkedDevicesList}>
                {linkedDevices.length === 0 ? (
                  <Text style={styles.emptyListText}>No companion devices currently linked.</Text>
                ) : (
                  linkedDevices.map((dev) => (
                    <View key={dev.secondary_device_id} style={styles.deviceCard}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.deviceNameText}>
                          💻 {dev.secondary_device_name || 'Companion Device'}
                        </Text>
                        <Text style={styles.deviceMetaText}>
                          Platform: {dev.platform.toUpperCase()}
                          {dev.linked_at ? ` • Linked: ${new Date(dev.linked_at).toLocaleDateString()}` : ''}
                        </Text>
                        <Text style={[styles.deviceMetaText, styles.monospaceText]}>
                          ID: {dev.secondary_device_id.slice(0, 12)}...
                        </Text>
                      </View>
                      <TouchableOpacity
                        style={styles.revokeButton}
                        onPress={() => handleRevokeDevice(dev.secondary_device_id)}
                        disabled={revokingDeviceId === dev.secondary_device_id}
                      >
                        <Text style={styles.revokeButtonText}>
                          {revokingDeviceId === dev.secondary_device_id ? 'Revoking...' : 'Revoke'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  ))
                )}
              </View>
            </View>
          )}

          {/* Web / Secondary Device: Quick button to pair with primary phone */}
          {Platform.OS === 'web' && onOpenPairing && (
            <View style={{ marginTop: 14 }}>
              <TouchableOpacity
                style={[styles.secondaryButton, { borderColor: '#3B82F6' }]}
                onPress={onOpenPairing}
              >
                <Text style={[styles.secondaryButtonText, { color: '#2563EB' }]}>
                  📱 Show Pairing QR / Login Screen
                </Text>
              </TouchableOpacity>
            </View>
          )}
        </View>

        {/* SECTION A: Gemini API Configuration */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.sectionTitle}>1. Google Gemini API</Text>
            <View
              style={[
                styles.badge,
                { backgroundColor: isGeminiConfigured ? '#DCFCE7' : '#F1F5F9' },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  { color: isGeminiConfigured ? '#15803D' : '#64748B' },
                ]}
              >
                {isGeminiConfigured ? 'CONFIGURED' : 'NOT CONFIGURED'}
              </Text>
            </View>
          </View>

          <Text style={styles.cardDescription}>
            The Gemini API key stays on-device in SecureStore and communicates directly with
            Google. It is never sent to the cloud backend.
          </Text>

          <View style={styles.inputWrapper}>
            <TextInput
              style={styles.textInput}
              placeholder={isGeminiConfigured ? 'Enter new key to replace' : 'Enter Gemini API key (AIza...)'}
              placeholderTextColor="#94A3B8"
              value={geminiKeyInput}
              onChangeText={setGeminiKeyInput}
              secureTextEntry={!showGeminiKey}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <TouchableOpacity
              style={styles.showHideButton}
              onPress={() => setShowGeminiKey((prev) => !prev)}
            >
              <Text style={styles.showHideText}>{showGeminiKey ? 'Hide' : 'Show'}</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.buttonRow}>
            <TouchableOpacity
              style={[styles.primaryButton, !geminiKeyInput.trim() && styles.buttonDisabled]}
              onPress={handleSaveGeminiKey}
              disabled={!geminiKeyInput.trim()}
            >
              <Text style={styles.primaryButtonText}>Save Key</Text>
            </TouchableOpacity>

            {isGeminiConfigured && (
              <TouchableOpacity style={styles.secondaryButton} onPress={handleClearGeminiKey}>
                <Text style={styles.secondaryButtonText}>Clear Key</Text>
              </TouchableOpacity>
            )}
          </View>

          <TouchableOpacity
            style={[styles.testButton, geminiTesting && styles.buttonDisabled]}
            onPress={handleTestGemini}
            disabled={geminiTesting || (!isGeminiConfigured && !geminiKeyInput.trim())}
          >
            {geminiTesting ? (
              <ActivityIndicator color="#2563EB" size="small" />
            ) : (
              <Text style={styles.testButtonText}>Test Gemini Connection</Text>
            )}
          </TouchableOpacity>

          {geminiTestResult && (
            <View
              style={[
                styles.resultBox,
                geminiTestResult.success ? styles.resultBoxSuccess : styles.resultBoxError,
              ]}
            >
              <Text
                style={[
                  styles.resultText,
                  geminiTestResult.success ? styles.resultTextSuccess : styles.resultTextError,
                ]}
              >
                {geminiTestResult.success ? geminiTestResult.message : geminiTestResult.error}
              </Text>
            </View>
          )}
        </View>

        {/* SECTION B: Cloud Backend Configuration */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.sectionTitle}>2. Cloud Reminder Delivery</Text>
            <View
              style={[
                styles.badge,
                { backgroundColor: cloudUrlInput.trim() ? '#E0E7FF' : '#DCFCE7' },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  { color: cloudUrlInput.trim() ? '#4338CA' : '#15803D' },
                ]}
              >
                {cloudUrlInput.trim() ? 'CUSTOM SERVER' : 'MANAGED CLOUD ACTIVE'}
              </Text>
            </View>
          </View>

          <Text style={styles.cardDescription}>
            Always-on background worker provided by Personal AI to deliver scheduled reminders when your device is asleep or the app is closed.
          </Text>

          {/* Delivery & Fallback info callout */}
          <View style={styles.identityList}>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>Provider:</Text>
              <Text style={styles.identityValue}>
                {cloudUrlInput.trim() ? 'Custom Self-Hosted' : 'Personal AI Cloud Service'}
              </Text>
            </View>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>Offline Fallback:</Text>
              <Text style={[styles.identityValue, { color: '#15803D' }]}>
                ✓ Active (Local SQLite + OS Alarms)
              </Text>
            </View>
            <View style={styles.identityRow}>
              <Text style={styles.identityLabel}>Configuration:</Text>
              <Text style={styles.identityValue}>
                {cloudUrlInput.trim() ? cloudUrlInput.trim() : 'Automatic (Included by default)'}
              </Text>
            </View>
          </View>

          {/* Developer / Custom Server Toggle */}
          <TouchableOpacity
            style={[styles.secondaryButton, { marginTop: 8 }]}
            onPress={() => setShowCustomServerConfig((prev) => !prev)}
          >
            <Text style={styles.secondaryButtonText}>
              {showCustomServerConfig ? '▲ Hide Custom Server Settings' : '⚙️ Custom Server Override (Advanced)'}
            </Text>
          </TouchableOpacity>

          {showCustomServerConfig && (
            <View style={{ marginTop: 14, paddingTop: 14, borderTopWidth: 1, borderTopColor: '#F1F5F9' }}>
              <Text style={styles.inputLabel}>Custom Cloud Base URL</Text>
              <TextInput
                style={styles.textInputFull}
                placeholder="http://192.168.1.10:8000 or https://..."
                placeholderTextColor="#94A3B8"
                value={cloudUrlInput}
                onChangeText={handleUrlChange}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
              />

              {cloudUrlWarning && (
                <Text style={styles.warningText}>⚠️ {cloudUrlWarning}</Text>
              )}
              {cloudUrlError && (
                <Text style={styles.errorText}>❌ {cloudUrlError}</Text>
              )}

              <Text style={[styles.inputLabel, { marginTop: 10 }]}>
                Custom API Key (X-API-Key)
                {isCloudKeyConfigured ? ' [CONFIGURED]' : ' [OPTIONAL]'}
              </Text>
              <View style={styles.inputWrapper}>
                <TextInput
                  style={styles.textInput}
                  placeholder={isCloudKeyConfigured ? 'Enter new key to replace' : 'Enter CLOUD_API_KEY'}
                  placeholderTextColor="#94A3B8"
                  value={cloudKeyInput}
                  onChangeText={setCloudKeyInput}
                  secureTextEntry={!showCloudKey}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <TouchableOpacity
                  style={styles.showHideButton}
                  onPress={() => setShowCloudKey((prev) => !prev)}
                >
                  <Text style={styles.showHideText}>{showCloudKey ? 'Hide' : 'Show'}</Text>
                </TouchableOpacity>
              </View>

              <View style={styles.buttonRow}>
                <TouchableOpacity style={styles.primaryButton} onPress={handleSaveCloudConfig}>
                  <Text style={styles.primaryButtonText}>Save Custom Server</Text>
                </TouchableOpacity>

                {cloudUrlInput.trim().length > 0 && (
                  <TouchableOpacity
                    style={styles.secondaryButton}
                    onPress={async () => {
                      await AppConfigStore.deleteItem(CONFIG_KEYS.CLOUD_API_BASE_URL);
                      setCloudUrlInput('');
                      const msg = 'Reverted to default managed cloud service.';
                      setCloudSaveStatus({ text: msg });
                      setStatusMessage({ text: msg });
                    }}
                  >
                    <Text style={styles.secondaryButtonText}>Revert to Default</Text>
                  </TouchableOpacity>
                )}
              </View>

              {cloudSaveStatus && (
                <View
                  style={[
                    styles.resultBox,
                    cloudSaveStatus.isError ? styles.resultBoxError : styles.resultBoxSuccess,
                  ]}
                >
                  <Text
                    style={[
                      styles.resultText,
                      cloudSaveStatus.isError ? styles.resultTextError : styles.resultTextSuccess,
                    ]}
                  >
                    {cloudSaveStatus.text}
                  </Text>
                </View>
              )}

              {cloudUrlInput.trim().length > 0 && (
                <TouchableOpacity
                  style={[styles.testButton, cloudTesting && styles.buttonDisabled]}
                  onPress={handleTestCloud}
                  disabled={cloudTesting || !cloudUrlInput.trim()}
                >
                  {cloudTesting ? (
                    <ActivityIndicator color="#2563EB" size="small" />
                  ) : (
                    <Text style={styles.testButtonText}>Test Custom Connection</Text>
                  )}
                </TouchableOpacity>
              )}

              {cloudTestResult && (
                <View
                  style={[
                    styles.resultBox,
                    cloudTestResult.success ? styles.resultBoxSuccess : styles.resultBoxError,
                  ]}
                >
                  <Text
                    style={[
                      styles.resultText,
                      cloudTestResult.success ? styles.resultTextSuccess : styles.resultTextError,
                    ]}
                  >
                    {cloudTestResult.success ? cloudTestResult.message : cloudTestResult.error}
                  </Text>
                </View>
              )}
            </View>
          )}
        </View>

        {/* SECTION C: Push Notification Status */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.sectionTitle}>3. Push Notifications</Text>
            <View
              style={[
                styles.badge,
                { backgroundColor: notificationStatus.state === 'registered' ? '#DCFCE7' : '#FEF3C7' },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  { color: notificationStatus.state === 'registered' ? '#15803D' : '#D97706' },
                ]}
              >
                {notificationStatus.state.toUpperCase()}
              </Text>
            </View>
          </View>

          <Text style={styles.cardDescription}>
            {caps.isAndroidExpoGo
              ? 'Remote push notifications are unsupported in Expo Go on Android (SDK 53+). A custom development build is required.'
              : 'Status and permissions for receiving scheduled focus session alerts on this device.'}
          </Text>

          {notificationStatus.error && (
            <View style={styles.resultBoxError}>
              <Text style={styles.resultTextError}>{notificationStatus.error}</Text>
            </View>
          )}

          <TouchableOpacity
            style={[styles.secondaryButton, isRegisteringPush && styles.buttonDisabled]}
            onPress={handleRegisterPush}
            disabled={isRegisteringPush}
          >
            {isRegisteringPush ? (
              <ActivityIndicator color="#475569" size="small" />
            ) : (
              <Text style={styles.secondaryButtonText}>
                {notificationStatus.state === 'registered'
                  ? 'Registration Active'
                  : 'Check / Request Notification Status'}
              </Text>
            )}
          </TouchableOpacity>
        </View>

        {/* SECTION D: Privacy & Data Protection */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.sectionTitle}>4. Privacy & Data Protection</Text>
            <View
              style={[
                styles.badge,
                { backgroundColor: strictPrivacyMode ? '#DCFCE7' : '#FEF3C7' },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  { color: strictPrivacyMode ? '#15803D' : '#D97706' },
                ]}
              >
                {strictPrivacyMode ? 'STRICT PRIVACY ON' : 'EXTERNAL AI ALLOWED'}
              </Text>
            </View>
          </View>

          <Text style={styles.cardDescription}>
            Application-enforced privacy gate. Strict Privacy Mode defaults to ON.
          </Text>

          <View style={styles.infoCallout}>
            <Text style={styles.infoCalloutTitle}>
              {strictPrivacyMode ? '🛡️ Strict Privacy Mode Active' : '🌐 External AI Permitted'}
            </Text>
            <Text style={styles.infoCalloutBody}>
              {strictPrivacyMode
                ? 'All conversation messages, reminders, and memories remain strictly on your device. External AI reasoning (Google Gemini) and cloud sync are completely blocked. Deterministic parsing handles your reminders and notes locally.'
                : 'External AI reasoning via Google Gemini is permitted only when local deterministic parsing cannot fulfill the request. When allowed, only strictly minimal prompt and relevant memory context are transmitted.'}
            </Text>
          </View>

          <TouchableOpacity
            style={[
              styles.primaryButton,
              isTogglingPrivacy && styles.buttonDisabled,
              strictPrivacyMode && { backgroundColor: '#DC2626' },
            ]}
            onPress={async () => {
              setIsTogglingPrivacy(true);
              try {
                const nextVal = !strictPrivacyMode;
                const ok = await privacyPolicyService.setStrictPrivacyMode(nextVal);
                if (ok) {
                  setStrictPrivacyMode(nextVal);
                  setStatusMessage({
                    text: nextVal
                      ? 'Strict Privacy Mode enabled. External AI reasoning is strictly blocked.'
                      : 'Strict Privacy Mode disabled. Minimal external reasoning permitted when escalated.',
                  });
                } else {
                  setStatusMessage({ text: 'Failed to update privacy preference.', isError: true });
                }
              } finally {
                setIsTogglingPrivacy(false);
              }
            }}
            disabled={isTogglingPrivacy}
          >
            {isTogglingPrivacy ? (
              <ActivityIndicator color="#FFFFFF" size="small" />
            ) : (
              <Text style={styles.primaryButtonText}>
                {strictPrivacyMode ? 'Disable Strict Privacy Mode' : 'Enable Strict Privacy Mode'}
              </Text>
            )}
          </TouchableOpacity>

          <View style={styles.disclosureBox}>
            <Text style={styles.disclosureText}>
              🔒 Storage Security Disclosure: The local SQLite database is stored in this app's private sandbox on your device. Application-level database encryption at rest has not been implemented.
            </Text>
          </View>
        </View>

        {/* SECTION E: Device Calendar Integration */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.sectionTitle}>5. Device Calendar Integration</Text>
            <View
              style={[
                styles.badge,
                {
                  backgroundColor:
                    calendarPermStatus === 'granted'
                      ? '#DCFCE7'
                      : calendarPermStatus === 'unavailable'
                      ? '#F1F5F9'
                      : '#FEF3C7',
                },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  {
                    color:
                      calendarPermStatus === 'granted'
                        ? '#15803D'
                        : calendarPermStatus === 'unavailable'
                        ? '#64748B'
                        : '#D97706',
                  },
                ]}
              >
                {calendarPermStatus.toUpperCase()}
              </Text>
            </View>
          </View>

          <Text style={styles.cardDescription}>
            Read device calendar busy slots locally to avoid scheduling conflicts, and optionally export approved study sessions. Calendar event details never leave your device.
          </Text>

          {Platform.OS === 'web' ? (
            <View style={styles.infoCallout}>
              <Text style={styles.infoCalloutTitle}>Unavailable on Web</Text>
              <Text style={styles.infoCalloutBody}>
                Native device calendar access is only available on iOS and Android builds.
              </Text>
            </View>
          ) : (
            <TouchableOpacity
              style={[styles.secondaryButton, isRequestingCalendarPerm && styles.buttonDisabled]}
              onPress={async () => {
                setIsRequestingCalendarPerm(true);
                try {
                  const res = await calendarService.requestPermission();
                  setCalendarPermStatus(res.status);
                  setStatusMessage({
                    text:
                      res.status === 'granted'
                        ? 'Calendar access granted.'
                        : `Calendar permission status: ${res.status}`,
                    isError: res.status === 'denied',
                  });
                } finally {
                  setIsRequestingCalendarPerm(false);
                }
              }}
              disabled={isRequestingCalendarPerm}
            >
              {isRequestingCalendarPerm ? (
                <ActivityIndicator color="#475569" size="small" />
              ) : (
                <Text style={styles.secondaryButtonText}>
                  {calendarPermStatus === 'granted'
                    ? 'Calendar Access Granted'
                    : 'Grant Calendar Access'}
                </Text>
              )}
            </TouchableOpacity>
          )}

          <View style={[styles.buttonRow, { marginTop: 10 }]}>
            <TouchableOpacity
              style={[
                styles.secondaryButton,
                calendarSyncEnabled && { borderColor: '#2563EB', backgroundColor: '#EFF6FF' },
              ]}
              onPress={async () => {
                const nextVal = !calendarSyncEnabled;
                await AppConfigStore.setItem(CONFIG_KEYS.CALENDAR_SYNC_ENABLED, String(nextVal));
                setCalendarSyncEnabled(nextVal);
                setStatusMessage({
                  text: nextVal
                    ? 'Avoid Calendar Conflicts enabled.'
                    : 'Avoid Calendar Conflicts disabled.',
                });
              }}
            >
              <Text
                style={[
                  styles.secondaryButtonText,
                  calendarSyncEnabled && { color: '#1D4ED8' },
                ]}
              >
                {calendarSyncEnabled
                  ? '✓ Avoid Calendar Conflicts: ON'
                  : 'Avoid Calendar Conflicts: OFF'}
              </Text>
            </TouchableOpacity>
          </View>

          <View style={[styles.buttonRow, { marginTop: 8 }]}>
            <TouchableOpacity
              style={[
                styles.secondaryButton,
                calendarExportEnabled && { borderColor: '#2563EB', backgroundColor: '#EFF6FF' },
              ]}
              onPress={async () => {
                const nextVal = !calendarExportEnabled;
                await AppConfigStore.setItem(CONFIG_KEYS.CALENDAR_EXPORT_ENABLED, String(nextVal));
                setCalendarExportEnabled(nextVal);
                setStatusMessage({
                  text: nextVal
                    ? 'Auto-Export Approved Sessions enabled.'
                    : 'Auto-Export Approved Sessions disabled.',
                });
              }}
            >
              <Text
                style={[
                  styles.secondaryButtonText,
                  calendarExportEnabled && { color: '#1D4ED8' },
                ]}
              >
                {calendarExportEnabled
                  ? '✓ Auto-Export Approved Sessions: ON'
                  : 'Auto-Export Approved Sessions: OFF'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* SECTION F: Voice Input & Text-to-Speech */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.sectionTitle}>6. Voice Input & Text-to-Speech</Text>
            <View
              style={[
                styles.badge,
                { backgroundColor: autoSpeakEnabled ? '#DCFCE7' : '#F1F5F9' },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  { color: autoSpeakEnabled ? '#15803D' : '#475569' },
                ]}
              >
                {autoSpeakEnabled ? 'AUTO-SPEAK ON' : 'AUTO-SPEAK OFF'}
              </Text>
            </View>
          </View>

          <Text style={styles.cardDescription}>
            Configure local speech synthesis and review on-device voice recognition availability.
          </Text>

          <View style={styles.infoCallout}>
            <Text style={styles.infoCalloutTitle}>
              🎙️ Speech Recognition:{' '}
              {voiceAvailable ? 'Available (On-Device / Browser)' : 'Unavailable (Text Input Active)'}
            </Text>
            <Text style={styles.infoCalloutBody}>
              {strictPrivacyMode
                ? 'Privacy Guarantee: Strict Privacy Mode is ON. All voice recognition runs locally on-device and external audio transmission is strictly blocked.'
                : 'On-device speech recognition is preferred. External audio transcription is only permitted when explicitly configured.'}
            </Text>
          </View>

          <TouchableOpacity
            style={[styles.primaryButton, isTogglingAutoSpeak && styles.buttonDisabled]}
            onPress={async () => {
              setIsTogglingAutoSpeak(true);
              try {
                const nextVal = !autoSpeakEnabled;
                if (!nextVal) {
                  await ttsService.stop();
                }
                const ok = await ttsService.setAutoSpeakEnabled(nextVal);
                if (ok) {
                  setAutoSpeakEnabled(nextVal);
                  setStatusMessage({
                    text: nextVal
                      ? 'Auto-Speak TTS enabled for assistant responses.'
                      : 'Auto-Speak TTS disabled.',
                  });
                } else {
                  setStatusMessage({
                    text: 'Failed to update Auto-Speak TTS preference.',
                    isError: true,
                  });
                }
              } finally {
                setIsTogglingAutoSpeak(false);
              }
            }}
            disabled={isTogglingAutoSpeak}
          >
            {isTogglingAutoSpeak ? (
              <ActivityIndicator color="#FFFFFF" size="small" />
            ) : (
              <Text style={styles.primaryButtonText}>
                {autoSpeakEnabled
                  ? 'Disable Auto-Speak Assistant Responses'
                  : 'Enable Auto-Speak Assistant Responses'}
              </Text>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F8FAFC',
  },
  container: {
    padding: 20,
    paddingBottom: 40,
  },
  navBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 20,
  },
  backButton: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  backButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#2563EB',
  },
  navTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: '#0F172A',
  },
  feedbackBox: {
    padding: 12,
    borderRadius: 8,
    marginBottom: 16,
    borderWidth: 1,
  },
  feedbackBoxSuccess: {
    backgroundColor: '#ECFDF5',
    borderColor: '#A7F3D0',
  },
  feedbackBoxError: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
  },
  feedbackText: {
    fontSize: 13,
    fontWeight: '500',
  },
  feedbackTextSuccess: {
    color: '#065F46',
  },
  feedbackTextError: {
    color: '#991B1B',
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 16,
    marginBottom: 18,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 1,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  cardDescription: {
    fontSize: 13,
    color: '#64748B',
    lineHeight: 18,
    marginBottom: 14,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#334155',
    marginBottom: 6,
  },
  inputWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    backgroundColor: '#F8FAFC',
    marginBottom: 12,
  },
  textInput: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: '#0F172A',
  },
  textInputFull: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    backgroundColor: '#F8FAFC',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: '#0F172A',
    marginBottom: 8,
  },
  showHideButton: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  showHideText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#2563EB',
  },
  warningText: {
    fontSize: 12,
    color: '#D97706',
    marginBottom: 8,
    lineHeight: 16,
  },
  errorText: {
    fontSize: 12,
    color: '#DC2626',
    marginBottom: 8,
    lineHeight: 16,
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 10,
  },
  primaryButton: {
    flex: 1,
    backgroundColor: '#2563EB',
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 14,
  },
  secondaryButton: {
    flex: 1,
    backgroundColor: '#F1F5F9',
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  secondaryButtonText: {
    color: '#334155',
    fontWeight: '600',
    fontSize: 14,
  },
  testButton: {
    borderWidth: 1,
    borderColor: '#2563EB',
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    marginTop: 4,
    marginBottom: 10,
  },
  testButtonText: {
    color: '#2563EB',
    fontWeight: '600',
    fontSize: 14,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  resultBox: {
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    marginTop: 6,
  },
  resultBoxSuccess: {
    backgroundColor: '#ECFDF5',
    borderColor: '#A7F3D0',
  },
  resultBoxError: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
  },
  resultText: {
    fontSize: 12,
    lineHeight: 16,
  },
  resultTextSuccess: {
    color: '#065F46',
    fontWeight: '500',
  },
  resultTextError: {
    color: '#991B1B',
  },
  infoCallout: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 8,
    padding: 12,
    marginVertical: 12,
  },
  infoCalloutTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
    marginBottom: 4,
  },
  infoCalloutBody: {
    fontSize: 12,
    lineHeight: 18,
    color: '#475569',
  },
  disclosureBox: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 8,
    padding: 10,
    marginTop: 14,
  },
  disclosureText: {
    fontSize: 11,
    lineHeight: 16,
    color: '#92400E',
  },
  identityList: {
    backgroundColor: '#F8FAFC',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 12,
    marginBottom: 6,
  },
  identityRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 5,
  },
  identityLabel: {
    fontSize: 13,
    color: '#64748B',
    fontWeight: '500',
  },
  identityValue: {
    fontSize: 13,
    color: '#0F172A',
    fontWeight: '600',
  },
  monospaceText: {
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
    fontSize: 12,
    color: '#2563EB',
  },
  companionSection: {
    marginTop: 14,
  },
  cardDivider: {
    height: 1,
    backgroundColor: '#E2E8F0',
    marginVertical: 12,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  subSectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#1E293B',
  },
  smallOutlineButton: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 6,
    paddingVertical: 4,
    paddingHorizontal: 8,
  },
  smallOutlineButtonText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  linkFormBox: {
    backgroundColor: '#F8FAFC',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    padding: 12,
    marginVertical: 8,
  },
  pairingCodeInput: {
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
    letterSpacing: 2,
  },
  linkedDevicesList: {
    marginTop: 8,
  },
  emptyListText: {
    fontSize: 13,
    color: '#94A3B8',
    fontStyle: 'italic',
    marginVertical: 4,
  },
  deviceCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFC',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 10,
    marginVertical: 4,
  },
  deviceNameText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
    marginBottom: 2,
  },
  deviceMetaText: {
    fontSize: 11,
    color: '#64748B',
  },
  revokeButton: {
    backgroundColor: '#FEE2E2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 6,
    paddingVertical: 6,
    paddingHorizontal: 10,
    marginLeft: 8,
  },
  revokeButtonText: {
    color: '#DC2626',
    fontSize: 12,
    fontWeight: '700',
  },
});
