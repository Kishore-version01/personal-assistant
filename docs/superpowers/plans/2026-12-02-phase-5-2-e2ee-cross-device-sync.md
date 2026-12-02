# Phase 5.2: End-to-End Encrypted Cross-Device Data Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable accountless, end-to-end encrypted (E2EE) bidirectional synchronization of local user data (conversations, messages, memories, reminders, and proposals) between a paired Primary Controller device (mobile) and Secondary Companion devices (web/desktop) via an ephemeral blind cloud relay.

**Architecture:**
- **Cryptographic Layer (`frontend/src/services/syncCryptoService.ts`):** Each device deterministically derives an X25519 (Curve25519) encryption keypair from its existing Ed25519 identity seed (`nacl.hash(ed25519SecretKey[0..32])[0..32]` -> `nacl.box.keyPair.fromSecretKey`), exchanges its X25519 public key during pairing (`PairingService`), and encrypts sync envelopes with `nacl.box` (XSalsa20-Poly1305 authenticated encryption) plus a detached Ed25519 signature (`nacl.sign.detached`) binding `(envelope_id, sender_device_id, recipient_device_id, nonce, ciphertext)` to the sender's identity.
- **Blind Cloud Relay (`cloud/api/routes/sync.py`):** FastAPI endpoints (`/api/v1/sync/push`, `/api/v1/sync/pull`, `/api/v1/sync/ack`) verify device API keys and active `linked_devices` membership, enforce strict payload/batch limits, persist opaque ciphertext envelopes with a short TTL (e.g., 7 days) and monotonic `server_seq`, and delete envelopes immediately upon `ack` or device revocation. The cloud never sees plaintext, encryption keys, or user identities.
- **Local-First Merge & Offline Queue (`frontend/src/services/syncService.ts` + `frontend/src/db/repositories/`):** Outbound mutations are queued in an offline-resilient outbox and pushed in bounded batches; inbound envelopes are signature-verified, decrypted, and merged idempotently into local SQLite using Last-Write-Wins (LWW) on `updated_at` (with deterministic tie-breaking and monotonic `version` guards for `LocalProposal`). Revocation (`403 DEVICE_REVOKED`) immediately halts sync and purges peer keys and sync state.

**Tech Stack:** Python 3.11+ / FastAPI / Pydantic v2 / PostgreSQL (Supabase) / `pytest`; TypeScript / React Native (Expo) / `tweetnacl` / `expo-sqlite` / `jest`.

**Spec:** `docs/TODO.md` (Phase 5.2) and ADRs 004, 007, 009, 010.

---

## Completion Criteria

1. **Authenticated E2EE Envelopes:** Sync payloads are encrypted client-side using X25519-derived `nacl.box` (XSalsa20-Poly1305) with 24-byte random nonces and signed with Ed25519 (`nacl.sign.detached`). Tampered ciphertext, wrong nonce, or invalid signature fails decryption/verification without mutating local state.
2. **Ephemeral Blind Cloud Relay:** `cloud/api/routes/sync.py` provides `POST /api/v1/sync/push`, `GET /api/v1/sync/pull`, and `POST /api/v1/sync/ack`. Envelopes are stored strictly as opaque ciphertext, never logged in plaintext, deleted on ACK, and expired by TTL.
3. **Conflict-Free Idempotent Merge:** `ReminderRepository`, `ProposalRepository`, `ConversationRepository`, `MessageRepository`, and `MemoryRepository` support idempotent `upsertFromSync` / `mergeSyncRecord` operations using LWW (`updated_at` UTC ISO-8601 + deterministic tie-breakers) so out-of-order or replayed envelopes never duplicate or regress data.
4. **Instant Revocation:** Revoking a secondary device via `POST /api/v1/pairing/devices/{secondary_device_id}/revoke` immediately blocks subsequent `push`/`pull`/`ack` calls (`403 Forbidden`), purges queued envelopes for that device pair, and causes the client to clear peer keys and stop syncing.
5. **Offline Resilience & Size Limits:** Failed pushes remain in the local outbox for retry with idempotent `envelope_id`s; `cloud/` rejects oversized envelopes (> 256 KB ciphertext) with `413` and oversized batches (> 100 envelopes) with `422`.
6. **All Tests Green:** Full backend suite (`pytest`) and full frontend suite (`npx jest`) pass with zero skipped assertions.

