# Phase 5.3: Voice Input & Audio Transcription Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` or `superpowers:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add privacy-enforced voice input (speech-to-text) and local text-to-speech (TTS) playback to the Personal AI Assistant mobile/web frontend, keeping all audio on-device when Strict Privacy Mode is active and degrading gracefully on Web or when microphone permission is denied.

**Architecture:** Introduce two decoupled, testable services under `frontend/src/services/`:
1. `ttsService.ts` — wraps `expo-speech` for local on-device speech synthesis, tracks speaking state, persists the user's auto-speak preference via `AppConfigStore`, and exposes `stop()` for immediate interruption.
2. `voiceService.ts` — manages microphone permissions, a race-condition-safe state machine (`idle` → `requesting_permission` → `listening` → `processing` → `idle`/`error`), an injectable `VoiceAdapter` (on-device `expo-speech-recognition` on iOS/Android, Web Speech API `SpeechRecognition` on Web, and a graceful `unavailable` fallback in unsupported environments such as Expo Go without native modules), and a mandatory `privacyPolicyService.enforcePrivacyPolicy(...)` gate before any external/cloud STT path is ever permitted.

`ChatScreen.tsx` integrates a mic button, live recording/interim-transcript indicator, and TTS playback/mute toggle (automatically interrupting TTS when recording starts, a message is sent, or the screen unmounts). `SettingsScreen.tsx` adds a Voice & TTS configuration card.

**Tech Stack:** React Native (`0.88.1`), Expo (`^58.0.0`), `expo-speech`, `expo-speech-recognition`, TypeScript (`~6.0.3`), Jest (`^30.5.2`) + `ts-jest`.

**Spec:** Phase 5.3 — Voice Input & Audio Transcription (ADR-007 Strict Privacy Mode, ADR-010 Graceful Degradation).

---

## Completion Criteria

1. **Microphone Permission & Speech-to-Text Abstraction:** `voiceService.ts` requests microphone/speech-recognition permissions cleanly, supports on-device speech recognition (`expo-speech-recognition` / Web Speech API), and handles `denied` and `unavailable` states without throwing unhandled exceptions.
2. **Strict Privacy Mode Enforcement (ADR-007):** When `privacyPolicyService.isStrictPrivacyModeEnabled()` is `true` (default ON), `voiceService.ts` blocks all external/cloud audio upload or cloud STT fallback via `privacyPolicyService.enforcePrivacyPolicy(...)`; zero audio leaves the device and zero audio is persisted in cloud storage.
3. **Local TTS Playback:** `ttsService.ts` speaks assistant responses and reminder confirmations locally via `expo-speech`, supports play/stop/toggle, and persists the auto-speak preference in `AppConfigStore`.
4. **ChatScreen & SettingsScreen Integration:**
   - `ChatScreen.tsx` renders a mic button next to the text input, a visible recording indicator with interim transcript and cancel action, and a TTS toggle / per-message speak control.
   - `ChatScreen.tsx` stops any active TTS playback immediately when the user starts recording, sends a message, or unmounts.
   - `SettingsScreen.tsx` exposes an Auto-Speak TTS toggle and displays voice/privacy status.
5. **Verification Green:** `npx jest` passes all existing and new tests (`voice.test.ts`, `tts.test.ts`) with 0 failures, and `npx tsc --noEmit` exits with 0 errors.

---

## Rules

- **Strict Privacy Mode (ADR-007):** When Strict Privacy Mode is ON, no audio leaves the device and zero audio is persisted in the cloud. Any cloud STT path must pass `privacyPolicyService.enforcePrivacyPolicy({ target: 'cloud', isRouterEscalated: false, payloadDescription: 'Voice audio transcription' })` and abort if `decision.allowed === false`.
- **Graceful Fallback (ADR-010):** On Web without `SpeechRecognition`, in Expo Go without native speech modules, or when microphone permission is denied, the app remains fully functional with text input and displays a clear, non-blocking status message.
- **No Credential Leakage:** Never log API keys, raw audio buffers, or user transcripts to external telemetry or error-reporting endpoints.
- **TDD-First:** For every service task, write the failing Jest test first, run it to confirm failure, implement the minimal code to pass, and re-run Jest.

