import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { QRCodeView } from '../components/QRCodeView';
import { pairingService, PairingSessionData } from '../services/pairingService';

interface DeviceLoginScreenProps {
  onLoginSuccess: (syncData: { displayName: string; timezone: string }) => void;
  onSkipStandalone: () => void;
}

export const DeviceLoginScreen: React.FC<DeviceLoginScreenProps> = ({
  onLoginSuccess,
  onSkipStandalone,
}) => {
  const [session, setSession] = useState<PairingSessionData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isExpired, setIsExpired] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  const initSession = async () => {
    setIsLoading(true);
    setIsExpired(false);
    setErrorMessage(null);
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const data = await pairingService.createPairingSession();
      setSession(data);
      setIsLoading(false);

      // Start polling
      pairingService.pollPairingStatus(
        data.pairingToken,
        (sync) => {
          onLoginSuccess(sync);
        },
        () => {
          setIsExpired(true);
        },
        controller.signal
      );
    } catch (err) {
      setIsLoading(false);
      setErrorMessage(
        err instanceof Error ? err.message : 'Could not reach cloud pairing service.'
      );
    }
  };

  useEffect(() => {
    initSession();
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  const handleCopyCode = () => {
    if (!session?.pairingCode) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(session.pairingCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.brandTitle}>Personal AI Assistant</Text>
          <Text style={styles.brandSubtitle}>
            Local-first intelligence, accountless cryptographic device pairing
          </Text>
        </View>

        {/* Pairing Card */}
        <View style={styles.card}>
          <View style={styles.leftCol}>
            <Text style={styles.cardHeading}>Log in via Device Pairing</Text>
            <Text style={styles.cardSubheading}>
              To use Personal Assistant on this computer without passwords or accounts:
            </Text>

            <View style={styles.stepList}>
              <View style={styles.stepItem}>
                <View style={styles.stepNumberBadge}>
                  <Text style={styles.stepNumberText}>1</Text>
                </View>
                <Text style={styles.stepText}>
                  Open <Text style={styles.bold}>Personal Assistant</Text> on your phone
                </Text>
              </View>

              <View style={styles.stepItem}>
                <View style={styles.stepNumberBadge}>
                  <Text style={styles.stepNumberText}>2</Text>
                </View>
                <Text style={styles.stepText}>
                  Go to <Text style={styles.bold}>Settings (⚙️)</Text> &rarr;{' '}
                  <Text style={styles.bold}>Device & User Identity</Text>
                </Text>
              </View>

              <View style={styles.stepItem}>
                <View style={styles.stepNumberBadge}>
                  <Text style={styles.stepNumberText}>3</Text>
                </View>
                <Text style={styles.stepText}>
                  Tap <Text style={styles.bold}>Link New Companion Device</Text>
                </Text>
              </View>

              <View style={styles.stepItem}>
                <View style={styles.stepNumberBadge}>
                  <Text style={styles.stepNumberText}>4</Text>
                </View>
                <Text style={styles.stepText}>
                  Scan the QR code or enter code{' '}
                  <Text style={styles.codeHighlight}>
                    {session?.pairingCode || 'PA-XXXX'}
                  </Text>
                </Text>
              </View>
            </View>

            {/* Manual Code Box */}
            {session && (
              <View style={styles.codeBoxContainer}>
                <Text style={styles.codeBoxLabel}>PAIRING CODE:</Text>
                <View style={styles.codeRow}>
                  <Text style={styles.codeBoxText}>{session.pairingCode}</Text>
                  <TouchableOpacity style={styles.copyBtn} onPress={handleCopyCode}>
                    <Text style={styles.copyBtnText}>
                      {copied ? '✓ Copied' : 'Copy Code'}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {/* Skip Option */}
            <TouchableOpacity style={styles.skipBtn} onPress={onSkipStandalone}>
              <Text style={styles.skipBtnText}>
                Use standalone on this computer without linking phone &rarr;
              </Text>
            </TouchableOpacity>
          </View>

          {/* Right Col: QR Code */}
          <View style={styles.rightCol}>
            {isLoading ? (
              <View style={styles.qrPlaceholder}>
                <ActivityIndicator size="large" color="#2563EB" />
                <Text style={styles.loadingQrText}>Generating pairing keys...</Text>
              </View>
            ) : errorMessage ? (
              <View style={styles.qrPlaceholder}>
                <Text style={styles.errorText}>{errorMessage}</Text>
                <TouchableOpacity style={styles.retryBtn} onPress={initSession}>
                  <Text style={styles.retryBtnText}>Retry Connection</Text>
                </TouchableOpacity>
              </View>
            ) : isExpired ? (
              <View style={styles.qrPlaceholder}>
                <Text style={styles.expiredTitle}>QR Code Expired</Text>
                <Text style={styles.expiredSub}>
                  For security, pairing codes expire after 5 minutes.
                </Text>
                <TouchableOpacity style={styles.refreshBtn} onPress={initSession}>
                  <Text style={styles.refreshBtnText}>🔄 Generate New QR Code</Text>
                </TouchableOpacity>
              </View>
            ) : session ? (
              <View style={styles.qrWrapper}>
                <QRCodeView value={session.pairingCode} size={220} />
                <View style={styles.statusIndicator}>
                  <ActivityIndicator size="small" color="#2563EB" />
                  <Text style={styles.statusText}>Waiting for phone approval...</Text>
                </View>
              </View>
            ) : null}
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#0F172A',
  },
  scrollContent: {
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '100%',
  },
  header: {
    alignItems: 'center',
    marginBottom: 32,
  },
  brandTitle: {
    fontSize: 26,
    fontWeight: '800',
    color: '#FFFFFF',
    letterSpacing: -0.5,
  },
  brandSubtitle: {
    fontSize: 14,
    color: '#94A3B8',
    marginTop: 6,
    textAlign: 'center',
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 36,
    maxWidth: 880,
    width: '100%',
    flexDirection: Platform.OS === 'web' ? 'row' : 'column',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.15,
    shadowRadius: 24,
    elevation: 8,
    gap: 36,
  },
  leftCol: {
    flex: 1.2,
    justifyContent: 'center',
  },
  rightCol: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderLeftWidth: Platform.OS === 'web' ? 1 : 0,
    borderLeftColor: '#E2E8F0',
    paddingLeft: Platform.OS === 'web' ? 36 : 0,
    paddingTop: Platform.OS === 'web' ? 0 : 24,
    borderTopWidth: Platform.OS === 'web' ? 0 : 1,
    borderTopColor: '#E2E8F0',
  },
  cardHeading: {
    fontSize: 22,
    fontWeight: '700',
    color: '#0F172A',
  },
  cardSubheading: {
    fontSize: 14,
    color: '#64748B',
    marginTop: 6,
    marginBottom: 20,
    lineHeight: 20,
  },
  stepList: {
    gap: 14,
  },
  stepItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  stepNumberBadge: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#EFF6FF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepNumberText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#2563EB',
  },
  stepText: {
    fontSize: 14,
    color: '#334155',
    flex: 1,
    lineHeight: 20,
  },
  bold: {
    fontWeight: '700',
    color: '#0F172A',
  },
  codeHighlight: {
    fontWeight: '800',
    color: '#2563EB',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 4,
    borderRadius: 4,
  },
  codeBoxContainer: {
    marginTop: 24,
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  codeBoxLabel: {
    fontSize: 11,
    fontWeight: '700',
    color: '#64748B',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  codeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  codeBoxText: {
    fontSize: 20,
    fontWeight: '800',
    color: '#0F172A',
    letterSpacing: 1.5,
  },
  copyBtn: {
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  copyBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#2563EB',
  },
  skipBtn: {
    marginTop: 20,
    alignSelf: 'flex-start',
  },
  skipBtnText: {
    fontSize: 13,
    color: '#64748B',
    textDecorationLine: 'underline',
  },
  qrPlaceholder: {
    width: 240,
    height: 240,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F8FAFC',
    borderRadius: 16,
    padding: 20,
  },
  loadingQrText: {
    marginTop: 12,
    fontSize: 13,
    color: '#64748B',
  },
  errorText: {
    fontSize: 13,
    color: '#DC2626',
    textAlign: 'center',
    marginBottom: 12,
  },
  retryBtn: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
  },
  retryBtnText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 13,
  },
  expiredTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#B45309',
    marginBottom: 6,
  },
  expiredSub: {
    fontSize: 12,
    color: '#78350F',
    textAlign: 'center',
    marginBottom: 16,
  },
  refreshBtn: {
    backgroundColor: '#D97706',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
  },
  refreshBtnText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 13,
  },
  qrWrapper: {
    alignItems: 'center',
    gap: 16,
  },
  statusIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusText: {
    fontSize: 13,
    color: '#64748B',
  },
});
