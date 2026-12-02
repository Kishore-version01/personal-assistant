jest.mock('expo-constants', () => ({
  expoConfig: {
    extra: {},
  },
}));

jest.mock('expo-device', () => ({
  modelName: 'Test Device',
  deviceName: 'Test Device',
  isDevice: true,
}));
jest.mock('expo-secure-store', () => ({}));
jest.mock('@react-native-async-storage/async-storage', () => ({}));

const inMemorySecureStore: Record<string, string> = {};
const inMemoryAppConfigStore: Record<string, string> = {};

jest.mock('../config/storage', () => {
  const actual = jest.requireActual('../config/storage');
  return {
    ...actual,
    SecureCredentialStore: {
      getItem: jest.fn(async (key: string) => ({
        success: true,
        value: inMemorySecureStore[key] ?? null,
      })),
      setItem: jest.fn(async (key: string, value: string) => {
        inMemorySecureStore[key] = value;
        return { success: true };
      }),
      deleteItem: jest.fn(async (key: string) => {
        delete inMemorySecureStore[key];
        return { success: true };
      }),
    },
    AppConfigStore: {
      getItem: jest.fn(async (key: string) => inMemoryAppConfigStore[key] ?? null),
      setItem: jest.fn(async (key: string, value: string) => {
        inMemoryAppConfigStore[key] = value;
        return true;
      }),
      deleteItem: jest.fn(async (key: string) => {
        delete inMemoryAppConfigStore[key];
        return true;
      }),
    },
  };
});

import {
  AppConfigStore,
  CONFIG_KEYS,
  SecureCredentialStore,
  STORAGE_KEYS,
} from '../config/storage';
import { generateDeviceKeyPair } from '../services/identityService';
import {
  deriveX25519KeyPairFromEd25519,
  encryptSyncEnvelope,
} from '../services/syncCryptoService';
import { pairingService } from '../services/pairingService';
import { SyncService } from '../services/syncService';
import {
  InMemorySQLiteDatabase,
  ConversationRepository,
  MessageRepository,
  MemoryRepository,
  ReminderRepository,
  ProposalRepository,
} from '../db';

