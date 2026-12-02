import { Platform } from 'react-native';
import { PrivacyPolicyService, privacyPolicyService } from './privacyPolicy';

export type VoicePermissionStatus = 'granted' | 'denied' | 'undetermined' | 'unavailable';

export type VoiceRecordingState =
  | 'idle'
  | 'requesting_permission'
  | 'listening'
  | 'processing'
  | 'error';

export interface VoiceStateSnapshot {
  recordingState: VoiceRecordingState;
  permissionStatus: VoicePermissionStatus;
  interimTranscript: string;
  finalTranscript: string;
  error: string | null;
  isAvailable: boolean;
}

export interface VoiceTranscriptionResult {
  transcript: string;
  source: 'on_device' | 'cloud_stt' | 'none';
  blockedByPrivacy: boolean;
  error?: string;
}

export interface VoiceAdapterCallbacks {
  onInterimResult: (text: string) => void;
  onFinalResult: (text: string) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}

export interface VoiceAdapter {
  isAvailable(): boolean;
  requestPermission(): Promise<VoicePermissionStatus>;
  start(callbacks: VoiceAdapterCallbacks): Promise<void>;
  stop(): Promise<void>;
  abort(): Promise<void>;
}

interface WebSpeechRecognitionEvent {
  resultIndex?: number;
  results?: ArrayLike<{
    isFinal?: boolean;
    0?: { transcript?: string };
  }>;
}

interface WebSpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: WebSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type WebSpeechRecognitionConstructor = new () => WebSpeechRecognitionInstance;

interface ExpoSpeechRecognitionModuleLike {
  requestPermissionsAsync?: () => Promise<{ granted?: boolean; status?: string }>;
  isRecognitionAvailable?: () => boolean;
  start?: (options?: Record<string, unknown>) => void;
  stop?: () => void;
  abort?: () => void;
  addListener?: (
    eventName: string,
    listener: (event: Record<string, unknown>) => void
  ) => { remove?: () => void } | void;
}

function getWebSpeechRecognitionConstructor(): WebSpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const win = window as unknown as Record<string, unknown>;
  const ctor = (win.SpeechRecognition ?? win.webkitSpeechRecognition) as
    | WebSpeechRecognitionConstructor
    | undefined;
  return typeof ctor === 'function' ? ctor : null;
}