---

## Allowed Files

Only the following files may be created or modified during Phase 5.3 execution:

- `frontend/package.json`
- `frontend/app.json`
- `frontend/src/config/storage.ts`
- `frontend/src/services/ttsService.ts` (new)
- `frontend/src/services/voiceService.ts` (new)
- `frontend/src/screens/ChatScreen.tsx`
- `frontend/src/screens/SettingsScreen.tsx`
- `frontend/src/__tests__/tts.test.ts` (new)
- `frontend/src/__tests__/voice.test.ts` (new)

---

## Global Constraints & Review Focus

Pay special attention to these **5 edge cases** during implementation and code review:

1. **Microphone Permission Denied:** If the user denies microphone or speech-recognition permission, `voiceService.startListening()` must transition cleanly to `error` (or return `{ started: false, permission: 'denied', error: ... }`), never hang in `requesting_permission`, and leave text input fully interactive.
2. **Strict Privacy Mode Blocking External STT:** If on-device STT is unavailable and an external/cloud STT fallback is attempted while Strict Privacy Mode is ON, `privacyPolicyService.enforcePrivacyPolicy` must deny the operation and `voiceService` must return a clear privacy-blocked error with 0 network calls.
3. **Empty / Silent Recording:** Stopping a recording that captured no speech (empty or whitespace-only transcript) must NOT call `chatPipelineService.processMessage(...)`. It must reset state to `idle` and avoid creating empty user messages.
4. **Rapid Start/Stop Race Condition:** Double-tapping the mic button or calling `stopListening()` before `startListening()` finishes initializing must be guarded by an in-flight transition lock / session ID so overlapping sessions cannot corrupt state or leave the microphone active.
5. **TTS Interruption on Recording or Navigation:** Starting voice recording, submitting a message, or unmounting `ChatScreen` must immediately invoke `ttsService.stop()` so assistant speech never bleeds into the microphone or continues playing after navigation.

---

## Bite-Sized Tasks

### Task 1: Add `expo-speech`, `expo-speech-recognition`, Permissions, and Config Key

**Files:**
- Modify: `frontend/package.json`
- Modify: `frontend/app.json`
- Modify: `frontend/src/config/storage.ts`

**Interfaces:**
- Add `TTS_AUTO_SPEAK_ENABLED: 'tts_auto_speak_enabled'` to `CONFIG_KEYS` in `frontend/src/config/storage.ts`.
- Add `expo-speech` and `expo-speech-recognition` to `dependencies` in `frontend/package.json`.
- Add iOS `infoPlist` (`NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription`), Android `permissions` (`RECORD_AUDIO`), and `expo-speech-recognition` plugin entry to `frontend/app.json`.

**Step 1: Verify existing config and install packages**
Run from `frontend/`:
```powershell
npx expo install expo-speech expo-speech-recognition
```
*(If `expo-speech-recognition` is not resolved by `expo install`, add `"expo-speech": "~58.0.0"` and `"expo-speech-recognition": "^2.1.0"` or latest compatible version to `frontend/package.json` and install with `npm install`.)*

**Step 2: Update `frontend/app.json`**
Add microphone/speech-recognition permissions under `expo.ios.infoPlist`, `expo.android.permissions`, and `expo.plugins` (preserving all existing plugins `expo-secure-store`, `expo-notifications`, `expo-sqlite`, `expo-status-bar`).

**Step 3: Update `frontend/src/config/storage.ts`**
Add `TTS_AUTO_SPEAK_ENABLED: 'tts_auto_speak_enabled'` to `CONFIG_KEYS`.