---

## Rules

- **Strictly Accountless (ADR-009):** No user accounts, emails, passwords, or OAuth tokens. Authorization is strictly cryptographic device-pair membership in `linked_devices`.
- **Zero Plaintext in Cloud (ADR-007):** `cloud/` must never receive, persist, or inspect plaintext conversations, messages, memories, reminders, or proposals.
- **No Credential Leakage in Logs (ADR-010):** Never log private keys, shared secrets, raw API keys, or decrypted sync payloads.
- **Strict `cloud/` vs `frontend/` Boundaries (ADR-004):** `cloud/` must never import `frontend/` or `local_core/`; `frontend/` interacts with `cloud/` exclusively over HTTP JSON APIs.
- **TDD-First:** Write failing tests before implementing production code for every task.

---

## Allowed Files

Only the following files may be created or modified during Phase 5.2 execution:
- `cloud/db/schema.sql`
- `cloud/db/base.py`
- `cloud/db/in_memory_session_repo.py`
- `cloud/db/supabase_session_repo.py`
- `cloud/api/routes/sync.py` (new)
- `cloud/api/app.py`
- `tests/unit/test_sync_routes.py` (new)
- `frontend/src/config/storage.ts`
- `frontend/src/services/syncCryptoService.ts` (new)
- `frontend/src/services/syncService.ts` (new)
- `frontend/src/services/pairingService.ts`
- `frontend/src/db/types.ts`
- `frontend/src/db/repositories/reminderRepository.ts`
- `frontend/src/db/repositories/proposalRepository.ts`
- `frontend/src/db/repositories/conversationRepository.ts`
- `frontend/src/db/repositories/messageRepository.ts`
- `frontend/src/db/repositories/memoryRepository.ts`
- `frontend/src/__tests__/syncCrypto.test.ts` (new)
- `frontend/src/__tests__/syncIntegration.test.ts` (new)

---

## Global Constraints & Review Focus

Reviewers and implementers must verify these 5 edge cases explicitly:
1. **Tampered Ciphertext / Bad MAC:** Modifying a single byte of `ciphertext`, `nonce`, or `signature` must cause `decryptSyncEnvelope` to throw/reject before any SQLite write occurs, and must not leak key bytes in error messages.
2. **Revoked Device Attempting Pull/Push:** Once `revoke_linked_device` is called, any `push`, `pull`, or `ack` by (or targeting) the revoked `secondary_device_id` must return `403 Forbidden` with `detail: "Device link has been revoked or does not exist."` and purge any undelivered envelopes. Client `SyncService` must catch `403`, purge local peer keys/outbox/cursor, and halt.
3. **Clock Skew & Out-of-Order Sync Envelopes:** Envelopes arriving out of timestamp order must not overwrite newer local records. LWW comparison uses parsed UTC epoch milliseconds of `updated_at`; ties are broken deterministically (e.g., `incoming.version > existing.version` for proposals, or lexicographical ID comparison).
4. **Offline Queue Retry:** When `fetch` fails or returns `5xx`, outbound envelopes remain in the persistent outbox with their original `envelope_id` and are retried on the next sync cycle without creating duplicate cloud envelopes (`ON CONFLICT (envelope_id) DO NOTHING`).
5. **Payload Size Limits:** Envelopes exceeding `262144` bytes (256 KB) of base64 ciphertext are rejected with `413 Payload Too Large`; push batches exceeding `100` envelopes are rejected with `422 Unprocessable Entity`.

---

## Bite-Sized Tasks

### Task 1: Cloud DB Schema & Repository Interface for Blind Sync Relay