function loadNativeSpeechRecognitionModule(): ExpoSpeechRecognitionModuleLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require('expo-speech-recognition') as {
      ExpoSpeechRecognitionModule?: ExpoSpeechRecognitionModuleLike;
    };
    const mod = pkg?.ExpoSpeechRecognitionModule;
    if (mod && typeof mod.start === 'function' && typeof mod.stop === 'function') {
      return mod;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Default platform-aware VoiceAdapter using Web Speech API on Web and
 * `expo-speech-recognition` on iOS/Android, degrading gracefully when unavailable.
 */
export class DefaultVoiceAdapter implements VoiceAdapter {
  private webRecognition: WebSpeechRecognitionInstance | null = null;
  private nativeSubscriptions: Array<{ remove?: () => void }> = [];

  isAvailable(): boolean {
    if (Platform.OS === 'web') {
      return getWebSpeechRecognitionConstructor() !== null;
    }
    const nativeMod = loadNativeSpeechRecognitionModule();
    if (!nativeMod) {
      return false;
    }
    if (typeof nativeMod.isRecognitionAvailable === 'function') {
      try {
        return Boolean(nativeMod.isRecognitionAvailable());
      } catch {
        return false;
      }
    }
    return true;
  }

  async requestPermission(): Promise<VoicePermissionStatus> {
    if (!this.isAvailable()) {
      return 'unavailable';
    }
    if (Platform.OS === 'web') {
      return 'granted';
    }
    const nativeMod = loadNativeSpeechRecognitionModule();
    if (!nativeMod || typeof nativeMod.requestPermissionsAsync !== 'function') {
      return 'unavailable';
    }
    try {
      const res = await nativeMod.requestPermissionsAsync();
      return res?.granted ? 'granted' : 'denied';
    } catch {
      return 'denied';
    }
  }

  async start(callbacks: VoiceAdapterCallbacks): Promise<void> {
    if (Platform.OS === 'web') {
      const SpeechCtor = getWebSpeechRecognitionConstructor();
      if (!SpeechCtor) {
        throw new Error('SpeechRecognition is not supported in this browser.');
      }
      const recognition = new SpeechCtor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = 'en-US';

      recognition.onresult = (event) => {
        if (!event?.results) return;
        let interim = '';
        let finalText = '';
        for (let i = 0; i < event.results.length; i += 1) {
          const item = event.results[i];
          const text = item?.[0]?.transcript ?? '';
          if (item?.isFinal) {
            finalText += text;
          } else {
            interim += text;
          }
        }
        if (interim) callbacks.onInterimResult(interim);
        if (finalText) callbacks.onFinalResult(finalText);
      };

      recognition.onerror = (event) => {
        callbacks.onError(event?.message || event?.error || 'Speech recognition error');
      };

      recognition.onend = () => {
        callbacks.onEnd();
      };

      this.webRecognition = recognition;
      recognition.start();
      return;
    }

    const nativeMod = loadNativeSpeechRecognitionModule();
    if (!nativeMod || typeof nativeMod.start !== 'function') {
      throw new Error('On-device speech recognition module is unavailable.');
    }

    this.clearNativeSubscriptions();
    if (typeof nativeMod.addListener === 'function') {
      const resultSub = nativeMod.addListener('result', (event) => {
        const results = event?.results as Array<{ transcript?: string }> | undefined;
        const transcript = results?.[0]?.transcript ?? '';
        const isFinal = Boolean(event?.isFinal);
        if (isFinal) {
          callbacks.onFinalResult(transcript);
        } else {
          callbacks.onInterimResult(transcript);
        }
      });
      const errorSub = nativeMod.addListener('error', (event) => {
        const message =
          typeof event?.message === 'string'
            ? event.message
            : typeof event?.error === 'string'
              ? event.error
              : 'Speech recognition error';
        callbacks.onError(message);
      });
      const endSub = nativeMod.addListener('end', () => {
        this.clearNativeSubscriptions();
        callbacks.onEnd();
      });

      for (const sub of [resultSub, errorSub, endSub]) {
        if (sub && typeof sub.remove === 'function') {
          this.nativeSubscriptions.push(sub);
        }
      }
    }

    nativeMod.start({
      lang: 'en-US',
      interimResults: true,
      requiresOnDeviceRecognition: true,
    });
  }

  async stop(): Promise<void> {
    if (Platform.OS === 'web') {
      try {
        this.webRecognition?.stop();
      } catch {
        // Ignore stop errors if recognition already ended
      }
      return;
    }
    const nativeMod = loadNativeSpeechRecognitionModule();
    try {
      nativeMod?.stop?.();
    } catch {
      // Ignore stop errors
    }
  }

  async abort(): Promise<void> {
    if (Platform.OS === 'web') {
      try {
        this.webRecognition?.abort();
      } catch {
        // Ignore abort errors
      }
      this.webRecognition = null;
      return;
    }
    const nativeMod = loadNativeSpeechRecognitionModule();
    try {
      nativeMod?.abort?.();
    } catch {
      // Ignore abort errors
    } finally {
      this.clearNativeSubscriptions();
    }
  }

  private clearNativeSubscriptions(): void {
    for (const sub of this.nativeSubscriptions) {
      try {
        sub.remove?.();
      } catch {
        // Ignore listener cleanup errors
      }
    }
    this.nativeSubscriptions = [];
  }
}

/**
 * Privacy-enforced voice input & speech-to-text service.
 * Guarantees on-device STT by default and blocks external/cloud audio
 * transmission whenever Strict Privacy Mode is active (ADR-007).
 */
export class VoiceService {
  private adapter: VoiceAdapter;
  private privacyPolicy: PrivacyPolicyService;
  private cloudTranscriber?: (audioUri: string) => Promise<string>;
  private listeners = new Set<(state: VoiceStateSnapshot) => void>();
  private state: VoiceStateSnapshot;
  private sessionId = 0;
  private isStarting = false;

  constructor(
    adapter?: VoiceAdapter,
    privacyPolicy?: PrivacyPolicyService,
    cloudTranscriber?: (audioUri: string) => Promise<string>
  ) {
    this.adapter = adapter ?? new DefaultVoiceAdapter();
    this.privacyPolicy = privacyPolicy ?? privacyPolicyService;
    this.cloudTranscriber = cloudTranscriber;
    this.state = {
      recordingState: 'idle',
      permissionStatus: this.adapter.isAvailable() ? 'undetermined' : 'unavailable',
      interimTranscript: '',
      finalTranscript: '',
      error: null,
      isAvailable: this.adapter.isAvailable(),
    };
  }

  private updateState(patch: Partial<VoiceStateSnapshot>): void {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  getState(): VoiceStateSnapshot {
    return { ...this.state };
  }

  subscribe(listener: (state: VoiceStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async requestPermission(): Promise<VoicePermissionStatus> {
    if (!this.adapter.isAvailable()) {
      this.updateState({ permissionStatus: 'unavailable', isAvailable: false });
      return 'unavailable';
    }
    const status = await this.adapter.requestPermission();
    this.updateState({ permissionStatus: status, isAvailable: status !== 'unavailable' });
    return status;
  }

  async startListening(): Promise<{ started: boolean; error?: string }> {
    if (!this.adapter.isAvailable()) {
      const error = 'Voice input is unavailable on this device or browser.';
      this.updateState({
        isAvailable: false,
        permissionStatus: 'unavailable',
        error,
      });
      return { started: false, error };
    }

    if (
      this.isStarting ||
      this.state.recordingState === 'requesting_permission' ||
      this.state.recordingState === 'listening' ||
      this.state.recordingState === 'processing'
    ) {
      return { started: false, error: 'Voice recording is already active.' };
    }

    const activeSessionId = ++this.sessionId;
    this.isStarting = true;
    this.updateState({
      recordingState: 'requesting_permission',
      interimTranscript: '',
      finalTranscript: '',
      error: null,
    });

    try {
      const permission = await this.adapter.requestPermission();

      // Guard against cancellation/stop while awaiting permission
      if (this.sessionId !== activeSessionId) {
        return { started: false, error: 'Voice recording was cancelled.' };
      }

      if (permission !== 'granted') {
        const error =
          permission === 'unavailable'
            ? 'Voice input is unavailable on this device or browser.'
            : 'Microphone or speech recognition permission was denied.';
        this.updateState({
          recordingState: 'error',
          permissionStatus: permission,
          error,
        });
        return { started: false, error };
      }

      this.updateState({
        recordingState: 'listening',
        permissionStatus: 'granted',
        error: null,
      });

      await this.adapter.start({
        onInterimResult: (text) => {
          if (this.sessionId !== activeSessionId) return;
          this.updateState({ interimTranscript: text });
        },
        onFinalResult: (text) => {
          if (this.sessionId !== activeSessionId) return;
          this.updateState({ finalTranscript: text });
        },
        onError: (message) => {
          if (this.sessionId !== activeSessionId) return;
          this.updateState({
            recordingState: 'error',
            error: message,
          });
        },
        onEnd: () => {
          if (this.sessionId !== activeSessionId) return;
          if (this.state.recordingState === 'listening') {
            this.updateState({ recordingState: 'idle' });
          }
        },
      });

      if (this.sessionId !== activeSessionId) {
        await this.adapter.abort();
        return { started: false, error: 'Voice recording was cancelled.' };
      }

      return { started: true };
    } catch (err) {
      if (this.sessionId === activeSessionId) {
        const error = err instanceof Error ? err.message : 'Failed to start voice input.';
        this.updateState({
          recordingState: 'error',
          error,
        });
        return { started: false, error };
      }
      return { started: false, error: 'Voice recording was cancelled.' };
    } finally {
      this.isStarting = false;
    }
  }

  async stopListening(): Promise<VoiceTranscriptionResult> {
    // If stopListening() is called while startListening() is still initializing,
    // invalidate the in-flight session and reset cleanly to idle.
    if (this.state.recordingState === 'requesting_permission' || this.isStarting) {
      this.sessionId += 1;
      try {
        await this.adapter.abort();
      } catch {
        // Ignore abort errors
      }
      this.updateState({
        recordingState: 'idle',
        interimTranscript: '',
        finalTranscript: '',
        error: null,
      });
      return {
        transcript: '',
        source: 'on_device',
        blockedByPrivacy: false,
      };
    }

    if (this.state.recordingState !== 'listening') {
      return {
        transcript: '',
        source: 'on_device',
        blockedByPrivacy: false,
      };
    }

    this.updateState({ recordingState: 'processing' });

    try {
      await this.adapter.stop();
    } catch {
      // Ignore stop errors and inspect captured transcript
    }

    const rawTranscript = this.state.finalTranscript || this.state.interimTranscript;
    const trimmed = rawTranscript.trim();

    this.sessionId += 1;
    this.updateState({
      recordingState: 'idle',
      interimTranscript: '',
      finalTranscript: trimmed,
      error: null,
    });

    return {
      transcript: trimmed,
      source: 'on_device',
      blockedByPrivacy: false,
    };
  }

  async cancelListening(): Promise<void> {
    this.sessionId += 1;
    try {
      await this.adapter.abort();
    } catch {
      // Ignore abort errors
    }
    this.updateState({
      recordingState: 'idle',
      interimTranscript: '',
      finalTranscript: '',
      error: null,
    });
  }

  async transcribeExternalAudio(audioUri: string): Promise<VoiceTranscriptionResult> {
    const decision = await this.privacyPolicy.enforcePrivacyPolicy({
      target: 'cloud',
      isRouterEscalated: false,
      payloadDescription: 'Voice audio transcription',
    });

    if (!decision.allowed) {
      return {
        transcript: '',
        source: 'none',
        blockedByPrivacy: true,
        error: decision.reason,
      };
    }

    if (!this.cloudTranscriber) {
      return {
        transcript: '',
        source: 'none',
        blockedByPrivacy: false,
        error: 'Cloud speech-to-text transcriber is not configured.',
      };
    }

    const transcript = await this.cloudTranscriber(audioUri);
    return {
      transcript: transcript.trim(),
      source: 'cloud_stt',
      blockedByPrivacy: false,
    };
  }
}

export const voiceService = new VoiceService();
