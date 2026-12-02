import nacl from 'tweetnacl';
import { Platform } from 'react-native';
import {
  AppConfigStore,
  SecureCredentialStore,
  CONFIG_KEYS,
  STORAGE_KEYS,
} from '../config/storage';
import { envConfig } from '../config/env';
import {
  encodeBase64,
  decodeBase64,
  getDeviceIdentity,
  getUserProfile,
  generateDeviceKeyPair,
  generateUUID,
  DeviceIdentity,
  UserProfile,
} from './identityService';
import { deriveX25519KeyPairFromEd25519 } from './syncCryptoService';

export interface SyncPeerKeyBundle {
  ed25519PublicKey: string;
  x25519PublicKey: string;
}

async function loadSyncPeerKeys(): Promise<Record<string, SyncPeerKeyBundle>> {
  const raw = await AppConfigStore.getItem(CONFIG_KEYS.SYNC_PEER_KEYS);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function saveSyncPeerKey(deviceId: string, bundle: SyncPeerKeyBundle): Promise<void> {
  if (!deviceId) return;
  const current = await loadSyncPeerKeys();
  current[deviceId] = bundle;
  await AppConfigStore.setItem(CONFIG_KEYS.SYNC_PEER_KEYS, JSON.stringify(current));
}

async function removeSyncPeerKey(deviceId: string): Promise<void> {
  if (!deviceId) return;
  const current = await loadSyncPeerKeys();
  if (deviceId in current) {
    delete current[deviceId];
    await AppConfigStore.setItem(CONFIG_KEYS.SYNC_PEER_KEYS, JSON.stringify(current));
  }
}

function parsePeerPublicKeyPayload(rawPublicKey: unknown): SyncPeerKeyBundle | null {
  if (typeof rawPublicKey !== 'string' || !rawPublicKey.trim()) return null;
  try {
    const parsed = JSON.parse(rawPublicKey);
    if (
      parsed &&
      typeof parsed.ed25519PublicKey === 'string' &&
      typeof parsed.x25519PublicKey === 'string'
    ) {
      return {
        ed25519PublicKey: parsed.ed25519PublicKey,
        x25519PublicKey: parsed.x25519PublicKey,
      };
    }
  } catch {
    // Legacy pairing payload: raw Ed25519 public key without X25519
  }
  return null;
}

export interface PairingSessionData {
  pairingToken: string;
  pairingCode: string;
  expiresAt: string;
  secondaryDeviceId: string;
}

export interface LinkedDevice {
  secondary_device_id: string;
  secondary_device_name?: string | null;
  platform: string;
  public_key?: string | null;
  linked_at?: string;
  last_active_at?: string;
}

export interface PairingApprovalResult {
  success: boolean;
  secondaryDeviceId?: string;
  secondaryDeviceName?: string;
  error?: string;
}

/**
 * Resolves the active Cloud API Base URL.
 */
async function getCloudApiBaseUrl(): Promise<string> {
  const stored = await AppConfigStore.getItem(CONFIG_KEYS.CLOUD_API_BASE_URL);
  const base = stored || envConfig.cloudApiBaseUrl || 'http://localhost:8000';
  return base.replace(/\/+$/, '');
}

/**
 * Resolves the Cloud API Key from SecureStore or fallback env.
 */
async function getCloudApiKey(): Promise<string | undefined> {
  const stored = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
  return stored?.value?.trim() || undefined;
}

export class PairingService {
  /**
   * (WEB / COMPANION DEVICE)
   * Creates an ephemeral pairing session and returns pairing token and code to display in QR.
   */
  async createPairingSession(): Promise<PairingSessionData> {
    const baseUrl = await getCloudApiBaseUrl();
    const apiKey = await getCloudApiKey();

    // Ensure we have a local secondary device identity
    let identity = await getDeviceIdentity();
    if (!identity) {
      const keypair = generateDeviceKeyPair();
      const deviceId = generateUUID();
      const deviceName =
        Platform.OS === 'web'
          ? typeof navigator !== 'undefined'
            ? `Web Browser (${navigator.userAgent.includes('Windows') ? 'Windows' : 'Desktop'})`
            : 'Web Browser'
          : 'Companion Device';

      await Promise.all([
        AppConfigStore.setItem(CONFIG_KEYS.DEVICE_ID, deviceId),
        AppConfigStore.setItem(CONFIG_KEYS.DEVICE_NAME, deviceName),
        AppConfigStore.setItem(CONFIG_KEYS.DEVICE_ROLE, 'secondary'),
        AppConfigStore.setItem(CONFIG_KEYS.DEVICE_PUBLIC_KEY, keypair.publicKey),
        SecureCredentialStore.setItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY, keypair.privateKey),
      ]);

      identity = {
        deviceId,
        deviceName,
        platform: Platform.OS === 'web' ? 'web' : 'android',
        role: 'secondary',
        publicKey: keypair.publicKey,
        registeredAt: new Date().toISOString(),
      };
    }

    let publicKeyPayload = identity.publicKey;
    const privRes = await SecureCredentialStore.getItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY);
    if (privRes?.value) {
      try {
        const x25519 = deriveX25519KeyPairFromEd25519(privRes.value);
        publicKeyPayload = JSON.stringify({
          ed25519PublicKey: identity.publicKey,
          x25519PublicKey: x25519.publicKey,
        });
      } catch {
        // Fallback to raw Ed25519 public key
      }
    }

    const payload = {
      secondary_device_id: identity.deviceId,
      secondary_device_name: identity.deviceName,
      platform: identity.platform,
      public_key: publicKeyPayload,
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    const response = await fetch(`${baseUrl}/api/v1/pairing/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errJson = await response.json().catch(() => null);
      throw new Error(errJson?.detail || `Failed to create pairing session (HTTP ${response.status})`);
    }

    const data = await response.json();
    return {
      pairingToken: data.pairing_token,
      pairingCode: data.pairing_code,
      expiresAt: data.expires_at,
      secondaryDeviceId: identity.deviceId,
    };
  }

  /**
   * (WEB / COMPANION DEVICE)
   * Polls the pairing session status until approved, expired, or aborted.
   */
  async pollPairingStatus(
    pairingToken: string,
    onApproved: (syncData: { displayName: string; timezone: string }) => void,
    onExpired: () => void,
    abortSignal?: AbortSignal
  ): Promise<void> {
    const baseUrl = await getCloudApiBaseUrl();
    const apiKey = await getCloudApiKey();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    const check = async () => {
      if (abortSignal?.aborted) return;

      try {
        const resp = await fetch(`${baseUrl}/api/v1/pairing/session/${pairingToken}/status`, {
          method: 'GET',
          headers,
          signal: abortSignal,
        });

        if (!resp.ok) {
          if (resp.status === 404 || resp.status === 410) {
            onExpired();
            return;
          }
          return;
        }

        const data = await resp.json();

        if (data.status === 'approved' && data.sync_payload) {
          // Unpack sync payload and apply to secondary device
          try {
            const parsedSync = JSON.parse(data.sync_payload);
            const displayName = parsedSync.displayName || 'User';
            const timezone = parsedSync.timezone || 'UTC';
            const primaryDeviceId = data.primary_device_id || '';

            await Promise.all([
              AppConfigStore.setItem(CONFIG_KEYS.USER_DISPLAY_NAME, displayName),
              AppConfigStore.setItem(CONFIG_KEYS.USER_TIMEZONE, timezone),
              AppConfigStore.setItem(CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID, primaryDeviceId),
              AppConfigStore.setItem(CONFIG_KEYS.DEVICE_ROLE, 'secondary'),
              AppConfigStore.setItem(CONFIG_KEYS.IS_ONBOARDED, 'true'),
            ]);

            if (
              primaryDeviceId &&
              typeof parsedSync.primaryEd25519PublicKey === 'string' &&
              typeof parsedSync.primaryX25519PublicKey === 'string'
            ) {
              await saveSyncPeerKey(primaryDeviceId, {
                ed25519PublicKey: parsedSync.primaryEd25519PublicKey,
                x25519PublicKey: parsedSync.primaryX25519PublicKey,
              });
            }

            onApproved({ displayName, timezone });
            return;
          } catch {
            onExpired();
            return;
          }
        }

        if (data.status === 'expired') {
          onExpired();
          return;
        }

        // Continue polling every 2 seconds if still pending
        setTimeout(check, 2000);
      } catch {
        if (!abortSignal?.aborted) {
          setTimeout(check, 3000);
        }
      }
    };

    check();
  }

  /**
   * (MOBILE / PRIMARY CONTROLLER)
   * Claims a pairing code entered or scanned by user, verifies it, and submits cryptographic approval.
   */
  async claimAndApprovePairing(pairingCode: string): Promise<PairingApprovalResult> {
    const cleanCode = pairingCode.trim().toUpperCase();
    if (!cleanCode) {
      return { success: false, error: 'Please enter a pairing code.' };
    }

    const baseUrl = await getCloudApiBaseUrl();
    const apiKey = await getCloudApiKey();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    // 1. Claim code
    const claimResp = await fetch(`${baseUrl}/api/v1/pairing/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pairing_code: cleanCode }),
    });

    if (!claimResp.ok) {
      const errJson = await claimResp.json().catch(() => null);
      return {
        success: false,
        error: errJson?.detail || `Pairing code not found or expired (HTTP ${claimResp.status})`,
      };
    }

    const sessionData = await claimResp.json();
    const token = sessionData.pairing_token;

    // 2. Load primary device identity & secret key for signature
    const [identity, userProfile, privateKeyResult] = await Promise.all([
      getDeviceIdentity(),
      getUserProfile(),
      SecureCredentialStore.getItem(STORAGE_KEYS.DEVICE_PRIVATE_KEY),
    ]);

    if (!identity || !privateKeyResult?.value) {
      return { success: false, error: 'Primary device identity not initialized.' };
    }

    // Sign authorization payload with Ed25519
    const secretKeyBytes = decodeBase64(privateKeyResult.value);
    const messageToSign = new TextEncoder().encode(`pair:${token}:${identity.deviceId}`);
    const signatureBytes = nacl.sign.detached(messageToSign, secretKeyBytes);
    const signatureBase64 = encodeBase64(signatureBytes);

    let primaryX25519PublicKey: string | undefined;
    try {
      primaryX25519PublicKey = deriveX25519KeyPairFromEd25519(privateKeyResult.value).publicKey;
    } catch {
      primaryX25519PublicKey = undefined;
    }

    const syncPayload = JSON.stringify({
      displayName: userProfile?.displayName || 'User',
      timezone: userProfile?.timezone || 'UTC',
      primaryDeviceId: identity.deviceId,
      primaryEd25519PublicKey: identity.publicKey,
      ...(primaryX25519PublicKey ? { primaryX25519PublicKey } : {}),
    });

    // 3. Submit approval
    const approveResp = await fetch(`${baseUrl}/api/v1/pairing/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        pairing_token: token,
        primary_device_id: identity.deviceId,
        signature: signatureBase64,
        sync_payload: syncPayload,
      }),
    });

    if (!approveResp.ok) {
      const errJson = await approveResp.json().catch(() => null);
      return {
        success: false,
        error: errJson?.detail || 'Failed to approve pairing session.',
      };
    }

    const approveData = await approveResp.json();
    const secondaryDeviceId = approveData.secondary_device_id || sessionData.secondary_device_id;
    const secondaryPeerBundle = parsePeerPublicKeyPayload(sessionData.public_key);
    if (secondaryDeviceId && secondaryPeerBundle) {
      await saveSyncPeerKey(secondaryDeviceId, secondaryPeerBundle);
    }

    return {
      success: true,
      secondaryDeviceId: approveData.secondary_device_id,
      secondaryDeviceName: approveData.secondary_device_name || sessionData.secondary_device_name,
    };
  }

  /**
   * (MOBILE / PRIMARY CONTROLLER)
   * Lists all companion devices linked to this primary device.
   */
  async listLinkedDevices(): Promise<LinkedDevice[]> {
    const identity = await getDeviceIdentity();
    if (!identity) return [];

    const baseUrl = await getCloudApiBaseUrl();
    const apiKey = await getCloudApiKey();

    const headers: Record<string, string> = {};
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    try {
      const resp = await fetch(
        `${baseUrl}/api/v1/pairing/devices?primary_device_id=${encodeURIComponent(identity.deviceId)}`,
        { method: 'GET', headers }
      );
      if (!resp.ok) return [];
      return await resp.json();
    } catch {
      return [];
    }
  }

  /**
   * (MOBILE / PRIMARY CONTROLLER)
   * Revokes a companion device.
   */
  async revokeLinkedDevice(secondaryDeviceId: string): Promise<boolean> {
    const identity = await getDeviceIdentity();
    if (!identity) return false;

    const baseUrl = await getCloudApiBaseUrl();
    const apiKey = await getCloudApiKey();

    const headers: Record<string, string> = {};
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    try {
      const resp = await fetch(
        `${baseUrl}/api/v1/pairing/devices/${encodeURIComponent(secondaryDeviceId)}/revoke?primary_device_id=${encodeURIComponent(identity.deviceId)}`,
        { method: 'POST', headers }
      );
      if (!resp.ok) return false;
      const data = await resp.json();
      if (data.success) {
        await removeSyncPeerKey(secondaryDeviceId);
      }
      return Boolean(data.success);
    } catch {
      return false;
    }
  }
}

export const pairingService = new PairingService();