**Files:**
- Modify: `cloud/db/schema.sql`
- Modify: `cloud/db/base.py`

**Interfaces:**
In `cloud/db/schema.sql`, add `sync_envelopes` table:
```sql
CREATE TABLE IF NOT EXISTS sync_envelopes (
    server_seq BIGSERIAL PRIMARY KEY,
    envelope_id TEXT NOT NULL UNIQUE,
    primary_device_id TEXT NOT NULL,
    sender_device_id TEXT NOT NULL,
    recipient_device_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    signature TEXT NOT NULL,
    sender_created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sync_recipient_seq
    ON sync_envelopes (recipient_device_id, server_seq);
CREATE INDEX IF NOT EXISTS idx_sync_expires_at
    ON sync_envelopes (expires_at);
```
In `cloud/db/base.py`, add methods to `SessionRepository`:
```python
def is_device_pair_linked(self, primary_device_id: str, secondary_device_id: str) -> bool: ...
def enqueue_sync_envelopes(self, envelopes: list[dict[str, Any]]) -> list[dict[str, Any]]: ...
def pull_sync_envelopes(
    self,
    recipient_device_id: str,
    after_seq: int = 0,
    limit: int = 50,
    now_utc: datetime | None = None,
) -> list[dict[str, Any]]: ...
def ack_sync_envelopes(self, recipient_device_id: str, envelope_ids: list[str]) -> int: ...
def purge_sync_envelopes_for_device(self, device_id: str) -> int: ...
```

- [ ] **Step 1:** Add failing unit tests in `tests/unit/test_sync_routes.py` (or a repository contract test block) verifying `is_device_pair_linked`, `enqueue_sync_envelopes` idempotency on `envelope_id`, `pull_sync_envelopes` ordering/TTL filtering, `ack_sync_envelopes` deletion, and `purge_sync_envelopes_for_device`.
- [ ] **Step 2:** Run `pytest tests/unit/test_sync_routes.py` and confirm failure (`NotImplementedError` / `ImportError`).
- [ ] **Step 3:** Add the `sync_envelopes` table & indexes to `cloud/db/schema.sql` and the 5 abstract/default methods to `SessionRepository` in `cloud/db/base.py`.
- [ ] **Step 4:** Keep `revoke_linked_device` contract documented so implementations purge pending sync envelopes on revocation.
- [ ] **Step 5:** Verify syntax/imports with `python -m py_compile cloud/db/base.py`.

---

### Task 2: In-Memory & Supabase Sync Relay Repository Implementations

**Files:**
- Modify: `cloud/db/in_memory_session_repo.py`
- Modify: `cloud/db/supabase_session_repo.py`

**Interfaces:**
Implement the 5 `SessionRepository` sync methods in both `InMemorySessionRepository` and `SupabaseSessionRepository`:
- `is_device_pair_linked(primary_device_id: str, secondary_device_id: str) -> bool`: returns `True` iff an active row exists in `linked_devices` for `(primary_device_id, secondary_device_id)`.
- `enqueue_sync_envelopes(envelopes: list[dict[str, Any]]) -> list[dict[str, Any]]`: assigns monotonic `server_seq`, ignores duplicate `envelope_id` (idempotent replay), returns stored records with `envelope_id` and `server_seq`.
- `pull_sync_envelopes(recipient_device_id: str, after_seq: int = 0, limit: int = 50, now_utc: datetime | None = None) -> list[dict[str, Any]]`: returns non-expired envelopes (`expires_at > now_utc`) where `recipient_device_id` matches and `server_seq > after_seq`, ordered by `server_seq ASC`, capped at `limit`.
- `ack_sync_envelopes(recipient_device_id: str, envelope_ids: list[str]) -> int`: deletes matching envelopes scoped to `recipient_device_id` and returns deleted count.
- `purge_sync_envelopes_for_device(device_id: str) -> int`: deletes all envelopes where `sender_device_id == device_id` or `recipient_device_id == device_id`. Also invoke this inside `revoke_linked_device`!