**Step 4: Verify TypeScript & Jest baseline**
Run from `frontend/`:
```powershell
npx tsc --noEmit
npx jest
```
Expected: Both commands succeed with 0 errors.

**Step 5: Commit checkpoint**
Stage `frontend/package.json`, `frontend/package-lock.json` (if updated), `frontend/app.json`, and `frontend/src/config/storage.ts`.

---

### Task 2: Implement `ttsService.ts` with `expo-speech` & Auto-Speak Preference (TDD)

**Files:**
- Create: `frontend/src/__tests__/tts.test.ts`
- Create: `frontend/src/services/ttsService.ts`

**Interfaces:**
```ts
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

export class TtsService {
  constructor(
    speechModule?: {
      speak: (text: string, options?: Record<string, unknown>) => void;
      stop: () => Promise<void> | void;
      isSpeakingAsync?: () => Promise<boolean>;
    }
  );
  getState(): TtsState;
  subscribe(listener: (state: TtsState) => void): () => void;
  isAutoSpeakEnabled(): Promise<boolean>;
  setAutoSpeakEnabled(enabled: boolean): Promise<boolean>;
  speak(text: string, messageId?: string, options?: TtsSpeakOptions): Promise<void>;
  stop(): Promise<void>;
}

export const ttsService: TtsService;
```

**Step 1: Write the failing test (`frontend/src/__tests__/tts.test.ts`)**
Mock `expo-speech` and `AppConfigStore`. Test:
- `speak()` ignores empty/whitespace-only text without calling `Speech.speak`.
- `speak()` stops any in-progress speech before starting new speech, sets `isSpeaking: true` and `activeMessageId`, and resets state when `onDone` fires.
- `stop()` calls `Speech.stop()` and resets `isSpeaking: false`, `activeMessageId: null`.
- `isAutoSpeakEnabled()` defaults to `false` when unset in `AppConfigStore`, and `setAutoSpeakEnabled(true)` persists `'true'` to `CONFIG_KEYS.TTS_AUTO_SPEAK_ENABLED`.

**Step 2: Run test to verify it fails**
```powershell
npx jest src/__tests__/tts.test.ts
```
Expected: FAIL (cannot find module `../services/ttsService`).

