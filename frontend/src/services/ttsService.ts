import { AppConfigStore, CONFIG_KEYS } from '../config/storage';

export interface TtsSpeakOptions {
  language?: string;
  pitch?: number;
  rate?: number;
  onDone?: () => void;
  onError?: (error: Error) => void;
}

export interface TtsState {
  isSpeaking: boolean;
  activeMessageId: string | null;
  autoSpeakEnabled: boolean;
}

export interface SpeechModuleLike {
  speak: (text: string, options?: Record<string, unknown>) => void;
  stop: () => Promise<void> | void;
  isSpeakingAsync?: () => Promise<boolean>;
}

function loadDefaultSpeechModule(): SpeechModuleLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-speech') as Partial<SpeechModuleLike> | undefined;
    if (mod && typeof mod.speak === 'function' && typeof mod.stop === 'function') {
      return mod as SpeechModuleLike;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Strips common markdown formatting so spoken TTS output sounds natural.
 */
function normalizeTextForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, '').replace(/```/g, ''))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Local on-device Text-to-Speech service wrapping `expo-speech`.
 * Degrades to a safe no-op if the speech module is unavailable.
 */
export class TtsService {
  private speechModule: SpeechModuleLike | null;
  private state: TtsState = {
    isSpeaking: false,
    activeMessageId: null,
    autoSpeakEnabled: false,
  };
  private listeners = new Set<(state: TtsState) => void>();
  private speakGeneration = 0;

  constructor(speechModule?: SpeechModuleLike) {
    this.speechModule = speechModule ?? loadDefaultSpeechModule();
  }

  private updateState(patch: Partial<TtsState>): void {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  getState(): TtsState {
    return { ...this.state };
  }

  subscribe(listener: (state: TtsState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async isAutoSpeakEnabled(): Promise<boolean> {
    const stored = await AppConfigStore.getItem(CONFIG_KEYS.TTS_AUTO_SPEAK_ENABLED);
    const enabled = stored === 'true';
    if (this.state.autoSpeakEnabled !== enabled) {
      this.updateState({ autoSpeakEnabled: enabled });
    }
    return enabled;
  }

  async setAutoSpeakEnabled(enabled: boolean): Promise<boolean> {
    const saved = await AppConfigStore.setItem(
      CONFIG_KEYS.TTS_AUTO_SPEAK_ENABLED,
      enabled ? 'true' : 'false'
    );
    if (saved) {
      this.updateState({ autoSpeakEnabled: enabled });
    }
    return saved;
  }

  async speak(text: string, messageId?: string, options?: TtsSpeakOptions): Promise<void> {
    const normalized = normalizeTextForSpeech(text);
    if (!normalized) {
      return;
    }

    await this.stop();

    if (!this.speechModule) {
      options?.onDone?.();
      return;
    }

    const generation = ++this.speakGeneration;
    this.updateState({
      isSpeaking: true,
      activeMessageId: messageId ?? null,
    });

    const speechOptions: Record<string, unknown> = {
      ...(options?.language ? { language: options.language } : {}),
      ...(options?.pitch !== undefined ? { pitch: options.pitch } : {}),
      ...(options?.rate !== undefined ? { rate: options.rate } : {}),
      onDone: () => {
        if (this.speakGeneration === generation) {
          this.updateState({ isSpeaking: false, activeMessageId: null });
        }
        options?.onDone?.();
      },
      onStopped: () => {
        if (this.speakGeneration === generation) {
          this.updateState({ isSpeaking: false, activeMessageId: null });
        }
      },
      onError: (err: unknown) => {
        if (this.speakGeneration === generation) {
          this.updateState({ isSpeaking: false, activeMessageId: null });
        }
        const error = err instanceof Error ? err : new Error('Speech synthesis failed');
        options?.onError?.(error);
      },
    };

    try {
      this.speechModule.speak(normalized, speechOptions);
    } catch (err) {
      if (this.speakGeneration === generation) {
        this.updateState({ isSpeaking: false, activeMessageId: null });
      }
      const error = err instanceof Error ? err : new Error('Speech synthesis failed');
      options?.onError?.(error);
    }
  }

  async stop(): Promise<void> {
    this.speakGeneration += 1;
    if (this.speechModule) {
      try {
        await this.speechModule.stop();
      } catch {
        // Ignore stop errors from unavailable/idle native audio sessions
      }
    }
    if (this.state.isSpeaking || this.state.activeMessageId !== null) {
      this.updateState({ isSpeaking: false, activeMessageId: null });
    }
  }
}

export const ttsService = new TtsService();