- [ ] **Step 1:** Ensure repository unit tests cover `InMemorySessionRepository` enqueue/pull/ack/purge and idempotent `envelope_id` handling.
- [ ] **Step 2:** Run `pytest tests/unit/test_sync_routes.py` to confirm tests fail before implementation.
- [ ] **Step 3:** Implement the 5 methods and update `revoke_linked_device` in `cloud/db/in_memory_session_repo.py`.
- [ ] **Step 4:** Implement the 5 methods and update `revoke_linked_device` in `cloud/db/supabase_session_repo.py` using `self._client.table("sync_envelopes")` and `self._client.table("linked_devices")`.
- [ ] **Step 5:** Run `pytest tests/unit/test_sync_routes.py` and confirm repository tests pass.

---

### Task 3: Cloud Blind Sync Relay API Routes

**Files:**
- Create: `cloud/api/routes/sync.py`
- Modify: `cloud/api/app.py`
- Create: `tests/unit/test_sync_routes.py`

**Interfaces:**
```python
MAX_ENVELOPE_CIPHERTEXT_BYTES = 262_144  # 256 KB
MAX_PUSH_BATCH_SIZE = 100
MAX_PULL_LIMIT = 50
ENVELOPE_TTL_DAYS = 7

class SyncEnvelopeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    envelope_id: str
    recipient_device_id: str
    nonce: str
    ciphertext: str
    signature: str
    sender_created_at: datetime

class SyncPushRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    primary_device_id: str
    sender_device_id: str
    envelopes: list[SyncEnvelopeIn]

class SyncPushResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    accepted: int
    server_seqs: dict[str, int]

class SyncEnvelopeOut(BaseModel):
    model_config = ConfigDict(extra="forbid")
    server_seq: int
    envelope_id: str
    primary_device_id: str
    sender_device_id: str
    recipient_device_id: str
    nonce: str
    ciphertext: str
    signature: str
    sender_created_at: datetime
    expires_at: datetime

class SyncPullResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    envelopes: list[SyncEnvelopeOut]
    has_more: bool

class SyncAckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    primary_device_id: str
    device_id: str
    envelope_ids: list[str]
```
Endpoints on `router = APIRouter(prefix="/api/v1/sync", tags=["Sync"])`, all protected by `Depends(verify_device_api_key)`:
- `POST /api/v1/sync/push` -> `SyncPushResponse` (201/200)
- `GET /api/v1/sync/pull` (`primary_device_id`, `device_id`, `after_seq: int = 0`, `limit: int = 50`) -> `SyncPullResponse`
- `POST /api/v1/sync/ack` -> `{"acked": int}`

Authorization rule in all 3 endpoints:
- Identify the secondary device ID: if `sender_device_id != primary_device_id`, verify `is_device_pair_linked(primary_device_id, sender_device_id)`. If `sender_device_id == primary_device_id`, verify `is_device_pair_linked(primary_device_id, recipient_device_id)` for each recipient. For `pull`/`ack`, if `device_id != primary_device_id`, verify `is_device_pair_linked(primary_device_id, device_id)`. Return `403 Forbidden` if unlinked/revoked.

- [ ] **Step 1:** Write comprehensive route tests in `tests/unit/test_sync_routes.py` covering: happy-path push/pull/ack (primary -> secondary and secondary -> primary), idempotent push replay, 403 on revoked/unlinked device, 413 on ciphertext > 256 KB, 422 on batch > 100, and 401/403 on missing/invalid `X-API-Key`.
- [ ] **Step 2:** Run `pytest tests/unit/test_sync_routes.py` and confirm failure (404 / module not found).
- [ ] **Step 3:** Implement `cloud/api/routes/sync.py` with strict Pydantic `extra="forbid"`, size/batch guards, link verification, and zero-plaintext logging.
- [ ] **Step 4:** Register `sync_router` in `cloud/api/app.py`.
- [ ] **Step 5:** Run `pytest tests/unit/test_sync_routes.py` and full `pytest` suite to verify all backend tests pass.