**Step 3: Implement `frontend/src/services/ttsService.ts`**
- Safely load `expo-speech` (with graceful no-op fallback if unavailable in a test/non-supported runtime).
- Strip/normalize excessive markdown symbols (e.g., `**`, `` ` ``) before passing text to `Speech.speak` so spoken output sounds natural.
- Notify subscribers on state changes (`isSpeaking`, `activeMessageId`, `autoSpeakEnabled`).

**Step 4: Run test to verify it passes**
```powershell
npx jest src/__tests__/tts.test.ts
npx tsc --noEmit
```
Expected: PASS and 0 TypeScript errors.

**Step 5: Refactor if needed & re-run**
Ensure no duplicate state-notification logic; re-run `npx jest src/__tests__/tts.test.ts`.

---

### Task 3: Implement `voiceService.ts` with Privacy-Gated STT Abstraction (TDD)

**Files:**
- Create: `frontend/src/__tests__/voice.test.ts`
- Create: `frontend/src/services/voiceService.ts`

**Interfaces:**
```ts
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

export interface VoiceAdapter {
  isAvailable(): boolean;
  requestPermission(): Promise<VoicePermissionStatus>;
  start(callbacks: {
    onInterimResult: (text: string) => void;
    onFinalResult: (text: string) => void;
    onError: (message: string) => void;
    onEnd: () => void;
  }): Promise<void>;
  stop(): Promise<void>;
  abort(): Promise<void>;
}

export class VoiceService {
  constructor(
    adapter?: VoiceAdapter,
    privacyPolicy?: PrivacyPolicyService,
    cloudTranscriber?: (audioUri: string) => Promise<string>
  );
  getState(): VoiceStateSnapshot;
  subscribe(listener: (state: VoiceStateSnapshot) => void): () => void;
  requestPermission(): Promise<VoicePermissionStatus>;
  startListening(): Promise<{ started: boolean; error?: string }>;
  stopListening(): Promise<VoiceTranscriptionResult>;
  cancelListening(): Promise<void>;
  transcribeExternalAudio(audioUri: string): Promise<VoiceTranscriptionResult>;
}

export const voiceService: VoiceService;
```

**Step 1: Write the failing test (`frontend/src/__tests__/voice.test.ts`)**
Using an injected mock `VoiceAdapter` and mock/real `PrivacyPolicyService`, test all 5 critical edge cases:
1. **Mic permission denied:** `requestPermission()` returns `'denied'`; `startListening()` returns `{ started: false, error: ... }`, sets `recordingState: 'error'`, and never calls `adapter.start()`.
2. **Strict Privacy Mode blocking external STT:** `transcribeExternalAudio('file://audio.m4a')` when `isStrictPrivacyModeEnabled()` is `true` returns `{ transcript: '', source: 'none', blockedByPrivacy: true, error: ... }` and NEVER invokes `cloudTranscriber`. When Strict Privacy Mode is `false` and `enforcePrivacyPolicy({ target: 'cloud', isRouterEscalated: false })` allows it, `cloudTranscriber` is called and returns `{ transcript, source: 'cloud_stt', blockedByPrivacy: false }`.
3. **Empty / silent recording:** `startListening()` followed by `stopListening()` with empty/whitespace transcript returns `{ transcript: '', source: 'on_device', blockedByPrivacy: false }` and resets `recordingState` to `'idle'`.
4. **Rapid start/stop race condition:** Calling `startListening()` twice concurrently or calling `stopListening()` while `startListening()` is still awaiting permission does not leave `recordingState` stuck in `'listening'` or invoke `adapter.start()` twice.
5. **Graceful unavailable fallback:** When `adapter.isAvailable()` is `false`, `startListening()` returns `{ started: false, error: 'Voice input is unavailable on this device or browser.' }` without throwing.

**Step 2: Run test to verify it fails**
```powershell
npx jest src/__tests__/voice.test.ts
```
Expected: FAIL (cannot find module `../services/voiceService`).

**Step 3: Implement `frontend/src/services/voiceService.ts`**
- Implement `DefaultVoiceAdapter` that:
  - On `Platform.OS === 'web'`, uses `window.SpeechRecognition || window.webkitSpeechRecognition` if present, otherwise reports `isAvailable() === false`.
  - On native (`ios`/`android`), safely checks/loads `expo-speech-recognition` (`ExpoSpeechRecognitionModule`) inside `try/catch` so Expo Go or environments without the native module degrade cleanly to `isAvailable() === false`.
- Guard `startListening()` / `stopListening()` / `cancelListening()` with an `operationLock` / `sessionId` counter so rapid taps or out-of-order callbacks from stale sessions are ignored.
- Enforce `privacyPolicy.enforcePrivacyPolicy({ target: 'cloud', isRouterEscalated: false, payloadDescription: 'Voice audio transcription' })` inside `transcribeExternalAudio`.

**Step 4: Run test to verify it passes**
```powershell
npx jest src/__tests__/voice.test.ts
npx tsc --noEmit
```
Expected: PASS and 0 TypeScript errors.

**Step 5: Commit checkpoint**
Review `voiceService.ts` for shallow nesting and clean helper separation.

---

### Task 4: Integrate Voice Input & TTS Controls into `ChatScreen.tsx`

**Files:**
- Modify: `frontend/src/screens/ChatScreen.tsx`

**Interfaces & UI Additions:**
- Subscribe to `voiceService.subscribe(...)` and `ttsService.subscribe(...)` in `useEffect`, and call `ttsService.stop()` + `voiceService.cancelListening()` on unmount cleanup.
- Add `handleToggleRecording()`:
  - If currently `listening`: calls `voiceService.stopListening()`. If `result.transcript.trim().length > 0`, populates/submits via `chatPipelineService.processMessage(...)` (or sets input text and submits). If empty/silent, does NOT call `processMessage` and resets cleanly.
  - If `idle` or `error`: **immediately calls `await ttsService.stop()`** (edge case #5: TTS interruption), then calls `voiceService.startListening()`. If `!started`, sets `errorMessage` with the non-blocking explanation.
- Add `handleSend()` interruption: call `void ttsService.stop()` at the start of `handleSend()`.
- Auto-speak assistant response: after `chatPipelineService.processMessage(...)` succeeds, check `await ttsService.isAutoSpeakEnabled()`; if enabled, call `void ttsService.speak(result.assistantMessage.content, result.assistantMessage.id)`.
- UI elements in `ChatScreen.tsx`:
  - Header quick TTS mute/auto-speak toggle button (`🔊` / `🔇`) or per-assistant-message `🔊 Speak` / `⏹ Stop` button.
  - Recording indicator bar above `styles.inputContainer` when `voiceState.recordingState === 'listening' || voiceState.recordingState === 'processing'`, showing live `interimTranscript` (or `"Listening..."`) and a `Cancel` button (`voiceService.cancelListening()`).
  - Mic button (`🎤` / `⏹`) in `styles.inputContainer` next to `TextInput`, disabled while `isProcessing`.

**Step 1: Add TTS & Voice state hooks and unmount cleanup in `ChatScreen.tsx`**
Subscribe to `voiceService` and `ttsService` and ensure cleanup stops both on unmount.

**Step 2: Wire `handleToggleRecording`, `handleSend` TTS interruption, and auto-speak**
Ensure empty/silent transcripts never trigger `chatPipelineService.processMessage`.

**Step 3: Render Mic button, Recording Indicator bar, and TTS controls**
Add clean styles matching `ChatScreen.tsx` (`#2563EB` primary, `#DC2626` active recording, `#F8FAFC`/`#E2E8F0` surfaces).

**Step 4: Verify TypeScript & Jest**
Run from `frontend/`:
```powershell
npx tsc --noEmit
npx jest
```
Expected: 0 TypeScript errors and all Jest tests pass.

---

### Task 5: Add Voice & TTS Preferences Card to `SettingsScreen.tsx` & Final Verification

**Files:**
- Modify: `frontend/src/screens/SettingsScreen.tsx`

**Interfaces & UI Additions:**
- Load `ttsService.isAutoSpeakEnabled()` in `loadConfigurationStatus()` and `voiceService.getState().isAvailable`.
- Add a **Voice Input & Text-to-Speech** card (`styles.card`) in `SettingsScreen.tsx` with:
  - **Auto-Speak Assistant Responses** toggle button calling `ttsService.setAutoSpeakEnabled(!autoSpeakEnabled)` and updating `statusMessage`.
  - **Speech Recognition Status** row showing whether on-device / browser speech recognition is available.
  - **Privacy Guarantee Callout** explaining that when Strict Privacy Mode is ON, all voice recognition runs locally on-device and external audio transmission is strictly blocked.

**Step 1: Update `SettingsScreen.tsx` state and `loadConfigurationStatus`**
Import `ttsService` and `voiceService` and load initial `autoSpeakEnabled` and `voiceAvailable` values.

**Step 2: Add the Voice & TTS card to `SettingsScreen.tsx`**
Follow the exact `styles.card`, `styles.cardHeader`, `styles.badge`, and `styles.primaryButton` conventions used in Section D (Privacy & Data Protection).

**Step 3: Run full verification suite**
Run from `frontend/`:
```powershell
npx tsc --noEmit
npx jest
```
Expected: All test suites pass (including `voice.test.ts` and `tts.test.ts`) with 0 failures and `tsc --noEmit` exits 0.
