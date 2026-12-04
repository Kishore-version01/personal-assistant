import React, { useState, useEffect } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Device from 'expo-device';
import {
  getOrCreateDeviceIdentity,
  saveUserProfile,
  setOnboardingComplete,
  DeviceIdentity,
} from '../services/identityService';
import {
  SecureCredentialStore,
  AppConfigStore,
  STORAGE_KEYS,
  CONFIG_KEYS,
} from '../config/storage';
import { envConfig } from '../config/env';
import { testGeminiConnection, ConnectionTestResult } from '../services/connection';
import { notificationService } from '../services/notifications';

interface OnboardingScreenProps {
  onComplete: () => void;
}

type OnboardingStep = 'welcome' | 'user' | 'device' | 'ai' | 'finish';
type AiProvider = 'gemini' | 'local';

export function OnboardingScreen({ onComplete }: OnboardingScreenProps) {
  const [currentStep, setCurrentStep] = useState<OnboardingStep>('welcome');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // --- Step 2: User Profile State ---
  const [displayName, setDisplayName] = useState('');
  const [timezone, setTimezone] = useState(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  });

  // --- Step 3: Device Identity State ---
  const [deviceName, setDeviceName] = useState(() => {
    if (Device.modelName && Device.modelName.trim().length > 0) {
      return Device.modelName.trim();
    }
    if (Device.deviceName && Device.deviceName.trim().length > 0) {
      return Device.deviceName.trim();
    }
    return Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'android' ? 'Android Device' : 'Computer';
  });
  const [deviceIdentity, setDeviceIdentity] = useState<DeviceIdentity | null>(null);

  // --- Step 4: AI Engine State ---
  const [selectedAi, setSelectedAi] = useState<AiProvider>('gemini');
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [isTestingGemini, setIsTestingGemini] = useState(false);
  const [geminiTestResult, setGeminiTestResult] = useState<ConnectionTestResult | null>(null);

  // --- Step 5: Notifications State ---
  const [notificationPermissionGranted, setNotificationPermissionGranted] = useState(false);
  const [isRequestingNotification, setIsRequestingNotification] = useState(false);
  const [notificationStatusNote, setNotificationStatusNote] = useState<string | null>(null);

  useEffect(() => {
    if (currentStep !== 'finish') return;
    let active = true;
    notificationService
      .checkPermissions()
      .then((granted) => {
        if (active && granted) {
          setNotificationPermissionGranted(true);
          setNotificationStatusNote('Notifications are already enabled on this device.');
        }
      })
      .catch(() => {
        // Ignore permission pre-check failures
      });
    return () => {
      active = false;
    };
  }, [currentStep]);

  // Initialize or preview device keypair when reaching device step
  useEffect(() => {
    if (currentStep === 'device' && !deviceIdentity) {
      getOrCreateDeviceIdentity(deviceName).then(setDeviceIdentity).catch(() => {});
    }
  }, [currentStep, deviceName, deviceIdentity]);

  // Handler: Test Gemini API Key
  const handleTestGemini = async () => {
    if (!geminiApiKey.trim()) {
      setErrorMessage('Please enter a Gemini API key to test.');
      return;
    }
    setIsTestingGemini(true);
    setGeminiTestResult(null);
    setErrorMessage(null);
    try {
      const res = await testGeminiConnection(geminiApiKey.trim());
      setGeminiTestResult(res);
      if (!res.success) {
        setErrorMessage(res.message || res.error || 'Gemini connection test failed.');
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Connection test failed.');
    } finally {
      setIsTestingGemini(false);
    }
  };

  // Handler: Request Push Notification Permission
  const handleRequestNotification = async () => {
    setIsRequestingNotification(true);
    setNotificationStatusNote(null);
    try {
      const res = await notificationService.registerForPushNotifications();
      const hasOsPermission =
        res.state === 'registered' ||
        res.state === 'permission_granted_token_pending' ||
        (await notificationService.checkPermissions());

      if (res.state === 'registered') {
        setNotificationPermissionGranted(true);
        setNotificationStatusNote('Push and local notifications are enabled!');
      } else if (hasOsPermission) {
        setNotificationPermissionGranted(true);
        setNotificationStatusNote(
          'Local notifications are enabled! (Remote cloud push requires Firebase FCM setup in Settings.)'
        );
      } else if (res.state === 'permission_denied') {
        setNotificationPermissionGranted(false);
        setNotificationStatusNote(
          'Permission denied. You can enable notifications later in device Settings.'
        );
      } else {
        setNotificationPermissionGranted(false);
        setNotificationStatusNote(
          res.error || 'Notifications could not be enabled right now. You can retry in Settings.'
        );
      }
    } catch {
      setNotificationPermissionGranted(false);
      setNotificationStatusNote('Could not check notification permission. You can retry in Settings.');
    } finally {
      setIsRequestingNotification(false);
    }
  };

  // Handler: Finalize Onboarding
  const handleFinishOnboarding = async () => {
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      // 1. Save User Profile
      await saveUserProfile({
        displayName: displayName.trim(),
        timezone: timezone.trim(),
      });

      // 2. Save / Ensure Device Identity
      await getOrCreateDeviceIdentity(deviceName.trim());

      // 3. Save AI Key if Gemini was configured
      if (selectedAi === 'gemini' && geminiApiKey.trim()) {
        await SecureCredentialStore.setItem(STORAGE_KEYS.GEMINI_API_KEY, geminiApiKey.trim());
      }

      // 4. Register Device with Cloud Reminder Backend (provided by default)
      const cloudUrl = envConfig.cloudApiBaseUrl || 'http://localhost:8000';
      notificationService.syncDeviceToken({
        cloudUrl,
        deviceName: deviceName.trim(),
      }).catch(() => {});

      // 5. Mark Onboarding Complete
      await setOnboardingComplete(true);

      // 6. Navigate to Main App
      onComplete();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to complete setup. Please try again.');
      setIsSubmitting(false);
    }
  };

  // --- Step Indicator Dots ---
  const steps: OnboardingStep[] = ['welcome', 'user', 'device', 'ai', 'finish'];
  const currentStepIndex = steps.indexOf(currentStep);

  return (
    <SafeAreaView style={styles.safeArea}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.keyboardContainer}
      >
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          {/* Header & Step Dots */}
          <View style={styles.stepperContainer}>
            {steps.map((s, idx) => (
              <View
                key={s}
                style={[
                  styles.stepDot,
                  idx === currentStepIndex && styles.stepDotActive,
                  idx < currentStepIndex && styles.stepDotCompleted,
                ]}
              />
            ))}
          </View>

          {/* Error Banner */}
          {errorMessage ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorBannerText}>{errorMessage}</Text>
            </View>
          ) : null}

          {/* ==================== STEP 1: WELCOME ==================== */}
          {currentStep === 'welcome' && (
            <View style={styles.stepCard}>
              <View style={styles.iconCircle}>
                <Text style={styles.iconEmoji}>🛡️</Text>
              </View>
              <Text style={styles.stepTitle}>Your Private AI Assistant</Text>
              <Text style={styles.stepDescription}>
                Built from the ground up to keep your personal life completely private.
              </Text>

              <View style={styles.featureList}>
                <View style={styles.featureRow}>
                  <Text style={styles.featureIcon}>📱</Text>
                  <View style={styles.featureTextContainer}>
                    <Text style={styles.featureTitle}>Local-First Authority</Text>
                    <Text style={styles.featureBody}>
                      Your memories, notes, and chats live only on this device in local encrypted storage.
                    </Text>
                  </View>
                </View>

                <View style={styles.featureRow}>
                  <Text style={styles.featureIcon}>🚫</Text>
                  <View style={styles.featureTextContainer}>
                    <Text style={styles.featureTitle}>Accountless by Design</Text>
                    <Text style={styles.featureBody}>
                      No emails, no passwords, and zero central user profiling.
                    </Text>
                  </View>
                </View>

                <View style={styles.featureRow}>
                  <Text style={styles.featureIcon}>⏰</Text>
                  <View style={styles.featureTextContainer}>
                    <Text style={styles.featureTitle}>Always-On Reminders Included</Text>
                    <Text style={styles.featureBody}>
                      We provide the cloud delivery infrastructure so your reminders always fire on time.
                    </Text>
                  </View>
                </View>
              </View>

              <TouchableOpacity
                style={styles.primaryButton}
                onPress={() => {
                  setErrorMessage(null);
                  setCurrentStep('user');
                }}
              >
                <Text style={styles.primaryButtonText}>Get Started →</Text>
              </TouchableOpacity>
            </View>
          )}

          {/* ==================== STEP 2: USER PROFILE ==================== */}
          {currentStep === 'user' && (
            <View style={styles.stepCard}>
              <View style={styles.iconCircle}>
                <Text style={styles.iconEmoji}>👤</Text>
              </View>
              <Text style={styles.stepTitle}>What should I call you?</Text>
              <Text style={styles.stepDescription}>
                The assistant will address you by this name. Stored strictly on-device.
              </Text>

              <View style={styles.inputGroup}>
                <Text style={styles.inputLabel}>Your Name / Nickname</Text>
                <TextInput
                  style={styles.textInput}
                  placeholder="e.g. Alex"
                  placeholderTextColor="#94A3B8"
                  value={displayName}
                  onChangeText={setDisplayName}
                  autoCapitalize="words"
                  autoFocus
                />
              </View>

              <View style={styles.inputGroup}>
                <Text style={styles.inputLabel}>Your Timezone</Text>
                <TextInput
                  style={styles.textInput}
                  value={timezone}
                  onChangeText={setTimezone}
                  placeholder="e.g. America/New_York"
                  placeholderTextColor="#94A3B8"
                />
                <Text style={styles.inputHelper}>Auto-detected from your device clock.</Text>
              </View>

              <View style={styles.buttonRow}>
                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={() => {
                    setErrorMessage(null);
                    setCurrentStep('welcome');
                  }}
                >
                  <Text style={styles.secondaryButtonText}>Back</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[
                    styles.primaryButton,
                    { flex: 1 },
                    !displayName.trim() && styles.buttonDisabled,
                  ]}
                  disabled={!displayName.trim()}
                  onPress={() => {
                    setErrorMessage(null);
                    setCurrentStep('device');
                  }}
                >
                  <Text style={styles.primaryButtonText}>Continue →</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {/* ==================== STEP 3: DEVICE IDENTITY ==================== */}
          {currentStep === 'device' && (
            <View style={styles.stepCard}>
              <View style={styles.iconCircle}>
                <Text style={styles.iconEmoji}>🔑</Text>
              </View>
              <Text style={styles.stepTitle}>Device Identity</Text>
              <Text style={styles.stepDescription}>
                This device gets a unique cryptographic keypair for zero-knowledge identification.
              </Text>

              <View style={styles.inputGroup}>
                <Text style={styles.inputLabel}>Device Name</Text>
                <TextInput
                  style={styles.textInput}
                  placeholder="e.g. My Phone"
                  placeholderTextColor="#94A3B8"
                  value={deviceName}
                  onChangeText={setDeviceName}
                />
                <Text style={styles.inputHelper}>Identifies this device when viewing notifications or syncing.</Text>
              </View>

              {/* Cryptographic Badges */}
              <View style={styles.identityBadgeContainer}>
                <View style={styles.identityBadgeRow}>
                  <Text style={styles.identityBadgeLabel}>Role:</Text>
                  <Text style={styles.identityBadgeValue}>Primary Device</Text>
                </View>
                <View style={styles.identityBadgeRow}>
                  <Text style={styles.identityBadgeLabel}>Crypto Engine:</Text>
                  <Text style={styles.identityBadgeValue}>Ed25519 (tweetnacl)</Text>
                </View>
                <View style={styles.identityBadgeRow}>
                  <Text style={styles.identityBadgeLabel}>Keypair Status:</Text>
                  <Text style={[styles.identityBadgeValue, { color: '#059669', fontWeight: '700' }]}>
                    ✓ Generated On-Device
                  </Text>
                </View>
              </View>

              <View style={styles.buttonRow}>
                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={() => {
                    setErrorMessage(null);
                    setCurrentStep('user');
                  }}
                >
                  <Text style={styles.secondaryButtonText}>Back</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[
                    styles.primaryButton,
                    { flex: 1 },
                    !deviceName.trim() && styles.buttonDisabled,
                  ]}
                  disabled={!deviceName.trim()}
                  onPress={() => {
                    setErrorMessage(null);
                    setCurrentStep('ai');
                  }}
                >
                  <Text style={styles.primaryButtonText}>Continue →</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {/* ==================== STEP 4: CHOOSE YOUR AI ENGINE ==================== */}
          {currentStep === 'ai' && (
            <View style={styles.stepCard}>
              <View style={styles.iconCircle}>
                <Text style={styles.iconEmoji}>🤖</Text>
              </View>
              <Text style={styles.stepTitle}>Choose Your AI Engine</Text>
              <Text style={styles.stepDescription}>
                Select how your assistant reasons. Cloud reminder delivery is included automatically.
              </Text>

              {/* Option A: Google Gemini */}
              <TouchableOpacity
                style={[
                  styles.aiChoiceCard,
                  selectedAi === 'gemini' && styles.aiChoiceCardSelected,
                ]}
                onPress={() => {
                  setSelectedAi('gemini');
                  setErrorMessage(null);
                }}
              >
                <View style={styles.aiChoiceHeader}>
                  <View style={styles.radioOuter}>
                    {selectedAi === 'gemini' && <View style={styles.radioInner} />}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.aiChoiceTitle}>Google Gemini (Fast & Free)</Text>
                    <Text style={styles.aiChoiceBadge}>Recommended</Text>
                  </View>
                </View>
                <Text style={styles.aiChoiceDescription}>
                  Near-instant reasoning with zero battery drain. Free tier provides 1,500 requests/day.
                </Text>

                {selectedAi === 'gemini' && (
                  <View style={styles.apiKeySubSection}>
                    <Text style={styles.inputLabel}>Gemini API Key</Text>
                    <View style={styles.inputWrapper}>
                      <TextInput
                        style={styles.textInputWithToggle}
                        placeholder="Enter key (AIza...)"
                        placeholderTextColor="#94A3B8"
                        value={geminiApiKey}
                        onChangeText={(t) => {
                          setGeminiApiKey(t);
                          setGeminiTestResult(null);
                        }}
                        secureTextEntry={!showGeminiKey}
                        autoCapitalize="none"
                        autoCorrect={false}
                      />
                      <TouchableOpacity
                        style={styles.showHideButton}
                        onPress={() => setShowGeminiKey((p) => !p)}
                      >
                        <Text style={styles.showHideText}>{showGeminiKey ? 'Hide' : 'Show'}</Text>
                      </TouchableOpacity>
                    </View>

                    <Text style={styles.inputHelper}>
                      Free keys are available at aistudio.google.com. Stored strictly in your phone's SecureStore.
                    </Text>

                    {geminiApiKey.trim() ? (
                      <TouchableOpacity
                        style={styles.testButton}
                        onPress={handleTestGemini}
                        disabled={isTestingGemini}
                      >
                        {isTestingGemini ? (
                          <ActivityIndicator size="small" color="#2563EB" />
                        ) : (
                          <Text style={styles.testButtonText}>🔍 Test Gemini Key</Text>
                        )}
                      </TouchableOpacity>
                    ) : null}

                    {geminiTestResult ? (
                      <View
                        style={[
                          styles.testResultBox,
                          geminiTestResult.success ? styles.testResultSuccess : styles.testResultError,
                        ]}
                      >
                        <Text
                          style={[
                            styles.testResultText,
                            geminiTestResult.success ? styles.testResultTextSuccess : styles.testResultTextError,
                          ]}
                        >
                          {geminiTestResult.message || (geminiTestResult.success ? '✓ Key verified successfully!' : 'Key test failed.')}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                )}
              </TouchableOpacity>

              {/* Option B: Local / Offline AI */}
              <TouchableOpacity
                style={[
                  styles.aiChoiceCard,
                  selectedAi === 'local' && styles.aiChoiceCardSelected,
                ]}
                onPress={() => {
                  setSelectedAi('local');
                  setErrorMessage(null);
                }}
              >
                <View style={styles.aiChoiceHeader}>
                  <View style={styles.radioOuter}>
                    {selectedAi === 'local' && <View style={styles.radioInner} />}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.aiChoiceTitle}>Local / Offline AI (100% Private)</Text>
                  </View>
                </View>
                <Text style={styles.aiChoiceDescription}>
                  Zero external AI calls. Deterministic scheduling runs entirely on-device with zero data sharing.
                </Text>
              </TouchableOpacity>

              <View style={styles.buttonRow}>
                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={() => {
                    setErrorMessage(null);
                    setCurrentStep('device');
                  }}
                >
                  <Text style={styles.secondaryButtonText}>Back</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.primaryButton, { flex: 1 }]}
                  onPress={() => {
                    setErrorMessage(null);
                    setCurrentStep('finish');
                  }}
                >
                  <Text style={styles.primaryButtonText}>Continue →</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {/* ==================== STEP 5: FINISH ==================== */}
          {currentStep === 'finish' && (
            <View style={styles.stepCard}>
              <View style={styles.iconCircle}>
                <Text style={styles.iconEmoji}>🎉</Text>
              </View>
              <Text style={styles.stepTitle}>Ready to Go!</Text>
              <Text style={styles.stepDescription}>
                Enable notifications so your assistant can alert you when reminders and tasks are due.
              </Text>

              <View style={styles.notificationCard}>
                <Text style={styles.notificationCardTitle}>Notification Permissions</Text>
                <Text style={styles.notificationCardBody}>
                  Required for timely sound and banner alerts.
                </Text>

                <TouchableOpacity
                  style={[
                    styles.notificationButton,
                    notificationPermissionGranted && styles.notificationButtonGranted,
                  ]}
                  onPress={handleRequestNotification}
                  disabled={isRequestingNotification || notificationPermissionGranted}
                >
                  {isRequestingNotification ? (
                    <ActivityIndicator size="small" color="#FFFFFF" />
                  ) : (
                    <Text style={styles.notificationButtonText}>
                      {notificationPermissionGranted ? '✓ Notifications Enabled' : 'Enable Notifications'}
                    </Text>
                  )}
                </TouchableOpacity>
                {notificationStatusNote && (
                  <Text
                    style={[
                      styles.notificationCardBody,
                      { marginTop: 10, marginBottom: 0, color: notificationPermissionGranted ? '#15803D' : '#64748B', fontWeight: '600' },
                    ]}
                  >
                    {notificationStatusNote}
                  </Text>
                )}
              </View>

              {/* Summary of Setup */}
              <View style={styles.summaryBox}>
                <Text style={styles.summaryTitle}>Configuration Summary</Text>
                <Text style={styles.summaryRow}>• User: <Text style={styles.summaryBold}>{displayName}</Text></Text>
                <Text style={styles.summaryRow}>• Device: <Text style={styles.summaryBold}>{deviceName}</Text></Text>
                <Text style={styles.summaryRow}>
                  • AI Engine: <Text style={styles.summaryBold}>{selectedAi === 'gemini' ? (geminiApiKey ? 'Google Gemini (Active)' : 'Google Gemini (Add key in Settings)') : 'Local Offline'}</Text>
                </Text>
                <Text style={styles.summaryRow}>
                  • Reminders: <Text style={[styles.summaryBold, { color: '#059669' }]}>Cloud Delivery Included</Text>
                </Text>
              </View>

              <View style={styles.buttonRow}>
                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={() => {
                    setErrorMessage(null);
                    setCurrentStep('ai');
                  }}
                  disabled={isSubmitting}
                >
                  <Text style={styles.secondaryButtonText}>Back</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.primaryButton, { flex: 1 }, isSubmitting && styles.buttonDisabled]}
                  onPress={handleFinishOnboarding}
                  disabled={isSubmitting}
                >
                  {isSubmitting ? (
                    <ActivityIndicator size="small" color="#FFFFFF" />
                  ) : (
                    <Text style={styles.primaryButtonText}>Finish & Start Chatting →</Text>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F8FAFC',
  },
  keyboardContainer: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    padding: 24,
    justifyContent: 'center',
  },
  stepperContainer: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
    marginBottom: 24,
  },
  stepDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#E2E8F0',
  },
  stepDotActive: {
    width: 24,
    backgroundColor: '#2563EB',
  },
  stepDotCompleted: {
    backgroundColor: '#93C5FD',
  },
  errorBanner: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
  },
  errorBannerText: {
    color: '#991B1B',
    fontSize: 13,
    textAlign: 'center',
  },
  stepCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 24,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 2,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  iconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: '#EFF6FF',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    marginBottom: 16,
  },
  iconEmoji: {
    fontSize: 32,
  },
  stepTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#0F172A',
    textAlign: 'center',
    marginBottom: 8,
  },
  stepDescription: {
    fontSize: 14,
    color: '#64748B',
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: 24,
  },
  featureList: {
    gap: 16,
    marginBottom: 28,
  },
  featureRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  featureIcon: {
    fontSize: 20,
    marginTop: 2,
  },
  featureTextContainer: {
    flex: 1,
  },
  featureTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#1E293B',
    marginBottom: 2,
  },
  featureBody: {
    fontSize: 13,
    color: '#64748B',
    lineHeight: 18,
  },
  inputGroup: {
    marginBottom: 18,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#334155',
    marginBottom: 6,
  },
  textInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    color: '#0F172A',
  },
  inputWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
  },
  textInputWithToggle: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: '#0F172A',
  },
  showHideButton: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  showHideText: {
    fontSize: 12,
    color: '#2563EB',
    fontWeight: '600',
  },
  inputHelper: {
    fontSize: 11,
    color: '#94A3B8',
    marginTop: 4,
    lineHeight: 15,
  },
  identityBadgeContainer: {
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    padding: 12,
    marginBottom: 24,
    gap: 8,
  },
  identityBadgeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  identityBadgeLabel: {
    fontSize: 12,
    color: '#64748B',
  },
  identityBadgeValue: {
    fontSize: 12,
    fontWeight: '600',
    color: '#1E293B',
  },
  aiChoiceCard: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1.5,
    borderColor: '#E2E8F0',
    borderRadius: 12,
    padding: 14,
    marginBottom: 14,
  },
  aiChoiceCardSelected: {
    borderColor: '#2563EB',
    backgroundColor: '#EFF6FF',
  },
  aiChoiceHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 6,
  },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#2563EB',
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#2563EB',
  },
  aiChoiceTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
  },
  aiChoiceBadge: {
    fontSize: 10,
    fontWeight: '700',
    color: '#1D4ED8',
    backgroundColor: '#DBEAFE',
    alignSelf: 'flex-start',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    marginTop: 2,
  },
  aiChoiceDescription: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 17,
  },
  apiKeySubSection: {
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#DBEAFE',
  },
  testButton: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: 'center',
    marginTop: 10,
  },
  testButtonText: {
    color: '#1D4ED8',
    fontWeight: '600',
    fontSize: 12,
  },
  testResultBox: {
    padding: 8,
    borderRadius: 6,
    borderWidth: 1,
    marginTop: 8,
  },
  testResultSuccess: {
    backgroundColor: '#ECFDF5',
    borderColor: '#A7F3D0',
  },
  testResultError: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
  },
  testResultText: {
    fontSize: 11,
  },
  testResultTextSuccess: {
    color: '#065F46',
  },
  testResultTextError: {
    color: '#991B1B',
  },
  notificationCard: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 10,
    padding: 14,
    marginBottom: 16,
  },
  notificationCardTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
    marginBottom: 2,
  },
  notificationCardBody: {
    fontSize: 12,
    color: '#64748B',
    marginBottom: 12,
  },
  notificationButton: {
    backgroundColor: '#2563EB',
    borderRadius: 8,
    paddingVertical: 10,
    alignItems: 'center',
  },
  notificationButtonGranted: {
    backgroundColor: '#059669',
  },
  notificationButtonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 13,
  },
  summaryBox: {
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    padding: 12,
    marginBottom: 24,
    gap: 4,
  },
  summaryTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#475569',
    marginBottom: 4,
    textTransform: 'uppercase',
  },
  summaryRow: {
    fontSize: 13,
    color: '#334155',
  },
  summaryBold: {
    fontWeight: '600',
    color: '#0F172A',
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 12,
  },
  primaryButton: {
    backgroundColor: '#2563EB',
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 14,
  },
  secondaryButton: {
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButtonText: {
    color: '#475569',
    fontWeight: '600',
    fontSize: 14,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
});