---

### Task 4: Frontend Sync Crypto Service

**Files:**
- Create: `frontend/src/services/syncCryptoService.ts`
- Create: `frontend/src/__tests__/syncCrypto.test.ts`

**Interfaces:**
```typescript
export type SyncEntityType =
  | 'conversation'
  | 'message'
  | 'memory'
  | 'reminder'
  | 'proposal';

export type SyncOperation = 'upsert' | 'delete';

export interface SyncMutationPayload<T = unknown> {
  entityType: SyncEntityType;
  entityId: string;
  operation: SyncOperation;
  record: T | null;
  updatedAt: string; // ISO-8601 UTC
  senderDeviceId: string;
}

export interface EncryptedSyncEnvelope {
  envelope_id: string;
  recipient_device_id: string;
  nonce: string;       // base64 (24 bytes)
  ciphertext: string;  // base64
  signature: string;   // base64 Ed25519 detached signature
  sender_created_at: string;
}

export function deriveX25519KeyPairFromEd25519(ed25519SecretKeyBase64: string): {
  publicKey: string;  // base64 32 bytes
  secretKey: string;  // base64 32 bytes
};

export function encryptSyncEnvelope(params: {
  payload: SyncMutationPayload;
  senderDeviceId: string;
  senderEd25519SecretKey: string;
  recipientDeviceId: string;
  recipientX25519PublicKey: string;
  envelopeId?: string;
}): EncryptedSyncEnvelope;

export function decryptSyncEnvelope(params: {
  envelope: EncryptedSyncEnvelope & { sender_device_id: string };
  recipientDeviceId: string;
  recipientEd25519SecretKey: string;
  senderEd25519PublicKey: string;
  senderX25519PublicKey: string;
}): SyncMutationPayload;
```
Signature transcript: `sync:${envelope_id}:${sender_device_id}:${recipient_device_id}:${nonce}:${ciphertext}` encoded as UTF-8 bytes and signed/verified with `nacl.sign.detached` / `nacl.sign.detached.verify`.

- [ ] **Step 1:** Write `frontend/src/__tests__/syncCrypto.test.ts` testing: deterministic X25519 derivation, round-trip encrypt/decrypt between two devices, rejection on tampered ciphertext, rejection on tampered nonce, rejection on invalid Ed25519 signature, and rejection when wrong recipient key is used.
- [ ] **Step 2:** Run `npx jest src/__tests__/syncCrypto.test.ts` in `frontend/` and confirm failure.
- [ ] **Step 3:** Implement `frontend/src/services/syncCryptoService.ts` using `tweetnacl`, `encodeBase64`, `decodeBase64`, and `generateUUID` from `identityService.ts`.
- [ ] **Step 4:** Run `npx jest src/__tests__/syncCrypto.test.ts` and confirm all crypto tests pass.
- [ ] **Step 5:** Verify no private keys or plaintext appear in any `console.*` calls.

---

### Task 5: Pairing X25519 Key Exchange & Storage Keys

**Files:**
- Modify: `frontend/src/config/storage.ts`
- Modify: `frontend/src/services/pairingService.ts`

**Interfaces:**
In `frontend/src/config/storage.ts`, add to `CONFIG_KEYS`:
- `SYNC_LAST_SERVER_SEQ`: `'pa_sync_last_server_seq'`
- `SYNC_PEER_KEYS`: `'pa_sync_peer_keys'` (JSON map `Record<deviceId, { ed25519PublicKey: string; x25519PublicKey: string }>`)
- `SYNC_OUTBOX`: `'pa_sync_outbox'` (JSON array of pending outbound `SyncMutationPayload` / `EncryptedSyncEnvelope` items)

