import { TtsService, TtsState } from '../services/ttsService';
import { AppConfigStore, CONFIG_KEYS } from '../config/storage';

jest.mock('../config/storage', () => ({
  AppConfigStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
  },
  CONFIG_KEYS: {
    TTS_AUTO_SPEAK_ENABLED: 'tts_auto_speak_enabled',
  },
}));

describe('TtsService', () => {
  const mockedConfigStore = jest.mocked(AppConfigStore);

  let mockSpeechModule: {
    speak: jest.Mock;
    stop: jest.Mock;
    isSpeakingAsync: jest.Mock;
  };
  let tts: TtsService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSpeechModule = {
      speak: jest.fn(),
      stop: jest.fn().mockResolvedValue(undefined),
      isSpeakingAsync: jest.fn().mockResolvedValue(false),
    };
    tts = new TtsService(mockSpeechModule);
  });

  it('ignores empty or whitespace-only text without calling Speech.speak', async () => {
    await tts.speak('');
    await tts.speak('   \n\t  ');

    expect(mockSpeechModule.speak).not.toHaveBeenCalled();
    expect(tts.getState().isSpeaking).toBe(false);
    expect(tts.getState().activeMessageId).toBeNull();
  });

  it('stops any in-progress speech before starting new speech and resets state on onDone', async () => {
    const states: TtsState[] = [];
    const unsubscribe = tts.subscribe((state) => states.push(state));

    // Simulate first speech currently in progress
    await tts.speak('First message', 'msg-1');
    expect(tts.getState()).toMatchObject({
      isSpeaking: true,
      activeMessageId: 'msg-1',
    });
    expect(mockSpeechModule.stop).toHaveBeenCalledTimes(1);
    expect(mockSpeechModule.speak).toHaveBeenCalledTimes(1);

    // Start second speech while first is still active
    const onDoneUser = jest.fn();
    await tts.speak('Second message', 'msg-2', { onDone: onDoneUser });

    expect(mockSpeechModule.stop).toHaveBeenCalledTimes(2);
    expect(mockSpeechModule.speak).toHaveBeenCalledTimes(2);
    expect(tts.getState()).toMatchObject({
      isSpeaking: true,
      activeMessageId: 'msg-2',
    });

    // Trigger Speech.speak's onDone callback for the second call
    const secondCallOptions = mockSpeechModule.speak.mock.calls[1][1] as {
      onDone?: () => void;
    };
    secondCallOptions.onDone?.();

    expect(onDoneUser).toHaveBeenCalledTimes(1);
    expect(tts.getState()).toMatchObject({
      isSpeaking: false,
      activeMessageId: null,
    });
    expect(states.length).toBeGreaterThanOrEqual(3);

    unsubscribe();
  });

  it('strips excessive markdown symbols before speaking', async () => {
    await tts.speak('## **Hello** `world`! Check [this link](https://example.com).', 'msg-md');

    expect(mockSpeechModule.speak).toHaveBeenCalledTimes(1);
    const spokenText = mockSpeechModule.speak.mock.calls[0][0] as string;
    expect(spokenText).not.toContain('**');
    expect(spokenText).not.toContain('`');
    expect(spokenText).not.toContain('##');
    expect(spokenText).toContain('Hello');
    expect(spokenText).toContain('world');
    expect(spokenText).toContain('this link');
  });

  it('resets state and invokes onError if Speech.speak triggers onError', async () => {
    const onError = jest.fn();
    await tts.speak('Testing error', 'msg-err', { onError });

    const callOptions = mockSpeechModule.speak.mock.calls[0][1] as {
      onError?: (err: unknown) => void;
    };
    callOptions.onError?.(new Error('Audio device busy'));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(tts.getState()).toMatchObject({
      isSpeaking: false,
      activeMessageId: null,
    });
  });

  it('stop() calls Speech.stop() and resets speaking state', async () => {
    await tts.speak('Playing audio', 'msg-stop');
    expect(tts.getState().isSpeaking).toBe(true);

    await tts.stop();

    expect(mockSpeechModule.stop).toHaveBeenCalledTimes(2); // 1 before speak + 1 explicit stop
    expect(tts.getState()).toMatchObject({
      isSpeaking: false,
      activeMessageId: null,
    });
  });

  it('isAutoSpeakEnabled() defaults to false when unset and persists changes to AppConfigStore', async () => {
    mockedConfigStore.getItem.mockResolvedValueOnce(null);
    const initial = await tts.isAutoSpeakEnabled();
    expect(initial).toBe(false);
    expect(mockedConfigStore.getItem).toHaveBeenCalledWith(CONFIG_KEYS.TTS_AUTO_SPEAK_ENABLED);

    mockedConfigStore.setItem.mockResolvedValueOnce(true);
    const saved = await tts.setAutoSpeakEnabled(true);
    expect(saved).toBe(true);
    expect(mockedConfigStore.setItem).toHaveBeenCalledWith(
      CONFIG_KEYS.TTS_AUTO_SPEAK_ENABLED,
      'true'
    );
    expect(tts.getState().autoSpeakEnabled).toBe(true);

    mockedConfigStore.getItem.mockResolvedValueOnce('true');
    const loaded = await tts.isAutoSpeakEnabled();
    expect(loaded).toBe(true);
  });
});
