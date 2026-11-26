# Accountless Device Pairing & Cryptographic Onboarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish an accountless, cryptographic multi-device pairing and onboarding system (per ADR-009) enabling mobile controllers to securely link companion clients (Web/Desktop) via Signal-style QR codes and 4-digit pairing codes without traditional user accounts, passwords, or tracking.

**Architecture:** 
1. **Cryptographic Identity Layer:** Each device generates an anonymous hardware UUID and TweetNaCl Ed25519 public/private keypair stored in hardware-backed `Expo.SecureStore`. No centralized user database, email address, or password exists (ADR-009).
2. **Ephemeral Cloud Relay:** The cloud backend maintains time-bounded (5-minute expiry) pairing sessions (`pairing_token`, `pairing_code`) in PostgreSQL / in-memory repository to negotiate the initial handshake and exchange encrypted user profile sync payloads between devices.
3. **QR Code & Code Verification:** Secondary devices display an offline-generated QR matrix or a human-friendly code (`PA-XXXX`). The primary phone signs the approval request with its private key and provides the encrypted sync payload.
4. **Native App Lifecycle Gating:** `App.tsx` guards initial access via `isOnboardingComplete()`, directing new mobile users through the native onboarding walkthrough and web users to the QR login screen.

**Tech Stack:** React Native, Expo (SDK 53+), TypeScript, TweetNaCl (`tweetnacl`), Fastify/FastAPI, Python 3.14, PostgreSQL (Supabase), Jest, Pytest.

**Spec:** `docs/DECISIONS.md` (ADR-009, ADR-010), `docs/ARCHITECTURE.md`, `docs/TODO.md` (Phase 4.6 & 4.7).

## Global Constraints

- **Rule 1 (Strictly Accountless — ADR-009):** No email/password, Supabase Auth, or third-party OAuth logins. The client hardware keypair and device UUID are the sole identity primitives.
- **Rule 2 (Zero Credential Leakage in Cloud Storage):** Pairing sessions are strictly ephemeral (5-minute TTL). The cloud backend stores zero AI API keys and zero unencrypted personal messages.
- **Rule 3 (Network Resilience & Diagnostic Integrity — ADR-010):** Handle offline network timeouts gracefully without app crashes. Do not leak authorization tokens or private keys in logs.
- **Rule 4 (No Regressions):** All 527 existing frontend tests across 30 suites and all backend tests must remain green.

## Review Focus

1. **Pairing Session Expiration:** Expired tokens (past 5 minutes) must be cleanly rejected by the cloud relay and update client polling state to `isExpired: true`.
2. **Signature Verification & Anti-Spoofing:** Approval requests must verify that the signature corresponds to the primary device public key.
3. **Cross-Platform QR Code Rendering:** QR code matrix generation in `qrCode.ts` must render cleanly on iOS, Android, and Web without relying on native canvas or DOM.
4. **Graceful Standalone Fallback:** Web / secondary users must be able to skip pairing to use the client as a standalone device with direct local keys.
5. **Atomic Device Revocation:** Primary controller must be able to revoke a linked secondary device and prevent further synchronization.

---

### Task 1: Backend Ephemeral Pairing & Session Repository Layer

**Files:**
- Modify: `cloud/db/schema.sql`
- Modify: `cloud/db/base.py`
- Modify: `cloud/db/in_memory_session_repo.py`
- Modify: `cloud/db/supabase_session_repo.py`
- Create: `cloud/api/routes/pairing.py`
- Modify: `cloud/api/app.py`
- Test: `tests/unit/test_pairing_routes.py`

**Interfaces:**
```python
class CreatePairingSessionRequest(BaseModel):
    secondary_device_id: str
    secondary_device_name: str | None = None
    platform: str = "web"
    public_key: str | None = None

class ApprovePairingSessionRequest(BaseModel):
    pairing_token: str
    primary_device_id: str
    signature: str
    sync_payload: str
```

- [ ] **Step 1: Write unit tests in `tests/unit/test_pairing_routes.py`**
  Cover:
  - Creating a pairing session returns `pairing_token`, `pairing_code` (e.g. `PA-XXXX`), and 5-min `expires_at`.
  - Polling a pending pairing session returns status `pending`.
  - Approving a pairing session updates status to `approved`, stores `signature` and `sync_payload`, and records in `linked_devices`.
  - Polling an expired session returns 410 Gone or status `expired`.
  - Revoking a linked device removes it from `linked_devices`.