In `frontend/src/services/pairingService.ts`:
- `createPairingSession()`: include `x25519PublicKey` in `AppConfigStore` or derive on demand; in `claimAndApprovePairing()`, include `primaryEd25519PublicKey` and `primaryX25519PublicKey` in `sync_payload`, and store secondary's `ed25519PublicKey` + `x25519PublicKey` (if provided) into `SYNC_PEER_KEYS`.
- `pollPairingStatus()`: when `approved`, extract `primaryEd25519PublicKey` and `primaryX25519PublicKey` from `sync_payload` and persist into `SYNC_PEER_KEYS`.
- `revokeLinkedDevice()`: on success, remove `secondaryDeviceId` from `SYNC_PEER_KEYS`.

- [ ] **Step 1:** Add unit tests (in `syncIntegration.test.ts` or pairing test) verifying peer X25519/Ed25519 public keys are exchanged during pairing and removed on revocation.
- [ ] **Step 2:** Run Jest test to confirm failure.
- [ ] **Step 3:** Update `frontend/src/config/storage.ts` with `SYNC_LAST_SERVER_SEQ`, `SYNC_PEER_KEYS`, and `SYNC_OUTBOX`.
- [ ] **Step 4:** Update `frontend/src/services/pairingService.ts` to include and persist peer public keys without breaking existing pairing tests.
- [ ] **Step 5:** Run `npx jest` to confirm all existing pairing tests and new key-exchange tests pass.

---

### Task 6: Idempotent LWW Merge Methods in Local SQLite Repositories

**Files:**
- Modify: `frontend/src/db/types.ts`
- Modify: `frontend/src/db/repositories/reminderRepository.ts`
- Modify: `frontend/src/db/repositories/proposalRepository.ts`
- Modify: `frontend/src/db/repositories/conversationRepository.ts`
- Modify: `frontend/src/db/repositories/messageRepository.ts`
- Modify: `frontend/src/db/repositories/memoryRepository.ts`

**Interfaces:**
In `frontend/src/db/types.ts`:
```typescript
export interface SyncMergeResult<T> {
  applied: boolean;
  record: T | null;
  reason: 'inserted' | 'updated' | 'deleted' | 'ignored_stale';
}
```
Add `upsertFromSync(record: T): Promise<SyncMergeResult<T>>` and `deleteFromSync(id: string, updatedAt: string): Promise<SyncMergeResult<T>>` (for mutable entities) on each repository:
- **LWW Rule:** Parse `Date.parse(incoming.updated_at)` vs `Date.parse(existing.updated_at)`. Apply incoming only if `incomingTime > existingTime`, or if `incomingTime === existingTime` and deterministic tie-breaker wins (for `LocalProposal`: `incoming.version > existing.version`).
- **`MessageRepository`:** Messages are append-only (`created_at`); `upsertFromSync(msg)` performs `INSERT OR IGNORE` by `id` (returns `inserted` or `ignored_stale` if already present).
- **Timestamp Preservation:** Unlike `create()`/`update()`, `upsertFromSync()` must preserve the incoming `created_at` and `updated_at` timestamps verbatim so LWW convergence is identical on both devices.

- [ ] **Step 1:** Write unit tests in `frontend/src/__tests__/syncIntegration.test.ts` for LWW merge: newer remote overwrites older local, older remote is ignored (`ignored_stale`), duplicate message insert is idempotent, and `LocalProposal` version tie-breaker works.
- [ ] **Step 2:** Run `npx jest src/__tests__/syncIntegration.test.ts` and confirm failure.
- [ ] **Step 3:** Add `SyncMergeResult<T>` to `frontend/src/db/types.ts` and implement `upsertFromSync` / `deleteFromSync` in `reminderRepository.ts` and `proposalRepository.ts`.
- [ ] **Step 4:** Implement `upsertFromSync` / `deleteFromSync` in `conversationRepository.ts`, `messageRepository.ts`, and `memoryRepository.ts`.
- [ ] **Step 5:** Run `npx jest src/__tests__/syncIntegration.test.ts` and confirm repository merge tests pass.

---

### Task 7: Frontend Sync Service, Offline Outbox Queue & Revocation Handling

