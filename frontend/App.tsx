import React, { useEffect, useState } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  SafeAreaView,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import {
  notificationService,
  NotificationRegistrationResult,
} from './src/services/notifications';
import { envConfig } from './src/config/env';

export default function App() {
  const [registration, setRegistration] = useState<NotificationRegistrationResult>(() =>
    notificationService.getStatus()
  );
  const [isRegistering, setIsRegistering] = useState(false);
  const [notificationCount, setNotificationCount] = useState(0);
  const [lastNotificationTitle, setLastNotificationTitle] = useState<string | null>(null);

  useEffect(() => {
    // 1. Initialize foreground notification presentation handler safely
    notificationService.configureForegroundPresentation();

    // 2. Wire notification received & interaction listeners without duplicates
    const unsubscribeReceived = notificationService.addNotificationReceivedListener(
      (notification) => {
        setNotificationCount((prev) => prev + 1);
        setLastNotificationTitle(notification.request.content.title ?? 'Notification received');
      }
    );

    const unsubscribeResponse = notificationService.addNotificationResponseReceivedListener(
      (response) => {
        setLastNotificationTitle(
          response.notification.request.content.title ?? 'Interacted with notification'
        );
      }
    );

    // 3. Clean up listeners on unmount
    return () => {
      unsubscribeReceived();
      unsubscribeResponse();
    };
  }, []);

  const handleRegister = async () => {
    setIsRegistering(true);
    try {
      const result = await notificationService.registerForPushNotifications();
      setRegistration(result);
    } finally {
      setIsRegistering(false);
    }
  };

  const getStateColor = (state: NotificationRegistrationResult['state']) => {
    switch (state) {
      case 'registered':
        return '#10B981'; // Green
      case 'permission_denied':
      case 'registration_failed':
        return '#EF4444'; // Red
      case 'configuration_missing':
      case 'unsupported_environment':
        return '#F59E0B'; // Amber
      default:
        return '#6B7280'; // Gray
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Text style={styles.appTitle}>Personal AI Assistant</Text>
          <Text style={styles.subtitle}>
            Local reasoning engine with cloud-backed persistence & scheduling
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Native Infrastructure</Text>
          <Text style={styles.cardDescription}>
            Phase 4.1 establishes on-device secure credential storage and native notification
            registration lifecycle.
          </Text>

          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>Environment:</Text>
            <Text style={styles.metaValue}>{envConfig.environment}</Text>
          </View>
          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>Cloud API Base URL:</Text>
            <Text style={styles.metaValue}>{envConfig.cloudApiBaseUrl ?? 'Not configured'}</Text>
          </View>
          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>EAS Project ID:</Text>
            <Text style={styles.metaValue}>{envConfig.easProjectId ?? 'Not configured'}</Text>
          </View>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeaderRow}>
            <Text style={styles.cardTitle}>Push Notification Status</Text>
            <View
              style={[
                styles.badge,
                { backgroundColor: getStateColor(registration.state) + '20' },
              ]}
            >
              <Text
                style={[
                  styles.badgeText,
                  { color: getStateColor(registration.state) },
                ]}
              >
                {registration.state}
              </Text>
            </View>
          </View>

          {registration.error && (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{registration.error}</Text>
            </View>
          )}

          {registration.state === 'registered' && (
            <View style={styles.successBox}>
              <Text style={styles.successText}>
                Push token acquired and cached in memory. Ready for scheduled alerts.
              </Text>
            </View>
          )}

          <TouchableOpacity
            style={[styles.button, isRegistering && styles.buttonDisabled]}
            onPress={handleRegister}
            disabled={isRegistering}
          >
            {isRegistering ? (
              <ActivityIndicator color="#FFFFFF" size="small" />
            ) : (
              <Text style={styles.buttonText}>
                {registration.state === 'registered'
                  ? 'Registration Active'
                  : registration.state === 'registration_failed'
                  ? 'Retry Registration'
                  : 'Enable Push Notifications'}
              </Text>
            )}
          </TouchableOpacity>

          <Text style={styles.infoNote}>
            Note: In Expo Go on Android or simulators, notifications report an unsupported
            environment. A physical device with an EAS project ID is required for remote push.
          </Text>
        </View>

        {notificationCount > 0 && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Foreground Events</Text>
            <Text style={styles.metaLabel}>Received Count: {notificationCount}</Text>
            {lastNotificationTitle && (
              <Text style={styles.metaValue}>Last Title: {lastNotificationTitle}</Text>
            )}
          </View>
        )}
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
    padding: 24,
    paddingTop: 40,
  },
  header: {
    marginBottom: 24,
  },
  appTitle: {
    fontSize: 26,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 6,
  },
  subtitle: {
    fontSize: 14,
    color: '#64748B',
    lineHeight: 20,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 1,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1E293B',
    marginBottom: 8,
  },
  cardDescription: {
    fontSize: 13,
    color: '#64748B',
    lineHeight: 18,
    marginBottom: 12,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 6,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
  },
  metaLabel: {
    fontSize: 13,
    color: '#64748B',
  },
  metaValue: {
    fontSize: 13,
    fontWeight: '500',
    color: '#1E293B',
  },
  badge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  badgeText: {
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  errorBox: {
    backgroundColor: '#FEF2F2',
    padding: 10,
    borderRadius: 8,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#FEE2E2',
  },
  errorText: {
    color: '#DC2626',
    fontSize: 13,
    lineHeight: 18,
  },
  successBox: {
    backgroundColor: '#ECFDF5',
    padding: 10,
    borderRadius: 8,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#D1FAE5',
  },
  successText: {
    color: '#059669',
    fontSize: 13,
    lineHeight: 18,
  },
  button: {
    backgroundColor: '#2563EB',
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 4,
    marginBottom: 8,
  },
  buttonDisabled: {
    backgroundColor: '#93C5FD',
  },
  buttonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 14,
  },
  infoNote: {
    fontSize: 12,
    color: '#94A3B8',
    lineHeight: 16,
    marginTop: 6,
  },
});
