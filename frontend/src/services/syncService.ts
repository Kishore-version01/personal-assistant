import {
  AppConfigStore,
  CONFIG_KEYS,
  SecureCredentialStore,
  STORAGE_KEYS,
} from '../config/storage';
import { envConfig } from '../config/env';
import {
  ConversationRepository,
  MemoryRepository,
  MessageRepository,
  ProposalRepository,
  ReminderRepository,
} from '../db';
import type {
  LocalConversation,
  LocalMemory,
  LocalMessage,
  LocalProposal,
  LocalReminder,
} from '../db/types';
import { generateUUID } from './identityService';
import {
  decryptSyncEnvelope,
  encryptSyncEnvelope,
  type EncryptedSyncEnvelope,
  type SyncMutationPayload,
} from './syncCryptoService';
import type { SyncPeerKeyBundle } from './pairingService';

const MAX_PUSH_CHUNK = 50;
const PULL_PAGE_LIMIT = 50;

export interface SyncStatus {
  isSyncing: boolean;
  lastSyncedAt: string | null;
  pendingOutboxCount: number;
  revoked: boolean;
  lastError: string | null;
}

interface OutboxItem<T = unknown> {
  envelopeId: string;
  mutation: SyncMutationPayload<T>;
}

interface SyncRepositories {
  conversationRepo?: ConversationRepository;
  messageRepo?: MessageRepository;
  memoryRepo?: MemoryRepository;
  reminderRepo?: ReminderRepository;
  proposalRepo?: ProposalRepository;
}

interface PulledEnvelope extends EncryptedSyncEnvelope {
  server_seq: number;
  primary_device_id: string;
  sender_device_id: string;
}

async function getCloudApiBaseUrl(): Promise<string> {
  const stored = await AppConfigStore.getItem(CONFIG_KEYS.CLOUD_API_BASE_URL);
  const base = stored || envConfig.cloudApiBaseUrl || 'http://localhost:8000';
  return base.replace(/\/+$/, '');
}

async function getCloudHeaders(): Promise<Record<string, string>> {
  const stored = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const apiKey = stored?.value?.trim();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }
  return headers;
}

export class SyncService {
  private readonly conversationRepo: ConversationRepository;
  private readonly messageRepo: MessageRepository;
  private readonly memoryRepo: MemoryRepository;
  private readonly reminderRepo: ReminderRepository;
  private readonly proposalRepo: ProposalRepository;

  private isSyncing = false;
  private lastSyncedAt: string | null = null;
  private revoked = false;
  private lastError: string | null = null;

  constructor(repos: SyncRepositories = {}) {
    this.conversationRepo = repos.conversationRepo ?? new ConversationRepository();
    this.messageRepo = repos.messageRepo ?? new MessageRepository();
    this.memoryRepo = repos.memoryRepo ?? new MemoryRepository();
    this.reminderRepo = repos.reminderRepo ?? new ReminderRepository();
    this.proposalRepo = repos.proposalRepo ?? new ProposalRepository();
  }

