import {
  VoiceService,
  VoiceAdapter,
  VoicePermissionStatus,
} from '../services/voiceService';
import { PrivacyPolicyService } from '../services/privacyPolicy';

jest.mock('../config/storage', () => ({
  AppConfigStore: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(true),
  },
  CONFIG_KEYS: {
    STRICT_PRIVACY_MODE: 'pa_config_strict_privacy_mode',
  },
}));

function createMockAdapter(overrides?: Partial<VoiceAdapter>): VoiceAdapter {
  return {
    isAvailable: jest.fn().mockReturnValue(true),
    requestPermission: jest.fn().mockResolvedValue('granted' as VoicePermissionStatus),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    abort: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('VoiceService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('handles microphone permission denied cleanly without calling adapter.start()', async () => {
    const adapter = createMockAdapter({
      requestPermission: jest.fn().mockResolvedValue('denied'),
    });
    const privacyPolicy = new PrivacyPolicyService();
    const service = new VoiceService(adapter, privacyPolicy);

    const result = await service.startListening();

    expect(result.started).toBe(false);
    expect(result.error).toBeTruthy();
    expect(adapter.start).not.toHaveBeenCalled();
    expect(service.getState().recordingState).toBe('error');
    expect(service.getState().permissionStatus).toBe('denied');
  });

  it('blocks external cloud STT when Strict Privacy Mode is ON and allows it when OFF', async () => {
    const adapter = createMockAdapter();
    const cloudTranscriber = jest.fn().mockResolvedValue('Cloud transcript');

    const strictPrivacyPolicy = {
      enforcePrivacyPolicy: jest.fn().mockResolvedValue({
        allowed: false,
        strictModeActive: true,
        reason: 'Strict Privacy Mode is active.',
      }),
    } as unknown as PrivacyPolicyService;

    const blockedService = new VoiceService(adapter, strictPrivacyPolicy, cloudTranscriber);
    const blockedResult = await blockedService.transcribeExternalAudio('file://audio.m4a');

    expect(blockedResult).toEqual({
      transcript: '',
      source: 'none',
      blockedByPrivacy: true,
      error: 'Strict Privacy Mode is active.',
    });
    expect(cloudTranscriber).not.toHaveBeenCalled();

    const permissivePrivacyPolicy = {
      enforcePrivacyPolicy: jest.fn().mockResolvedValue({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      }),
    } as unknown as PrivacyPolicyService;

    const allowedService = new VoiceService(adapter, permissivePrivacyPolicy, cloudTranscriber);
    const allowedResult = await allowedService.transcribeExternalAudio('file://audio.m4a');

    expect(cloudTranscriber).toHaveBeenCalledWith('file://audio.m4a');
    expect(allowedResult).toEqual({
      transcript: 'Cloud transcript',
      source: 'cloud_stt',
      blockedByPrivacy: false,
    });
  });

  it('returns empty transcript and resets to idle on empty or silent recording', async () => {
    let capturedCallbacks: Parameters<VoiceAdapter['start']>[0] | undefined;
    const adapter = createMockAdapter({
      start: jest.fn().mockImplementation(async (callbacks) => {
        capturedCallbacks = callbacks;
      }),
      stop: jest.fn().mockImplementation(async () => {
        capturedCallbacks?.onFinalResult('   \n  ');
        capturedCallbacks?.onEnd();
      }),
    });
    const service = new VoiceService(adapter, new PrivacyPolicyService());

    const startRes = await service.startListening();
    expect(startRes.started).toBe(true);
    expect(service.getState().recordingState).toBe('listening');

    const stopRes = await service.stopListening();
    expect(stopRes).toEqual({
      transcript: '',
      source: 'on_device',
      blockedByPrivacy: false,
    });
    expect(service.getState().recordingState).toBe('idle');
  });

  it('guards against rapid concurrent startListening() calls', async () => {
    let resolvePermission!: (status: VoicePermissionStatus) => void;
    const adapter = createMockAdapter({
      requestPermission: jest.fn().mockImplementation(
        () =>
          new Promise<VoicePermissionStatus>((resolve) => {
            resolvePermission = resolve;
          })
      ),
    });
    const service = new VoiceService(adapter, new PrivacyPolicyService());

    const p1 = service.startListening();
    const p2 = service.startListening();

    resolvePermission('granted');
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.started).toBe(true);
    expect(r2.started).toBe(false);
    expect(adapter.start).toHaveBeenCalledTimes(1);
    expect(service.getState().recordingState).toBe('listening');
  });

  it('guards against stopListening() called while startListening() is still awaiting permission', async () => {
    let resolvePermission!: (status: VoicePermissionStatus) => void;
    const adapter = createMockAdapter({
      requestPermission: jest.fn().mockImplementation(
        () =>
          new Promise<VoicePermissionStatus>((resolve) => {
            resolvePermission = resolve;
          })
      ),
    });
    const service = new VoiceService(adapter, new PrivacyPolicyService());

    const startPromise = service.startListening();
    const stopPromise = service.stopListening();

    resolvePermission('granted');
    const [startRes, stopRes] = await Promise.all([startPromise, stopPromise]);

    expect(startRes.started).toBe(false);
    expect(adapter.start).not.toHaveBeenCalled();
    expect(stopRes.transcript).toBe('');
    expect(service.getState().recordingState).toBe('idle');
  });

  it('degrades gracefully when voice adapter is unavailable', async () => {
    const adapter = createMockAdapter({
      isAvailable: jest.fn().mockReturnValue(false),
    });
    const service = new VoiceService(adapter, new PrivacyPolicyService());

    expect(service.getState().isAvailable).toBe(false);
    const result = await service.startListening();

    expect(result).toEqual({
      started: false,
      error: 'Voice input is unavailable on this device or browser.',
    });
    expect(adapter.requestPermission).not.toHaveBeenCalled();
    expect(adapter.start).not.toHaveBeenCalled();
  });

  it('captures interim and final transcripts on happy path and supports cancelListening()', async () => {
    let capturedCallbacks: Parameters<VoiceAdapter['start']>[0] | undefined;
    const adapter = createMockAdapter({
      start: jest.fn().mockImplementation(async (callbacks) => {
        capturedCallbacks = callbacks;
      }),
      stop: jest.fn().mockImplementation(async () => {
        capturedCallbacks?.onFinalResult('Remind me to buy milk');
        capturedCallbacks?.onEnd();
      }),
    });
    const service = new VoiceService(adapter, new PrivacyPolicyService());

    await service.startListening();
    capturedCallbacks?.onInterimResult('Remind me to');
    expect(service.getState().interimTranscript).toBe('Remind me to');

    const result = await service.stopListening();
    expect(result).toEqual({
      transcript: 'Remind me to buy milk',
      source: 'on_device',
      blockedByPrivacy: false,
    });
    expect(service.getState().recordingState).toBe('idle');

    // Now test cancelListening
    await service.startListening();
    capturedCallbacks?.onInterimResult('Partial text');
    await service.cancelListening();
    expect(adapter.abort).toHaveBeenCalledTimes(1);
    expect(service.getState().recordingState).toBe('idle');
    expect(service.getState().interimTranscript).toBe('');
  });
});