describe('Phase 5.2 Sync Integration', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    globalThis.fetch = jest.fn();
    for (const k of Object.keys(inMemorySecureStore)) delete inMemorySecureStore[k];
    for (const k of Object.keys(inMemoryAppConfigStore)) delete inMemoryAppConfigStore[k];

    jest.mocked(SecureCredentialStore.getItem).mockImplementation(async (key: string) => ({
      success: true,
      value: inMemorySecureStore[key] ?? null,
    }));
    jest.mocked(SecureCredentialStore.setItem).mockImplementation(async (key: string, value: string) => {
      inMemorySecureStore[key] = value;
      return { success: true };
    });
    jest.mocked(SecureCredentialStore.deleteItem).mockImplementation(async (key: string) => {
      delete inMemorySecureStore[key];
      return { success: true };
    });
    jest.mocked(AppConfigStore.getItem).mockImplementation(
      async (key: string) => inMemoryAppConfigStore[key] ?? null
    );
    jest.mocked(AppConfigStore.setItem).mockImplementation(async (key: string, value: string) => {
      inMemoryAppConfigStore[key] = value;
      return true;
    });
    jest.mocked(AppConfigStore.deleteItem).mockImplementation(async (key: string) => {
      delete inMemoryAppConfigStore[key];
      return true;
    });
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  describe('Task 5: Pairing X25519 Key Exchange & Revocation', () => {
    test('exchanges and persists peer Ed25519 + X25519 keys on pairing and removes on revocation', async () => {
      const primaryKeys = generateDeviceKeyPair();
      const primaryX25519 = deriveX25519KeyPairFromEd25519(primaryKeys.privateKey);
      const secondaryKeys = generateDeviceKeyPair();
      const secondaryX25519 = deriveX25519KeyPairFromEd25519(secondaryKeys.privateKey);

      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ID] = 'primary-dev-1';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_NAME] = 'Phone';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ROLE] = 'primary';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_PUBLIC_KEY] = primaryKeys.publicKey;
      inMemorySecureStore[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = primaryKeys.privateKey;

      const payloadHolder: { value: Record<string, any> | null } = { value: null };
      globalThis.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            pairing_token: 'tok-1',
            secondary_device_id: 'secondary-dev-1',
            secondary_device_name: 'Desktop Web',
            public_key: JSON.stringify({
              ed25519PublicKey: secondaryKeys.publicKey,
              x25519PublicKey: secondaryX25519.publicKey,
            }),
          }),
        })
        .mockImplementationOnce(async (_url: string, init: RequestInit) => {
          const body = JSON.parse(String(init.body));
          payloadHolder.value = JSON.parse(body.sync_payload);
          return {
            ok: true,
            json: async () => ({
              status: 'approved',
              secondary_device_id: 'secondary-dev-1',
              secondary_device_name: 'Desktop Web',
            }),
          } as any;
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ success: true }),
        });

      const approveResult = await pairingService.claimAndApprovePairing('PA-1234');
      expect(approveResult.success).toBe(true);
      expect(payloadHolder.value?.primaryEd25519PublicKey).toBe(primaryKeys.publicKey);
      expect(payloadHolder.value?.primaryX25519PublicKey).toBe(primaryX25519.publicKey);

      const peerKeysRaw = inMemoryAppConfigStore[(CONFIG_KEYS as any).SYNC_PEER_KEYS];
      expect(peerKeysRaw).toBeDefined();
      const peerKeys = JSON.parse(peerKeysRaw);
      expect(peerKeys['secondary-dev-1']).toEqual({
        ed25519PublicKey: secondaryKeys.publicKey,
        x25519PublicKey: secondaryX25519.publicKey,
      });

      const revoked = await pairingService.revokeLinkedDevice('secondary-dev-1');
      expect(revoked).toBe(true);
      const peerKeysAfter = JSON.parse(inMemoryAppConfigStore[(CONFIG_KEYS as any).SYNC_PEER_KEYS]);
      expect(peerKeysAfter['secondary-dev-1']).toBeUndefined();
    });
  });

  describe('Task 6: Idempotent LWW Repository Merge', () => {
    test('merges reminders, proposals (with version tie-breaker), conversations, messages, and memories idempotently', async () => {
      const db = new InMemorySQLiteDatabase();
      const dbProvider = async () => db;
      const convRepo = new ConversationRepository(dbProvider);
      const msgRepo = new MessageRepository(dbProvider);
      const memRepo = new MemoryRepository(dbProvider);
      const remRepo = new ReminderRepository(dbProvider);
      const propRepo = new ProposalRepository(dbProvider);

      // Conversation LWW
      const convRes1 = await convRepo.upsertFromSync({
        id: 'conv-1',
        title: 'Initial Chat',
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        metadata: null,
      });
      expect(convRes1).toMatchObject({ applied: true, reason: 'inserted' });

      const convStale = await convRepo.upsertFromSync({
        id: 'conv-1',
        title: 'Stale Title',
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T09:59:00.000Z',
        metadata: null,
      });
      expect(convStale).toMatchObject({ applied: false, reason: 'ignored_stale' });
      expect((await convRepo.getById('conv-1'))?.title).toBe('Initial Chat');

      const convNewer = await convRepo.upsertFromSync({
        id: 'conv-1',
        title: 'Updated Chat',
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T10:05:00.000Z',
        metadata: null,
      });
      expect(convNewer).toMatchObject({ applied: true, reason: 'updated' });
      expect((await convRepo.getById('conv-1'))?.title).toBe('Updated Chat');

      // Message append-only idempotency
      const msg1 = await msgRepo.upsertFromSync({
        id: 'msg-1',
        conversation_id: 'conv-1',
        role: 'user',
        content: 'Hello',
        created_at: '2026-12-02T10:01:00.000Z',
        route: 'direct',
      });
      expect(msg1).toMatchObject({ applied: true, reason: 'inserted' });

      const msgDup = await msgRepo.upsertFromSync({
        id: 'msg-1',
        conversation_id: 'conv-1',
        role: 'user',
        content: 'Hello',
        created_at: '2026-12-02T10:01:00.000Z',
        route: 'direct',
      });
      expect(msgDup).toMatchObject({ applied: false, reason: 'ignored_stale' });

      // Reminder LWW + deleteFromSync
      const rem1 = await remRepo.upsertFromSync({
        id: 'rem-1',
        title: 'Take meds',
        body: null,
        scheduled_at: '2026-12-02T12:00:00.000Z',
        status: 'active',
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        notification_id: null,
        delivery_metadata: null,
        duration_mins: 15,
      });
      expect(rem1.applied).toBe(true);

      const remDelStale = await remRepo.deleteFromSync('rem-1', '2026-12-02T09:00:00.000Z');
      expect(remDelStale).toMatchObject({ applied: false, reason: 'ignored_stale' });
      expect(await remRepo.getById('rem-1')).not.toBeNull();

      const remDelValid = await remRepo.deleteFromSync('rem-1', '2026-12-02T10:01:00.000Z');
      expect(remDelValid).toMatchObject({ applied: true, reason: 'deleted' });
      expect(await remRepo.getById('rem-1')).toBeNull();

      // Proposal version tie-breaker at identical updated_at
      await propRepo.upsertFromSync({
        id: 'prop-1',
        conversation_id: 'conv-1',
        message_id: 'msg-1',
        proposal_type: 'reminder',
        title: 'Plan v1',
        description: 'Desc',
        proposed_actions: '[]',
        delivery_method: 'local',
        feasibility_status: 'feasible',
        warnings: null,
        status: 'pending_approval',
        version: 1,
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        approval_timestamp: null,
        execution_status: 'none',
        execution_result: null,
      });

      const propSameTimeHigherVer = await propRepo.upsertFromSync({
        id: 'prop-1',
        conversation_id: 'conv-1',
        message_id: 'msg-1',
        proposal_type: 'reminder',
        title: 'Plan v2',
        description: 'Desc',
        proposed_actions: '[]',
        delivery_method: 'local',
        feasibility_status: 'feasible',
        warnings: null,
        status: 'approved',
        version: 2,
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        approval_timestamp: '2026-12-02T10:00:00.000Z',
        execution_status: 'none',
        execution_result: null,
      });
      expect(propSameTimeHigherVer).toMatchObject({ applied: true, reason: 'updated' });
      expect((await propRepo.getById('prop-1'))?.status).toBe('approved');

      // Memory LWW
      const mem1 = await memRepo.upsertFromSync({
        id: 'mem-1',
        memory_type: 'preference',
        content: 'Prefers morning',
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      });
      expect(mem1).toMatchObject({ applied: true, reason: 'inserted' });
    });
  });

  describe('Task 7 & 8: SyncService Outbox, Pull/Apply/ACK, Poison Rejection, Revocation & Bidirectional E2E', () => {
    test('queues offline mutations and retries with identical envelope_id on reconnect', async () => {
      const primaryKeys = generateDeviceKeyPair();
      const secondaryKeys = generateDeviceKeyPair();
      const secondaryX25519 = deriveX25519KeyPairFromEd25519(secondaryKeys.privateKey);

      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ID] = 'primary-1';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ROLE] = 'primary';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_PUBLIC_KEY] = primaryKeys.publicKey;
      inMemorySecureStore[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = primaryKeys.privateKey;
      inMemoryAppConfigStore[CONFIG_KEYS.SYNC_PEER_KEYS] = JSON.stringify({
        'secondary-1': {
          ed25519PublicKey: secondaryKeys.publicKey,
          x25519PublicKey: secondaryX25519.publicKey,
        },
      });

      const db = new InMemorySQLiteDatabase();
      const svc = new SyncService({
        reminderRepo: new ReminderRepository(async () => db),
      });

      await svc.enqueueMutation({
        entityType: 'reminder',
        entityId: 'rem-offline-1',
        operation: 'upsert',
        record: {
          id: 'rem-offline-1',
          title: 'Offline task',
          body: null,
          scheduled_at: '2026-12-02T14:00:00.000Z',
          status: 'active',
          created_at: '2026-12-02T10:00:00.000Z',
          updated_at: '2026-12-02T10:00:00.000Z',
          notification_id: null,
          delivery_metadata: null,
          duration_mins: null,
        },
        updatedAt: '2026-12-02T10:00:00.000Z',
      });

      // Simulate 503 offline failure
      const sentEnvelopeIds: string[] = [];
      globalThis.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
        .mockImplementationOnce(async (_url: string, init: RequestInit) => {
          const body = JSON.parse(String(init.body));
          for (const env of body.envelopes) sentEnvelopeIds.push(env.envelope_id);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              accepted: body.envelopes.length,
              server_seqs: Object.fromEntries(body.envelopes.map((e: any, i: number) => [e.envelope_id, i + 1])),
            }),
          } as any;
        });

      const firstAttempt = await svc.pushPending();
      expect(firstAttempt.pushed).toBe(0);
      expect(firstAttempt.failed).toBe(1);
      expect((await svc.getStatus()).pendingOutboxCount).toBe(1);

      const secondAttempt = await svc.pushPending();
      expect(secondAttempt.pushed).toBe(1);
      expect(secondAttempt.failed).toBe(0);
      expect((await svc.getStatus()).pendingOutboxCount).toBe(0);
      expect(sentEnvelopeIds.length).toBe(1);
    });

    test('quarantines poisoned/tampered envelope without mutating SQLite and handles 403 revocation', async () => {
      const primaryKeys = generateDeviceKeyPair();
      const primaryX25519 = deriveX25519KeyPairFromEd25519(primaryKeys.privateKey);
      const secondaryKeys = generateDeviceKeyPair();

      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ID] = 'secondary-1';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ROLE] = 'secondary';
      inMemoryAppConfigStore[CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID] = 'primary-1';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_PUBLIC_KEY] = secondaryKeys.publicKey;
      inMemorySecureStore[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = secondaryKeys.privateKey;
      inMemoryAppConfigStore[CONFIG_KEYS.SYNC_PEER_KEYS] = JSON.stringify({
        'primary-1': {
          ed25519PublicKey: primaryKeys.publicKey,
          x25519PublicKey: primaryX25519.publicKey,
        },
      });

      const db = new InMemorySQLiteDatabase();
      const remRepo = new ReminderRepository(async () => db);
      const svc = new SyncService({ reminderRepo: remRepo });

      const secondaryX25519 = deriveX25519KeyPairFromEd25519(secondaryKeys.privateKey);
      const validEnv = encryptSyncEnvelope({
        payload: {
          entityType: 'reminder',
          entityId: 'rem-poison',
          operation: 'upsert',
          record: {
            id: 'rem-poison',
            title: 'Should not be saved',
            body: null,
            scheduled_at: '2026-12-02T14:00:00.000Z',
            status: 'active',
            created_at: '2026-12-02T10:00:00.000Z',
            updated_at: '2026-12-02T10:00:00.000Z',
            notification_id: null,
            delivery_metadata: null,
            duration_mins: null,
          },
          updatedAt: '2026-12-02T10:00:00.000Z',
          senderDeviceId: 'primary-1',
        },
        senderDeviceId: 'primary-1',
        senderEd25519SecretKey: primaryKeys.privateKey,
        recipientDeviceId: 'secondary-1',
        recipientX25519PublicKey: secondaryX25519.publicKey,
        envelopeId: 'env-poison-1',
      });

      // Tamper ciphertext
      const poisonedEnv = {
        ...validEnv,
        server_seq: 1,
        primary_device_id: 'primary-1',
        sender_device_id: 'primary-1',
        ciphertext: 'AAAA' + validEnv.ciphertext.slice(4),
      };

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      globalThis.fetch = jest
        .fn()
        // pull returns poisoned envelope
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ envelopes: [poisonedEnv], has_more: false }),
        })
        // ack quarantines poisoned envelope
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ acked: 1 }),
        })
        // next pull returns 403 revocation
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          json: async () => ({ detail: 'Device link has been revoked or does not exist.' }),
        });

      const pullRes = await svc.pullAndApply();
      expect(pullRes.pulled).toBe(1);
      expect(pullRes.applied).toBe(0);
      expect(pullRes.ignored).toBe(1);
      expect(await remRepo.getById('rem-poison')).toBeNull();
      warnSpy.mockRestore();

      // Trigger 403 revocation
      await svc.pullAndApply();
      const statusAfterRevoke = await svc.getStatus();
      expect(statusAfterRevoke.revoked).toBe(true);
      expect(inMemoryAppConfigStore[CONFIG_KEYS.SYNC_PEER_KEYS]).toBeUndefined();
      expect(inMemoryAppConfigStore[CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID]).toBeUndefined();
      expect(inMemoryAppConfigStore[CONFIG_KEYS.SYNC_LAST_SERVER_SEQ]).toBeUndefined();
    });

    test('bidirectional E2EE sync converges between Primary (Device A) and Secondary (Device B)', async () => {
      // Simulate an in-memory cloud relay shared between Device A and Device B
      const relayQueue: any[] = [];
      let seqCounter = 0;

      const deviceAKeys = generateDeviceKeyPair();
      const deviceAX25519 = deriveX25519KeyPairFromEd25519(deviceAKeys.privateKey);
      const deviceBKeys = generateDeviceKeyPair();
      const deviceBX25519 = deriveX25519KeyPairFromEd25519(deviceBKeys.privateKey);

      const dbA = new InMemorySQLiteDatabase();
      const dbB = new InMemorySQLiteDatabase();
      const remRepoA = new ReminderRepository(async () => dbA);
      const remRepoB = new ReminderRepository(async () => dbB);

      // Helper to run fetch against the simulated relay
      const makeRelayFetch = () =>
        jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/api/v1/sync/push')) {
            const body = JSON.parse(String(init?.body));
            const server_seqs: Record<string, number> = {};
            for (const env of body.envelopes) {
              const existing = relayQueue.find((q) => q.envelope_id === env.envelope_id);
              if (existing) {
                server_seqs[env.envelope_id] = existing.server_seq;
              } else {
                seqCounter += 1;
                relayQueue.push({
                  ...env,
                  server_seq: seqCounter,
                  primary_device_id: body.primary_device_id,
                  sender_device_id: body.sender_device_id,
                });
                server_seqs[env.envelope_id] = seqCounter;
              }
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({ accepted: body.envelopes.length, server_seqs }),
            } as any;
          }
          if (url.includes('/api/v1/sync/pull')) {
            const parsed = new URL(url);
            const deviceId = parsed.searchParams.get('device_id');
            const afterSeq = Number(parsed.searchParams.get('after_seq') || '0');
            const envs = relayQueue.filter(
              (e) => e.recipient_device_id === deviceId && e.server_seq > afterSeq
            );
            return {
              ok: true,
              status: 200,
              json: async () => ({ envelopes: envs, has_more: false }),
            } as any;
          }
          if (url.endsWith('/api/v1/sync/ack')) {
            const body = JSON.parse(String(init?.body));
            const ackSet = new Set(body.envelope_ids);
            for (let i = relayQueue.length - 1; i >= 0; i--) {
              if (
                relayQueue[i].recipient_device_id === body.device_id &&
                ackSet.has(relayQueue[i].envelope_id)
              ) {
                relayQueue.splice(i, 1);
              }
            }
            return { ok: true, status: 200, json: async () => ({ acked: ackSet.size }) } as any;
          }
          return { ok: false, status: 404, json: async () => ({}) } as any;
        });

      globalThis.fetch = makeRelayFetch();

      // Configure store for Device A (Primary)
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ID] = 'device-a';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ROLE] = 'primary';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_PUBLIC_KEY] = deviceAKeys.publicKey;
      inMemorySecureStore[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = deviceAKeys.privateKey;
      inMemoryAppConfigStore[CONFIG_KEYS.SYNC_PEER_KEYS] = JSON.stringify({
        'device-b': {
          ed25519PublicKey: deviceBKeys.publicKey,
          x25519PublicKey: deviceBX25519.publicKey,
        },
      });

      const svcA = new SyncService({ reminderRepo: remRepoA });
      const remCreated = await remRepoA.create({
        id: 'rem-e2e-1',
        title: 'Buy groceries',
        scheduled_at: '2026-12-02T18:00:00.000Z',
      });
      await svcA.enqueueMutation({
        entityType: 'reminder',
        entityId: remCreated.id,
        operation: 'upsert',
        record: remCreated,
        updatedAt: remCreated.updated_at,
      });
      await svcA.syncOnce();

      // Switch store to Device B (Secondary)
      delete inMemoryAppConfigStore[CONFIG_KEYS.SYNC_OUTBOX];
      delete inMemoryAppConfigStore[CONFIG_KEYS.SYNC_LAST_SERVER_SEQ];
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ID] = 'device-b';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ROLE] = 'secondary';
      inMemoryAppConfigStore[CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID] = 'device-a';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_PUBLIC_KEY] = deviceBKeys.publicKey;
      inMemorySecureStore[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = deviceBKeys.privateKey;
      inMemoryAppConfigStore[CONFIG_KEYS.SYNC_PEER_KEYS] = JSON.stringify({
        'device-a': {
          ed25519PublicKey: deviceAKeys.publicKey,
          x25519PublicKey: deviceAX25519.publicKey,
        },
      });

      const svcB = new SyncService({ reminderRepo: remRepoB });
      await svcB.syncOnce();

      const remOnB = await remRepoB.getById('rem-e2e-1');
      expect(remOnB).not.toBeNull();
      expect(remOnB?.title).toBe('Buy groceries');

      // Device B updates reminder and pushes back to Device A
      const updatedOnB = {
        ...remOnB!,
        title: 'Buy groceries & milk',
        updated_at: new Date(Date.parse(remOnB!.updated_at) + 5000).toISOString(),
      };
      await remRepoB.upsertFromSync(updatedOnB);
      await svcB.enqueueMutation({
        entityType: 'reminder',
        entityId: updatedOnB.id,
        operation: 'upsert',
        record: updatedOnB,
        updatedAt: updatedOnB.updated_at,
      });
      await svcB.syncOnce();

      // Switch store back to Device A and pull
      delete inMemoryAppConfigStore[CONFIG_KEYS.SYNC_OUTBOX];
      delete inMemoryAppConfigStore[CONFIG_KEYS.SYNC_LAST_SERVER_SEQ];
      delete inMemoryAppConfigStore[CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID];
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ID] = 'device-a';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_ROLE] = 'primary';
      inMemoryAppConfigStore[CONFIG_KEYS.DEVICE_PUBLIC_KEY] = deviceAKeys.publicKey;
      inMemorySecureStore[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = deviceAKeys.privateKey;
      inMemoryAppConfigStore[CONFIG_KEYS.SYNC_PEER_KEYS] = JSON.stringify({
        'device-b': {
          ed25519PublicKey: deviceBKeys.publicKey,
          x25519PublicKey: deviceBX25519.publicKey,
        },
      });

      await svcA.syncOnce();
      const remOnA = await remRepoA.getById('rem-e2e-1');
      expect(remOnA?.title).toBe('Buy groceries & milk');
    });
  });
});