  private async loadOutbox(): Promise<OutboxItem[]> {
    const raw = await AppConfigStore.getItem(CONFIG_KEYS.SYNC_OUTBOX);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private async saveOutbox(items: OutboxItem[]): Promise<void> {
    await AppConfigStore.setItem(CONFIG_KEYS.SYNC_OUTBOX, JSON.stringify(items));
  }

  private async loadPeerKeys(): Promise<Record<string, SyncPeerKeyBundle>> {
    const raw = await AppConfigStore.getItem(CONFIG_KEYS.SYNC_PEER_KEYS);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private async loadDeviceContext(): Promise<{
    deviceId: string;
    primaryDeviceId: string;
    ed25519SecretKey: string;
  } | null> {
    const [deviceId, role, linkedPrimary, privKeyRes] = await Promise.all([
      AppConfigStore.getItem(CONFIG_KEYS.DEVICE_ID),
      AppConfigStore.getItem(CONFIG_KEYS.DEVICE_ROLE),
      AppConfigStore.getItem(CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID),
      SecureCredentialStore.getItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY),
    ]);

    if (!deviceId || !privKeyRes?.value) {
      return null;
    }

    const primaryDeviceId = role === 'primary' ? deviceId : linkedPrimary || '';
    if (!primaryDeviceId) {
      return null;
    }

    return {
      deviceId,
      primaryDeviceId,
      ed25519SecretKey: privKeyRes.value,
    };
  }

  async enqueueMutation<T>(
    mutation: Omit<SyncMutationPayload<T>, 'senderDeviceId'>
  ): Promise<void> {
    if (this.revoked) return;
    const deviceId = (await AppConfigStore.getItem(CONFIG_KEYS.DEVICE_ID)) || '';
    const outbox = await this.loadOutbox();
    outbox.push({
      envelopeId: generateUUID(),
      mutation: {
        ...mutation,
        senderDeviceId: deviceId,
      },
    });
    await this.saveOutbox(outbox);
  }

  async pushPending(): Promise<{ pushed: number; failed: number }> {
    if (this.revoked) {
      return { pushed: 0, failed: 0 };
    }

    const outbox = await this.loadOutbox();
    if (outbox.length === 0) {
      return { pushed: 0, failed: 0 };
    }

    const ctx = await this.loadDeviceContext();
    const peerKeys = await this.loadPeerKeys();
    const peerEntries = Object.entries(peerKeys);
    if (!ctx || peerEntries.length === 0) {
      return { pushed: 0, failed: 0 };
    }

    const baseUrl = await getCloudApiBaseUrl();
    const headers = await getCloudHeaders();

    // Build encrypted envelopes paired with their originating outbox item index
    const itemEnvelopes: Array<{ itemIndex: number; envelope: EncryptedSyncEnvelope }> = [];
    for (let i = 0; i < outbox.length; i++) {
      const item = outbox[i];
      for (const [peerDeviceId, bundle] of peerEntries) {
        const envelopeId =
          peerEntries.length === 1 ? item.envelopeId : `${item.envelopeId}:${peerDeviceId}`;
        const envelope = encryptSyncEnvelope({
          payload: item.mutation,
          senderDeviceId: ctx.deviceId,
          senderEd25519SecretKey: ctx.ed25519SecretKey,
          recipientDeviceId: peerDeviceId,
          recipientX25519PublicKey: bundle.x25519PublicKey,
          envelopeId,
        });
        itemEnvelopes.push({ itemIndex: i, envelope });
      }
    }

    let pushedItems = 0;
    const pushedIndices = new Set<number>();

    for (let start = 0; start < itemEnvelopes.length; start += MAX_PUSH_CHUNK) {
      const chunk = itemEnvelopes.slice(start, start + MAX_PUSH_CHUNK);
      try {
        const resp = await fetch(`${baseUrl}/api/v1/sync/push`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            primary_device_id: ctx.primaryDeviceId,
            sender_device_id: ctx.deviceId,
            envelopes: chunk.map((c) => c.envelope),
          }),
        });

        if (resp.status === 403) {
          this.lastError = 'Device link has been revoked.';
          await this.handleRevocation();
          return { pushed: pushedItems, failed: outbox.length - pushedIndices.size };
        }

        if (!resp.ok) {
          this.lastError = `Sync push failed with HTTP ${resp.status}`;
          break;
        }

        for (const entry of chunk) {
          pushedIndices.add(entry.itemIndex);
        }
        pushedItems = pushedIndices.size;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : 'Sync push network error';
        break;
      }
    }

    if (pushedIndices.size > 0) {
      const remaining = outbox.filter((_, idx) => !pushedIndices.has(idx));
      await this.saveOutbox(remaining);
    }

    return {
      pushed: pushedIndices.size,
      failed: outbox.length - pushedIndices.size,
    };
  }

  private async applyDecryptedMutation(payload: SyncMutationPayload): Promise<boolean> {
    const { entityType, entityId, operation, record, updatedAt } = payload;

    switch (entityType) {
      case 'conversation': {
        if (operation === 'delete') {
          return (await this.conversationRepo.deleteFromSync(entityId, updatedAt)).applied;
        }
        if (record) {
          return (await this.conversationRepo.upsertFromSync(record as LocalConversation)).applied;
        }
        return false;
      }
      case 'message': {
        if (operation === 'upsert' && record) {
          return (await this.messageRepo.upsertFromSync(record as LocalMessage)).applied;
        }
        return false;
      }
      case 'memory': {
        if (operation === 'delete') {
          return (await this.memoryRepo.deleteFromSync(entityId, updatedAt)).applied;
        }
        if (record) {
          return (await this.memoryRepo.upsertFromSync(record as LocalMemory)).applied;
        }
        return false;
      }
      case 'reminder': {
        if (operation === 'delete') {
          return (await this.reminderRepo.deleteFromSync(entityId, updatedAt)).applied;
        }
        if (record) {
          return (await this.reminderRepo.upsertFromSync(record as LocalReminder)).applied;
        }
        return false;
      }
      case 'proposal': {
        if (operation === 'delete') {
          return (await this.proposalRepo.deleteFromSync(entityId, updatedAt)).applied;
        }
        if (record) {
          return (await this.proposalRepo.upsertFromSync(record as LocalProposal)).applied;
        }
        return false;
      }
      default:
        return false;
    }
  }

  async pullAndApply(): Promise<{ pulled: number; applied: number; ignored: number }> {
    if (this.revoked) {
      return { pulled: 0, applied: 0, ignored: 0 };
    }

    const ctx = await this.loadDeviceContext();
    const peerKeys = await this.loadPeerKeys();
    if (!ctx) {
      return { pulled: 0, applied: 0, ignored: 0 };
    }

    const baseUrl = await getCloudApiBaseUrl();
    const headers = await getCloudHeaders();
    const seqRaw = await AppConfigStore.getItem(CONFIG_KEYS.SYNC_LAST_SERVER_SEQ);
    let afterSeq = seqRaw ? Number(seqRaw) || 0 : 0;

    let totalPulled = 0;
    let totalApplied = 0;
    let totalIgnored = 0;

    let hasMore = true;
    while (hasMore && !this.revoked) {
      const pullUrl =
        `${baseUrl}/api/v1/sync/pull` +
        `?primary_device_id=${encodeURIComponent(ctx.primaryDeviceId)}` +
        `&device_id=${encodeURIComponent(ctx.deviceId)}` +
        `&after_seq=${afterSeq}&limit=${PULL_PAGE_LIMIT}`;

      const resp = await fetch(pullUrl, { method: 'GET', headers });
      if (resp.status === 403) {
        this.lastError = 'Device link has been revoked.';
        await this.handleRevocation();
        return { pulled: totalPulled, applied: totalApplied, ignored: totalIgnored };
      }
      if (!resp.ok) {
        this.lastError = `Sync pull failed with HTTP ${resp.status}`;
        break;
      }

      const data = (await resp.json()) as {
        envelopes: PulledEnvelope[];
        has_more: boolean;
      };
      const envelopes = data.envelopes ?? [];
      if (envelopes.length === 0) {
        break;
      }

      totalPulled += envelopes.length;
      const ackedIds: string[] = [];
      let maxSeq = afterSeq;

      for (const env of envelopes) {
        maxSeq = Math.max(maxSeq, env.server_seq);
        const senderBundle = peerKeys[env.sender_device_id];
        if (!senderBundle) {
          console.warn('SyncService: rejected envelope from unknown peer', env.envelope_id);
          totalIgnored += 1;
          ackedIds.push(env.envelope_id);
          continue;
        }

        try {
          const payload = decryptSyncEnvelope({
            envelope: env,
            recipientDeviceId: ctx.deviceId,
            recipientEd25519SecretKey: ctx.ed25519SecretKey,
            senderEd25519PublicKey: senderBundle.ed25519PublicKey,
            senderX25519PublicKey: senderBundle.x25519PublicKey,
          });
          const applied = await this.applyDecryptedMutation(payload);
          if (applied) {
            totalApplied += 1;
          } else {
            totalIgnored += 1;
          }
        } catch {
          console.warn('SyncService: rejected invalid or tampered envelope', env.envelope_id);
          totalIgnored += 1;
        }
        ackedIds.push(env.envelope_id);
      }

      if (ackedIds.length > 0) {
        const ackResp = await fetch(`${baseUrl}/api/v1/sync/ack`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            primary_device_id: ctx.primaryDeviceId,
            device_id: ctx.deviceId,
            envelope_ids: ackedIds,
          }),
        });
        if (ackResp.status === 403) {
          this.lastError = 'Device link has been revoked.';
          await this.handleRevocation();
          return { pulled: totalPulled, applied: totalApplied, ignored: totalIgnored };
        }
        afterSeq = maxSeq;
        await AppConfigStore.setItem(CONFIG_KEYS.SYNC_LAST_SERVER_SEQ, String(afterSeq));
      }

      hasMore = Boolean(data.has_more);
    }

    return { pulled: totalPulled, applied: totalApplied, ignored: totalIgnored };
  }

  async syncOnce(): Promise<SyncStatus> {
    if (this.revoked || this.isSyncing) {
      return this.getStatus();
    }

    this.isSyncing = true;
    this.lastError = null;
    try {
      await this.pushPending();
      if (!this.revoked) {
        await this.pullAndApply();
      }
      if (!this.revoked && !this.lastError) {
        this.lastSyncedAt = new Date().toISOString();
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Sync failed';
    } finally {
      this.isSyncing = false;
    }

    return this.getStatus();
  }

  async handleRevocation(): Promise<void> {
    this.revoked = true;
    await Promise.all([
      AppConfigStore.deleteItem(CONFIG_KEYS.SYNC_PEER_KEYS),
      AppConfigStore.deleteItem(CONFIG_KEYS.SYNC_OUTBOX),
      AppConfigStore.deleteItem(CONFIG_KEYS.SYNC_LAST_SERVER_SEQ),
      AppConfigStore.deleteItem(CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID),
    ]);
  }

  async getStatus(): Promise<SyncStatus> {
    const outbox = await this.loadOutbox();
    return {
      isSyncing: this.isSyncing,
      lastSyncedAt: this.lastSyncedAt,
      pendingOutboxCount: outbox.length,
      revoked: this.revoked,
      lastError: this.lastError,
    };
  }
}

export const syncService = new SyncService();