- [ ] **Step 2: Run test to verify failure**
  Run: `.venv\Scripts\python -m pytest tests/unit/test_pairing_routes.py`
  Expected: FAIL until routes and repo methods are fully integrated.

- [ ] **Step 3: Implement repository and routing logic**
  - Implement `create_pairing_session`, `get_pairing_session`, `approve_pairing_session`, `list_linked_devices`, and `revoke_linked_device` in `InMemorySessionRepository` and `SupabaseSessionRepository`.
  - Register `/api/v1/pairing` router in `cloud/api/app.py`.
  - Enforce 5-minute TTL on pairing sessions.

- [ ] **Step 4: Run test to verify it passes**
  Run: `.venv\Scripts\python -m pytest tests/unit/test_pairing_routes.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add cloud/db/ cloud/api/ tests/unit/test_pairing_routes.py
  git commit -m "feat(backend): add ephemeral device pairing routes and repository contracts"
  ```

---

### Task 2: Frontend Cryptographic Identity Service (`identityService.ts`)

**Files:**
- Create: `frontend/src/services/identityService.ts`
- Test: `frontend/src/__tests__/identity.test.ts`

**Interfaces:**
```typescript
export interface DeviceIdentity {
  deviceId: string;
  deviceName: string;
  publicKey: string; // Base64 Ed25519 public key
  secretKey: string; // Base64 Ed25519 secret key
  registeredAt: string;
}

export interface UserProfile {
  displayName: string;
  timezone: string;
  createdAt: string;
}
```

- [ ] **Step 1: Write unit tests in `frontend/src/__tests__/identity.test.ts`**
  Cover:
  - `generateDeviceKeyPair`: generates valid 32-byte Ed25519 public key and 64-byte secret key.
  - `getOrCreateDeviceIdentity`: creates identity on first run, saves to `SecureStore`, and idempotently returns existing identity on subsequent calls.
  - `signPayload` & `verifySignature`: signs arbitrary data with private key and validates with public key via `tweetnacl`.
  - `isOnboardingComplete` & `setOnboardingComplete`: persists and retrieves completion flag.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd frontend; npx jest src/__tests__/identity.test.ts`
  Expected: FAIL if unlinked or incomplete.

- [ ] **Step 3: Implement `identityService.ts`**
  - Implement TweetNaCl Ed25519 key generation using `nacl.sign.keyPair()`.
  - Implement base64 encoding/decoding helpers.
  - Implement `getOrCreateDeviceIdentity`, `getUserProfile`, `saveUserProfile`, and `isOnboardingComplete`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/identity.test.ts`
  Expected: PASS 11/11 tests.

- [ ] **Step 5: Commit**
  ```bash
  git add frontend/src/services/identityService.ts frontend/src/__tests__/identity.test.ts
  git commit -m "feat(identity): implement cryptographic device identity service with Ed25519 keypairs"
  ```

---

### Task 3: Pure TypeScript QR Code Engine & Pairing Service (`pairingService.ts`)

**Files:**
- Create: `frontend/src/utils/qrCode.ts`
- Create: `frontend/src/components/QRCodeView.tsx`
- Create: `frontend/src/services/pairingService.ts`
- Test: `frontend/src/__tests__/pairing.test.ts`

**Interfaces:**
```typescript
export interface PairingSessionData {
  pairingToken: string;
  pairingCode: string;
  expiresAt: string;
  secondaryDeviceId: string;
}

export interface PairingApprovalResult {
  success: boolean;
  secondaryDeviceId?: string;
  secondaryDeviceName?: string;
  error?: string;
}
```

