import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TextInput,
  TouchableOpacity,
  FlatList,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LocalMessage, LocalConversation, LocalProposal, DeliveryMethod } from '../db/types';
import { chatPipelineService } from '../services/chatPipeline';
import { privacyPolicyService } from '../services/privacyPolicy';
import { proposalService } from '../services/proposalService';
import { proposalExecutionService } from '../services/proposalExecutionService';
import { voiceService, VoiceStateSnapshot } from '../services/voiceService';
import { ttsService, TtsState } from '../services/ttsService';
import { ProposalCard } from '../components/ProposalCard';
import { MarkdownText } from '../components/MarkdownText';

interface ChatScreenProps {
  onOpenSettings: () => void;
  onOpenDiagnostics?: () => void;
}

export function ChatScreen({ onOpenSettings }: ChatScreenProps) {
  const [conversation, setConversation] = useState<LocalConversation | null>(null);
  const [messages, setMessages] = useState<LocalMessage[]>([]);
  const [proposals, setProposals] = useState<LocalProposal[]>([]);
  const [inputText, setInputText] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);
  const [strictPrivacyActive, setStrictPrivacyActive] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<VoiceStateSnapshot>(() => voiceService.getState());
  const [ttsState, setTtsState] = useState<TtsState>(() => ttsService.getState());

  const flatListRef = useRef<FlatList>(null);
  const isSubmittingRef = useRef(false);

  // Load conversation and messages on mount or resume
  const loadConversationData = useCallback(async () => {
    try {
      setIsLoadingHistory(true);
      setErrorMessage(null);

      // Check current privacy status
      const isStrict = await privacyPolicyService.isStrictPrivacyModeEnabled();
      setStrictPrivacyActive(isStrict);

      // Get or create active conversation
      const activeConv = await chatPipelineService.getOrCreateDefaultConversation();
      setConversation(activeConv);

      // Load chronological messages & active proposals
      const msgs = await chatPipelineService.getMessages(activeConv.id);
      setMessages(msgs);

      const props = await chatPipelineService.getProposals(activeConv.id);
      setProposals(props);
    } catch (err) {
      setErrorMessage('Failed to load local conversation history from SQLite.');
    } finally {
      setIsLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    loadConversationData();
  }, [loadConversationData]);

  useEffect(() => {
    const unsubscribeVoice = voiceService.subscribe(setVoiceState);
    const unsubscribeTts = ttsService.subscribe(setTtsState);
    void ttsService.isAutoSpeakEnabled();

    return () => {
      unsubscribeVoice();
      unsubscribeTts();
      void ttsService.stop();
      void voiceService.cancelListening();
    };
  }, []);

  // Handle starting a new conversation
  const handleNewConversation = async () => {
    if (isProcessing) return;
    try {
      setIsLoadingHistory(true);
      const newConv = await chatPipelineService.createNewConversation();
      setConversation(newConv);
      setMessages([]);
      setProposals([]);
      setInputText('');
      setErrorMessage(null);
    } catch {
      setErrorMessage('Could not create new conversation in local database.');
    } finally {
      setIsLoadingHistory(false);
    }
  };

  // Shared message submission for both text and voice transcripts
  const submitMessageText = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || isProcessing || isSubmittingRef.current || !conversation) {
      return;
    }

    // Stop any active TTS playback before processing a new user turn
    void ttsService.stop();

    // Lock against duplicate submission
    isSubmittingRef.current = true;
    setIsProcessing(true);
    setErrorMessage(null);

    try {
      const result = await chatPipelineService.processMessage(conversation.id, trimmed, {
        stageAsProposal: true,
      });

      // Append persisted user & assistant messages
      setMessages((prev) => {
        const existingIds = new Set(prev.map((m) => m.id));
        const toAdd: LocalMessage[] = [];
        if (!existingIds.has(result.userMessage.id)) {
          toAdd.push(result.userMessage);
        }
        if (!existingIds.has(result.assistantMessage.id)) {
          toAdd.push(result.assistantMessage);
        }
        return [...prev, ...toAdd];
      });

      // If a proposal was generated, stage it in state
      if (result.proposal) {
        setProposals((prev) => {
          const filtered = prev.filter((p) => p.id !== result.proposal!.id);
          return [...filtered, result.proposal!];
        });
      }

      // Scroll to bottom
      setTimeout(() => {
        flatListRef.current?.scrollToEnd({ animated: true });
      }, 100);

      // Auto-speak assistant response if enabled
      const autoSpeak = await ttsService.isAutoSpeakEnabled();
      if (autoSpeak) {
        void ttsService.speak(result.assistantMessage.content, result.assistantMessage.id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error processing request';
      setErrorMessage(`Request failed: ${msg}`);
    } finally {
      setIsProcessing(false);
      isSubmittingRef.current = false;
    }
  };

  // Handle sending a text message
  const handleSend = async () => {
    const trimmed = inputText.trim();
    if (!trimmed || isProcessing || isSubmittingRef.current || !conversation) {
      return;
    }
    setInputText('');
    await submitMessageText(trimmed);
  };

  // Handle starting/stopping voice input
  const handleToggleRecording = async () => {
    if (isProcessing) return;

    if (voiceState.recordingState === 'listening') {
      const result = await voiceService.stopListening();
      const transcript = result.transcript.trim();
      if (transcript.length > 0) {
        await submitMessageText(transcript);
      }
      return;
    }

    if (voiceState.recordingState === 'idle' || voiceState.recordingState === 'error') {
      // Immediately interrupt TTS so assistant audio never bleeds into mic
      await ttsService.stop();
      setErrorMessage(null);
      const startResult = await voiceService.startListening();
      if (!startResult.started && startResult.error) {
        setErrorMessage(startResult.error);
      }
    }
  };

  const handleToggleAutoSpeak = async () => {
    const next = !ttsState.autoSpeakEnabled;
    if (!next) {
      await ttsService.stop();
    }
    await ttsService.setAutoSpeakEnabled(next);
  };

  const handleSpeakMessage = async (message: LocalMessage) => {
    if (ttsState.isSpeaking && ttsState.activeMessageId === message.id) {
      await ttsService.stop();
      return;
    }
    await ttsService.speak(message.content, message.id);
  };

  // Handle keyboard events (Enter to send, Shift+Enter for new line on web)
  const handleKeyDown = (e: any) => {
    if (Platform.OS === 'web') {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    }
  };

  // Human Approval Gate: Approve proposal
  const handleApproveProposal = async (proposalId: string, version: number) => {
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      const execResult = await proposalExecutionService.approveAndExecute(proposalId, version);

      // Update proposal state
      setProposals((prev) =>
        prev.map((p) => (p.id === proposalId ? execResult.proposal : p))
      );

      // Display truthful execution result in chat
      if (conversation) {
        await chatPipelineService.getMessages(conversation.id).then(setMessages);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsProcessing(false);
    }
  };

  // Human Approval Gate: Reject proposal
  const handleRejectProposal = async (proposalId: string, version: number) => {
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      const rejectedProp = await proposalService.rejectProposal(proposalId, version);
      setProposals((prev) =>
        prev.map((p) => (p.id === proposalId ? rejectedProp : p))
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsProcessing(false);
    }
  };

  // Human Approval Gate: Edit proposal parameters
  const handleEditProposal = async (
    proposalId: string,
    currentVersion: number,
    edits: {
      title?: string;
      scheduledAt?: string;
      deliveryMethod?: DeliveryMethod;
    }
  ) => {
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      const revised = await proposalService.editProposal(proposalId, currentVersion, edits);
      setProposals((prev) =>
        prev.map((p) => (p.id === proposalId ? revised : p))
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsProcessing(false);
    }
  };

  // Human Approval Gate: Retry partial failure
  const handleRetryProposal = async (proposalId: string) => {
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      const retried = await proposalExecutionService.retryFailedProposal(proposalId);
      setProposals((prev) =>
        prev.map((p) => (p.id === proposalId ? retried.proposal : p))
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsProcessing(false);
    }
  };

  const getRouteBadge = (route: string | null | undefined) => {
    if (!route) return null;
    if (route === 'deterministic') {
      return {
        label: 'Local / Deterministic',
        color: '#15803D',
        bg: '#DCFCE7',
      };
    }
    if (route === 'gemini') {
      return {
        label: 'Gemini / External',
        color: '#7C3AED',
        bg: '#EDE9FE',
      };
    }
    if (route === 'local') {
      return {
        label: 'Local / Privacy Blocked',
        color: '#D97706',
        bg: '#FEF3C7',
      };
    }
    if (route === 'gemini_error') {
      return {
        label: 'External Error',
        color: '#DC2626',
        bg: '#FEE2E2',
      };
    }
    return {
      label: route,
      color: '#475569',
      bg: '#F1F5F9',
    };
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <KeyboardAvoidingView
        style={styles.keyboardContainer}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {/* Header Bar */}
        <View style={styles.header}>
          <View style={styles.headerTitleRow}>
            <View>
              <Text style={styles.title}>Personal AI Assistant</Text>
              <TouchableOpacity
                style={[
                  styles.privacyPill,
                  strictPrivacyActive ? styles.privacyPillActive : styles.privacyPillInactive,
                ]}
                onPress={onOpenSettings}
              >
                <Text
                  style={[
                    styles.privacyPillText,
                    strictPrivacyActive ? styles.privacyTextActive : styles.privacyTextInactive,
                  ]}
                >
                  {strictPrivacyActive ? '🛡️ Strict Privacy ON' : '🌐 External AI Allowed'}
                </Text>
              </TouchableOpacity>
            </View>
            <View style={styles.headerButtons}>
              <TouchableOpacity
                style={styles.headerIconButton}
                onPress={handleToggleAutoSpeak}
                accessibilityLabel={
                  ttsState.autoSpeakEnabled ? 'Mute auto-speak' : 'Enable auto-speak'
                }
              >
                <Text style={styles.headerButtonText}>
                  {ttsState.autoSpeakEnabled ? '🔊' : '🔇'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.headerIconButton}
                onPress={handleNewConversation}
                disabled={isProcessing}
              >
                <Text style={styles.headerButtonText}>+ New</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.headerIconButton} onPress={onOpenSettings}>
                <Text style={styles.headerButtonText}>⚙️ Settings</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>

        {/* Global Error Banner */}
        {errorMessage && (
          <View style={styles.errorBanner}>
            <Text style={styles.errorBannerText}>{errorMessage}</Text>
          </View>
        )}

        {/* Message List */}
        {isLoadingHistory ? (
          <View style={styles.centered}>
            <ActivityIndicator size="large" color="#2563EB" />
            <Text style={styles.loadingText}>Loading local conversation...</Text>
          </View>
        ) : (
          <FlatList
            ref={flatListRef}
            data={messages}
            keyExtractor={(item) => item.id}
            style={styles.messageListContainer}
            contentContainerStyle={styles.messageList}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            onContentSizeChange={() => flatListRef.current?.scrollToEnd({ animated: true })}
            ListEmptyComponent={
              <View style={styles.emptyState}>
                <Text style={styles.emptyStateTitle}>Welcome to your local AI Assistant</Text>
                <Text style={styles.emptyStateSubtitle}>
                  Try a command or question:
                </Text>
                <View style={styles.examplePills}>
                  <Text style={styles.exampleText}>• "Remind me to study at 7 PM"</Text>
                  <Text style={styles.exampleText}>• "Remind me to call mom in 30 minutes"</Text>
                  <Text style={styles.exampleText}>• "Show my reminders"</Text>
                  <Text style={styles.exampleText}>• "Remember that I like black coffee"</Text>
                  <Text style={styles.exampleText}>• "What do you remember?"</Text>
                </View>
              </View>
            }
            renderItem={({ item, index }) => {
              const isUser = item.role === 'user';
              const badge = getRouteBadge(item.route);

              // Find associated proposal if this is an assistant message
              const matchedProposal = !isUser
                ? proposals.find((p) => p.message_id === item.id) ||
                  (index === messages.length - 1 && proposals.length > 0 && !proposals.find(p => p.message_id)
                    ? proposals[proposals.length - 1]
                    : undefined)
                : undefined;

              return (
                <View
                  style={[
                    styles.messageRow,
                    isUser ? styles.messageRowUser : styles.messageRowAssistant,
                  ]}
                >
                  <View
                    style={[
                      styles.bubble,
                      isUser ? styles.bubbleUser : styles.bubbleAssistant,
                    ]}
                  >
                    <MarkdownText
                      content={item.content}
                      isUser={isUser}
                      baseStyle={[
                        styles.bubbleText,
                        isUser ? styles.bubbleTextUser : styles.bubbleTextAssistant,
                      ]}
                    />

                    {!isUser && (
                      <View style={styles.assistantMetaRow}>
                        {badge ? (
                          <View style={[styles.routeBadge, { backgroundColor: badge.bg }]}>
                            <Text style={[styles.routeBadgeText, { color: badge.color }]}>
                              {badge.label}
                            </Text>
                          </View>
                        ) : (
                          <View />
                        )}
                        <TouchableOpacity
                          style={styles.speakButton}
                          onPress={() => handleSpeakMessage(item)}
                        >
                          <Text style={styles.speakButtonText}>
                            {ttsState.isSpeaking && ttsState.activeMessageId === item.id
                              ? '⏹ Stop'
                              : '🔊 Speak'}
                          </Text>
                        </TouchableOpacity>
                      </View>
                    )}

                    <Text
                      style={[
                        styles.timestamp,
                        isUser ? styles.timestampUser : styles.timestampAssistant,
                      ]}
                    >
                      {new Date(item.created_at).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </Text>

                    {matchedProposal && (
                      <ProposalCard
                        proposal={matchedProposal}
                        onApprove={handleApproveProposal}
                        onReject={handleRejectProposal}
                        onEdit={handleEditProposal}
                        onRetry={handleRetryProposal}
                        isProcessing={isProcessing}
                      />
                    )}
                  </View>
                </View>
              );
            }}
          />
        )}

        {/* Processing Indicator */}
        {isProcessing && (
          <View style={styles.processingRow}>
            <ActivityIndicator size="small" color="#2563EB" />
            <Text style={styles.processingText}>Processing locally...</Text>
          </View>
        )}

        {/* Voice Recording Indicator Bar */}
        {(voiceState.recordingState === 'listening' ||
          voiceState.recordingState === 'processing') && (
          <View style={styles.recordingBar}>
            <View style={styles.recordingDot} />
            <Text style={styles.recordingText} numberOfLines={2}>
              {voiceState.recordingState === 'processing'
                ? 'Finalizing transcript...'
                : voiceState.interimTranscript || 'Listening...'}
            </Text>
            <TouchableOpacity
              style={styles.recordingCancelButton}
              onPress={() => void voiceService.cancelListening()}
            >
              <Text style={styles.recordingCancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Input Bar */}
        <View style={styles.inputContainer}>
          <TouchableOpacity
            style={[
              styles.micButton,
              voiceState.recordingState === 'listening' && styles.micButtonActive,
              isProcessing && styles.micButtonDisabled,
            ]}
            onPress={handleToggleRecording}
            disabled={isProcessing}
            accessibilityLabel={
              voiceState.recordingState === 'listening'
                ? 'Stop voice recording'
                : 'Start voice recording'
            }
          >
            <Text style={styles.micButtonText}>
              {voiceState.recordingState === 'listening' ? '⏹' : '🎤'}
            </Text>
          </TouchableOpacity>
          <TextInput
            style={styles.textInput}
            placeholder="Type a reminder or message..."
            placeholderTextColor="#94A3B8"
            value={inputText}
            onChangeText={setInputText}
            editable={!isProcessing}
            multiline
            maxLength={1000}
            onKeyPress={(e) => {
              if (Platform.OS === 'web') {
                const ne = e.nativeEvent as any;
                if (ne?.key === 'Enter' && !ne?.shiftKey) {
                  e.preventDefault?.();
                  handleSend();
                }
              }
            }}
            {...(Platform.OS === 'web' ? { onKeyDown: handleKeyDown } : {})}
          />
          <TouchableOpacity
            style={[
              styles.sendButton,
              (isProcessing || inputText.trim().length === 0) && styles.sendButtonDisabled,
            ]}
            onPress={handleSend}
            disabled={isProcessing || inputText.trim().length === 0}
          >
            {isProcessing ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <Text style={styles.sendButtonText}>Send</Text>
            )}
          </TouchableOpacity>
        </View>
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
  header: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  headerTitleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
    color: '#0F172A',
  },
  privacyPill: {
    marginTop: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 12,
    alignSelf: 'flex-start',
  },
  privacyPillActive: {
    backgroundColor: '#DCFCE7',
  },
  privacyPillInactive: {
    backgroundColor: '#FEF3C7',
  },
  privacyPillText: {
    fontSize: 11,
    fontWeight: '600',
  },
  privacyTextActive: {
    color: '#15803D',
  },
  privacyTextInactive: {
    color: '#B45309',
  },
  headerButtons: {
    flexDirection: 'row',
    gap: 8,
  },
  headerIconButton: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  headerButtonText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#334155',
  },
  errorBanner: {
    backgroundColor: '#FEE2E2',
    padding: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#FCA5A5',
  },
  errorBannerText: {
    fontSize: 12,
    color: '#B91C1C',
    textAlign: 'center',
  },
  centered: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 12,
  },
  loadingText: {
    fontSize: 14,
    color: '#64748B',
  },
  messageListContainer: {
    flex: 1,
  },
  messageList: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    flexGrow: 1,
  },
  emptyState: {
    alignItems: 'center',
    marginTop: 40,
    paddingHorizontal: 20,
  },
  emptyStateTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#1E293B',
    marginBottom: 6,
  },
  emptyStateSubtitle: {
    fontSize: 13,
    color: '#64748B',
    marginBottom: 16,
  },
  examplePills: {
    backgroundColor: '#FFFFFF',
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
    width: '100%',
  },
  exampleText: {
    fontSize: 13,
    color: '#475569',
  },
  messageRow: {
    marginVertical: 4,
    flexDirection: 'row',
  },
  messageRowUser: {
    justifyContent: 'flex-end',
  },
  messageRowAssistant: {
    justifyContent: 'flex-start',
  },
  bubble: {
    maxWidth: Platform.OS === 'web' ? '88%' : '82%',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 16,
  },
  bubbleUser: {
    backgroundColor: '#2563EB',
    borderBottomRightRadius: 4,
  },
  bubbleAssistant: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderBottomLeftRadius: 4,
  },
  bubbleText: {
    fontSize: 14,
    lineHeight: 20,
  },
  bubbleTextUser: {
    color: '#FFFFFF',
  },
  bubbleTextAssistant: {
    color: '#0F172A',
  },
  routeBadge: {
    alignSelf: 'flex-start',
    marginTop: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  routeBadgeText: {
    fontSize: 10,
    fontWeight: '700',
  },
  timestamp: {
    fontSize: 10,
    marginTop: 4,
    alignSelf: 'flex-end',
  },
  timestampUser: {
    color: '#BFDBFE',
  },
  timestampAssistant: {
    color: '#94A3B8',
  },
  processingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    gap: 8,
  },
  processingText: {
    fontSize: 12,
    color: '#64748B',
  },
  inputContainer: {
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    alignItems: 'center',
    gap: 8,
  },
  textInput: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 14,
    maxHeight: 100,
    color: '#0F172A',
  },
  sendButton: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sendButtonDisabled: {
    backgroundColor: '#93C5FD',
  },
  sendButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  assistantMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 6,
    gap: 8,
  },
  speakButton: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  speakButtonText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#334155',
  },
  recordingBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderTopWidth: 1,
    borderTopColor: '#FECACA',
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 8,
  },
  recordingDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#DC2626',
  },
  recordingText: {
    flex: 1,
    fontSize: 13,
    color: '#991B1B',
    fontWeight: '500',
  },
  recordingCancelButton: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#FCA5A5',
  },
  recordingCancelText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#B91C1C',
  },
  micButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    justifyContent: 'center',
    alignItems: 'center',
  },
  micButtonActive: {
    backgroundColor: '#DC2626',
    borderColor: '#DC2626',
  },
  micButtonDisabled: {
    opacity: 0.5,
  },
  micButtonText: {
    fontSize: 16,
  },
});