**Files:**
- Create: `frontend/src/services/syncService.ts`

**Interfaces:**
```typescript
export interface SyncStatus {
  isSyncing: boolean;
  lastSyncedAt: string | null;
  pendingOutboxCount: number;
  revoked: boolean;
  lastError: string | null;
}

export class SyncService {
  enqueueMutation<T>(mutation: Omit<SyncMutationPayload<T>, 'senderDeviceId'>): Promise<void>;
  pushPending(): Promise<{ pushed: number; failed: number }>;
  pullAndApply(): Promise<{ pulled: number; applied: number; ignored: number }>;
  syncOnce(): Promise<SyncStatus>;
  handleRevocation(): Promise<void>;
  getStatus(): Promise<SyncStatus>;
}

export const syncService: SyncService;
```
Key behaviors:
- **Outbox Persistence:** `enqueueMutation` appends `{ envelopeId: generateUUID(), mutation }` to `SYNC_OUTBOX` in `AppConfigStore` so mutations survive app restarts / offline periods.
- **Chunking:** `pushPending` encrypts each outbox item for every active peer in `SYNC_PEER_KEYS` and pushes in batches of at most `50` envelopes (well below the `100` limit).
- **Pull & ACK Loop:** `pullAndApply` loops `GET /api/v1/sync/pull?after_seq=...&limit=50` until `has_more === false`, verifies & decrypts each envelope with `decryptSyncEnvelope`, applies via the matching repository's `upsertFromSync`/`deleteFromSync`, advances `SYNC_LAST_SERVER_SEQ`, and calls `POST /api/v1/sync/ack` with the processed `envelope_id`s.
- **Tampered Envelope Handling:** If `decryptSyncEnvelope` throws (bad MAC / invalid signature), log a sanitized warning (no keys/ciphertext), do NOT apply to SQLite, and ACK/quarantine the poisoned `envelope_id` so it does not block the queue.
- **Revocation Handling:** On HTTP `403` from `/push`, `/pull`, or `/ack`, call `handleRevocation()`: clear `SYNC_PEER_KEYS`, `SYNC_OUTBOX`, `SYNC_LAST_SERVER_SEQ`, `LINKED_PRIMARY_DEVICE_ID`, set `revoked = true`, and abort further sync calls.

- [ ] **Step 1:** Add unit tests in `frontend/src/__tests__/syncIntegration.test.ts` for `SyncService`: offline outbox queuing + retry on reconnect, batch chunking, pull -> decrypt -> LWW merge -> ACK -> cursor advance, poisoned envelope rejection without DB mutation, and `403` revocation purge.
- [ ] **Step 2:** Run `npx jest src/__tests__/syncIntegration.test.ts` and confirm failure.
- [ ] **Step 3:** Implement `frontend/src/services/syncService.ts`.
- [ ] **Step 4:** Run `npx jest src/__tests__/syncIntegration.test.ts` and confirm all tests pass.
- [ ] **Step 5:** Verify `SyncService` never logs decrypted payloads or private keys.

---

### Task 8: End-to-End Verification & Full Test Suite Run

**Files:**
- Modify: `frontend/src/__tests__/syncIntegration.test.ts` (if any additional cross-device scenarios needed)

- [ ] **Step 1:** Verify bidirectional sync scenario in `syncIntegration.test.ts`: Device A (primary) creates a reminder & proposal -> encrypts -> mock/in-memory cloud relay -> Device B (secondary) pulls, decrypts, merges -> Device B updates reminder -> pushes -> Device A pulls, decrypts, merges -> both converge.
- [ ] **Step 2:** Run `pytest` across the entire Python backend (`cloud/`, `local_core/`, `shared/`, `tests/`).
- [ ] **Step 3:** Run `npx jest` across the entire `frontend/` test suite.
- [ ] **Step 4:** Run `npx tsc --noEmit` in `frontend/` to confirm zero TypeScript errors.
- [ ] **Step 5:** Confirm `git status` shows only the allowed files and all completion criteria are met.