- [ ] **Step 1: Write unit tests in `frontend/src/__tests__/pairing.test.ts`**
  Cover:
  - `createPairingSession`: calls Cloud API, receives token and code, returns `PairingSessionData`.
  - `pollPairingStatus`: polls endpoint until status becomes `approved`, then executes success callback with decrypted sync payload.
  - `pollPairingStatus`: triggers `onExpired` callback when session expires or abort signal fires.
  - `approvePairing`: primary phone signs session token with private key and uploads profile payload.
  - `listLinkedDevices` & `revokeLinkedDevice`: manage active companion devices.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd frontend; npx jest src/__tests__/pairing.test.ts`
  Expected: FAIL until service functions and mocks align.

- [ ] **Step 3: Implement `qrCode.ts`, `QRCodeView.tsx`, and `pairingService.ts`**
  - `qrCode.ts`: Pure TypeScript Reed-Solomon QR matrix generator without native binaries.
  - `QRCodeView.tsx`: Canvas-free grid component rendering QR matrix using standard React Native `<View>` cells.
  - `pairingService.ts`: Polling with exponential backoff, abort controller support, and signature construction.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/pairing.test.ts`
  Expected: PASS 13/13 tests.

- [ ] **Step 5: Commit**
  ```bash
  git add frontend/src/utils/qrCode.ts frontend/src/components/QRCodeView.tsx frontend/src/services/pairingService.ts frontend/src/__tests__/pairing.test.ts
  git commit -m "feat(pairing): implement QR matrix generator and pairing handshake service"
  ```

---

### Task 4: Onboarding, Device Login Screens & App Navigation Flow

**Files:**
- Create: `frontend/src/screens/OnboardingScreen.tsx`
- Create: `frontend/src/screens/DeviceLoginScreen.tsx`
- Modify: `frontend/src/screens/SettingsScreen.tsx`
- Modify: `frontend/App.tsx`
- Test: `frontend/src/__tests__/onboarding.test.ts`

- [ ] **Step 1: Write unit tests in `frontend/src/__tests__/onboarding.test.ts`**
  Cover:
  - `OnboardingScreen`: multi-step walkthrough (`welcome` -> `user` -> `device` -> `ai` -> `finish`).
  - Validation: requires non-empty display name before proceeding to next step.
  - Setting Gemini API key in onboarding verifies connection before completing.
  - `DeviceLoginScreen`: renders QR code, displays 4-digit code (`PA-XXXX`), and handles fallback "Continue as Standalone Device".
  - `App.tsx`: shows loader while checking onboarding, displays `OnboardingScreen` on fresh mobile, `DeviceLoginScreen` on fresh web, and loads main app once complete.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd frontend; npx jest src/__tests__/onboarding.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement UI screens and App lifecycle wiring**
  - Wire `isOnboardingComplete` gate in `App.tsx`.
  - Add "Linked Devices & Pairing" entry point in `SettingsScreen.tsx`.
  - Implement copy-to-clipboard for `PA-XXXX` pairing code in `DeviceLoginScreen.tsx`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/onboarding.test.ts`
  Expected: PASS 10/10 tests.

- [ ] **Step 5: Commit**
  ```bash
  git add frontend/src/screens/ frontend/App.tsx frontend/src/__tests__/onboarding.test.ts
  git commit -m "feat(ui): add onboarding walkthrough, web device login screen, and app lifecycle gating"
  ```

---

### Task 5: End-to-End Cryptographic Pairing Integration & Full Regression Run

**Files:**
- Create: `frontend/src/__tests__/pairingIntegration.test.ts`

- [ ] **Step 1: Write end-to-end integration test in `frontend/src/__tests__/pairingIntegration.test.ts`**
  Test scenario:
  1. Secondary device initiates pairing session (`createPairingSession`) &rarr; receives token `tok-123` and code `PA-7890`.
  2. Secondary device starts polling `pollPairingStatus`.
  3. Primary phone simulates user scanning QR code or entering `PA-7890`.
  4. Primary phone approves pairing (`approvePairing`) with Ed25519 cryptographic signature.
  5. Secondary device receives approval, unpacks profile payload (`displayName`, `timezone`), and marks onboarding complete.
  6. Primary phone lists linked devices and verifies secondary device is present.

- [ ] **Step 2: Run integration test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/pairingIntegration.test.ts`
  Expected: PASS.

- [ ] **Step 3: Full repository regression run**
  Run: `cd frontend; npx jest` and `.venv\Scripts\python -m pytest tests/`
  Expected: 100% pass across all frontend suites and backend tests.

- [ ] **Step 4: Commit**
  ```bash
  git add frontend/src/__tests__/pairingIntegration.test.ts
  git commit -m "test: add comprehensive end-to-end cryptographic device pairing integration suite"
  ```
