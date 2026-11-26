// Mock expo-constants to avoid importing native ESM in node test runner
jest.mock('expo-constants', () => ({
  expoConfig: {
    extra: {},
  },
}));

jest.mock('expo-device', () => ({
  modelName: 'Pixel 8 Pro',
  deviceName: 'Pixel 8 Pro Phone',
  isDevice: true,
}));

// Dual-device simulated storage
const secondaryConfig: Record<string, string> = {};
const secondarySecure: Record<string, string> = {};

const primaryConfig: Record<string, string> = {};
const primarySecure: Record<string, string> = {};

let activeDevice: 'primary' | 'secondary' = 'secondary';

jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    deleteItem: jest.fn(),
    isAvailable: jest.fn().mockResolvedValue(true),
  },
  AppConfigStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    deleteItem: jest.fn(),
  },
  STORAGE_KEYS: {
    GEMINI_API_KEY: 'pa_gemini_api_key',
    CLOUD_API_KEY: 'pa_cloud_api_key',
    RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
    DEVICE_PRIVATE_KEY: 'pa_device_private_key',
    USER_ID: 'pa_user_id',
  },
  CONFIG_KEYS: {
    CLOUD_API_BASE_URL: 'pa_config_cloud_api_base_url',
    STRICT_PRIVACY_MODE: 'pa_config_strict_privacy_mode',
    DEVICE_ID: 'pa_device_id',
    USER_DISPLAY_NAME: 'pa_user_display_name',
    USER_TIMEZONE: 'pa_user_timezone',
    USER_CREATED_AT: 'pa_user_created_at',
    DEVICE_NAME: 'pa_device_name',
    DEVICE_ROLE: 'pa_device_role',
    DEVICE_PUBLIC_KEY: 'pa_device_public_key',
    DEVICE_REGISTERED_AT: 'pa_device_registered_at',
    LINKED_PRIMARY_DEVICE_ID: 'pa_linked_primary_device_id',
    IS_ONBOARDED: 'pa_is_onboarded',
  },
}));

import nacl from 'tweetnacl';
import { pairingService } from '../services/pairingService';
import {
  SecureCredentialStore,
  AppConfigStore,
  STORAGE_KEYS,
  CONFIG_KEYS,
} from '../config/storage';
import {
  generateDeviceKeyPair,
  getDeviceIdentity,
  getUserProfile,
  decodeBase64,
} from '../services/identityService';

describe('Accountless Multi-Device Pairing Integration (E2E Handshake)', () => {
  // In-memory Cloud Relay state
  interface CloudSession {
    pairing_token: string;
    pairing_code: string;
    secondary_device_id: string;
    secondary_device_name?: string;
    platform: string;
    public_key?: string;
    status: 'pending' | 'approved' | 'expired';
    primary_device_id?: string;
    signature?: string;
    sync_payload?: string;
    expires_at: string;
  }

  const cloudSessions: Map<string, CloudSession> = new Map();
  const cloudLinkedDevices: Map<string, Array<{
    secondary_device_id: string;
    secondary_device_name?: string;
    platform: string;
    public_key?: string;
    linked_at: string;
  }>> = new Map();

  beforeEach(() => {
    // Reset dual-device stores
    for (const k of Object.keys(secondaryConfig)) delete secondaryConfig[k];
    for (const k of Object.keys(secondarySecure)) delete secondarySecure[k];
    for (const k of Object.keys(primaryConfig)) delete primaryConfig[k];
    for (const k of Object.keys(primarySecure)) delete primarySecure[k];
    cloudSessions.clear();
    cloudLinkedDevices.clear();
    activeDevice = 'secondary';

    // Configure storage mocks (resetMocks in jest.config.js resets these before each test)
    jest.mocked(AppConfigStore.getItem).mockImplementation(async (key: string) => {
      const store = activeDevice === 'primary' ? primaryConfig : secondaryConfig;
      return store[key] ?? null;
    });

    jest.mocked(AppConfigStore.setItem).mockImplementation(async (key: string, value: string) => {
      const store = activeDevice === 'primary' ? primaryConfig : secondaryConfig;
      store[key] = value;
      return true;
    });

    jest.mocked(AppConfigStore.deleteItem).mockImplementation(async (key: string) => {
      const store = activeDevice === 'primary' ? primaryConfig : secondaryConfig;
      delete store[key];
      return true;
    });

    jest.mocked(SecureCredentialStore.getItem).mockImplementation(async (key: string) => {
      const store = activeDevice === 'primary' ? primarySecure : secondarySecure;
      return { success: true, value: store[key] ?? null };
    });

    jest.mocked(SecureCredentialStore.setItem).mockImplementation(async (key: string, value: string) => {
      const store = activeDevice === 'primary' ? primarySecure : secondarySecure;
      store[key] = value;
      return { success: true };
    });

    jest.mocked(SecureCredentialStore.deleteItem).mockImplementation(async (key: string) => {
      const store = activeDevice === 'primary' ? primarySecure : secondarySecure;
      delete store[key];
      return { success: true };
    });

    // Setup Mock Fetch routing to the in-memory Cloud Relay backend
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(init.body as string) : null;

      // 1. Create Session
      if (url.endsWith('/api/v1/pairing/session') && method === 'POST') {
        const token = `tok_${Math.random().toString(36).substring(2, 10)}`;
        const code = `PA-${Math.floor(1000 + Math.random() * 9000)}`;
        const session: CloudSession = {
          pairing_token: token,
          pairing_code: code,
          secondary_device_id: body.secondary_device_id,
          secondary_device_name: body.secondary_device_name,
          platform: body.platform || 'web',
          public_key: body.public_key,
          status: 'pending',
          expires_at: new Date(Date.now() + 300000).toISOString(),
        };
        cloudSessions.set(token, session);
        return {
          ok: true,
          status: 200,
          json: async () => session,
        } as Response;
      }

      // 2. Poll Status
      const statusMatch = url.match(/\/api\/v1\/pairing\/session\/([^/]+)\/status/);
      if (statusMatch && method === 'GET') {
        const token = statusMatch[1];
        const session = cloudSessions.get(token);
        if (!session) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ detail: 'Session not found or expired' }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: session.status,
            primary_device_id: session.primary_device_id,
            sync_payload: session.sync_payload,
            expires_at: session.expires_at,
          }),
        } as Response;
      }

      // 3. Claim Pairing Code
      if (url.endsWith('/api/v1/pairing/claim') && method === 'POST') {
        const code = body.pairing_code;
        const session = Array.from(cloudSessions.values()).find((s) => s.pairing_code === code);
        if (!session) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ detail: 'Invalid or expired pairing code' }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            pairing_token: session.pairing_token,
            secondary_device_id: session.secondary_device_id,
            secondary_device_name: session.secondary_device_name,
            platform: session.platform,
            expires_at: session.expires_at,
          }),
        } as Response;
      }

      // 4. Approve Pairing Session
      if (url.endsWith('/api/v1/pairing/approve') && method === 'POST') {
        const token = body.pairing_token;
        const session = cloudSessions.get(token);
        if (!session) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ detail: 'Session not found' }),
          } as Response;
        }

        session.status = 'approved';
        session.primary_device_id = body.primary_device_id;
        session.signature = body.signature;
        session.sync_payload = body.sync_payload;

        // Register linked device
        const existing = cloudLinkedDevices.get(body.primary_device_id) || [];
        existing.push({
          secondary_device_id: session.secondary_device_id,
          secondary_device_name: session.secondary_device_name,
          platform: session.platform,
          public_key: session.public_key,
          linked_at: new Date().toISOString(),
        });
        cloudLinkedDevices.set(body.primary_device_id, existing);

        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'approved',
            secondary_device_id: session.secondary_device_id,
            secondary_device_name: session.secondary_device_name,
          }),
        } as Response;
      }

      // 5. List Linked Devices
      const devicesMatch = url.match(/\/api\/v1\/pairing\/devices\?primary_device_id=([^&]+)/);
      if (devicesMatch && method === 'GET') {
        const primaryId = decodeURIComponent(devicesMatch[1]);
        const list = cloudLinkedDevices.get(primaryId) || [];
        return {
          ok: true,
          status: 200,
          json: async () => list,
        } as Response;
      }

      // 6. Revoke Linked Device
      const revokeMatch = url.match(/\/api\/v1\/pairing\/devices\/([^/]+)\/revoke\?primary_device_id=([^&]+)/);
      if (revokeMatch && method === 'POST') {
        const secondaryId = decodeURIComponent(revokeMatch[1]);
        const primaryId = decodeURIComponent(revokeMatch[2]);
        const list = cloudLinkedDevices.get(primaryId) || [];
        const filtered = list.filter((d) => d.secondary_device_id !== secondaryId);
        cloudLinkedDevices.set(primaryId, filtered);
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true }),
        } as Response;
      }

      return {
        ok: false,
        status: 404,
        json: async () => ({ detail: 'Route not found' }),
      } as Response;
    });
  });

  it('completes the full cryptographic accountless handshake across primary and secondary devices', async () => {
    // ==========================================
    // PHASE 1: Initialize Primary Mobile Controller
    // ==========================================
    activeDevice = 'primary';
    const primaryKeypair = generateDeviceKeyPair();
    primaryConfig[CONFIG_KEYS.DEVICE_ID] = 'phone-controller-uuid-1';
    primaryConfig[CONFIG_KEYS.DEVICE_NAME] = 'Pixel 8 Pro (Primary)';
    primaryConfig[CONFIG_KEYS.DEVICE_ROLE] = 'primary';
    primaryConfig[CONFIG_KEYS.DEVICE_PUBLIC_KEY] = primaryKeypair.publicKey;
    primarySecure[STORAGE_KEYS.DEVICE_PRIVATE_KEY] = primaryKeypair.privateKey;
    primaryConfig[CONFIG_KEYS.USER_DISPLAY_NAME] = 'Alice Developer';
    primaryConfig[CONFIG_KEYS.USER_TIMEZONE] = 'America/New_York';
    primaryConfig[CONFIG_KEYS.IS_ONBOARDED] = 'true';

    const verifiedPrimaryId = await getDeviceIdentity();
    expect(verifiedPrimaryId?.deviceId).toBe('phone-controller-uuid-1');
    const verifiedPrimaryProfile = await getUserProfile();
    expect(verifiedPrimaryProfile?.displayName).toBe('Alice Developer');

    // ==========================================
    // PHASE 2: Secondary Device creates Pairing Session
    // ==========================================
    activeDevice = 'secondary';
    const sessionData = await pairingService.createPairingSession();

    expect(sessionData.pairingToken).toBeDefined();
    expect(sessionData.pairingCode).toMatch(/^PA-\d{4}$/);
    expect(sessionData.secondaryDeviceId).toBeDefined();

    // Verify secondary device generated identity locally
    const secondaryIdentity = await getDeviceIdentity();
    expect(secondaryIdentity?.deviceId).toBe(sessionData.secondaryDeviceId);
    expect(secondaryIdentity?.role).toBe('secondary');
    expect(secondaryConfig[CONFIG_KEYS.IS_ONBOARDED]).toBeUndefined();

    // ==========================================
    // PHASE 3: Primary Controller enters Pairing Code & Approves with Ed25519 Signature
    // ==========================================
    activeDevice = 'primary';
    const approvalResult = await pairingService.claimAndApprovePairing(sessionData.pairingCode);

    expect(approvalResult.success).toBe(true);
    expect(approvalResult.secondaryDeviceId).toBe(sessionData.secondaryDeviceId);

    // Verify Cloud Relay session state was updated and signature was generated with Ed25519
    const relaySession = cloudSessions.get(sessionData.pairingToken);
    expect(relaySession?.status).toBe('approved');
    expect(relaySession?.primary_device_id).toBe('phone-controller-uuid-1');
    expect(relaySession?.signature).toBeDefined();

    // Cryptographically verify the Ed25519 signature
    const signatureBytes = decodeBase64(relaySession!.signature!);
    const expectedMessage = new TextEncoder().encode(`pair:${sessionData.pairingToken}:phone-controller-uuid-1`);
    const primaryPublicKeyBytes = decodeBase64(primaryKeypair.publicKey);
    const isValidSignature = nacl.sign.detached.verify(
      expectedMessage,
      signatureBytes,
      primaryPublicKeyBytes
    );
    expect(isValidSignature).toBe(true);

    // ==========================================
    // PHASE 4: Secondary Device polls status and receives Approved Sync Payload
    // ==========================================
    activeDevice = 'secondary';
    let syncResult: { displayName: string; timezone: string } | null = null;
    let expiredCalled = false;

    await new Promise<void>((resolve) => {
      pairingService.pollPairingStatus(
        sessionData.pairingToken,
        (sync) => {
          syncResult = sync;
          resolve();
        },
        () => {
          expiredCalled = true;
          resolve();
        }
      );
    });

    expect(expiredCalled).toBe(false);
    expect(syncResult).toEqual({
      displayName: 'Alice Developer',
      timezone: 'America/New_York',
    });

    // Check secondary device synced configs
    expect(secondaryConfig[CONFIG_KEYS.USER_DISPLAY_NAME]).toBe('Alice Developer');
    expect(secondaryConfig[CONFIG_KEYS.USER_TIMEZONE]).toBe('America/New_York');
    expect(secondaryConfig[CONFIG_KEYS.LINKED_PRIMARY_DEVICE_ID]).toBe('phone-controller-uuid-1');
    expect(secondaryConfig[CONFIG_KEYS.DEVICE_ROLE]).toBe('secondary');
    expect(secondaryConfig[CONFIG_KEYS.IS_ONBOARDED]).toBe('true');

    // ==========================================
    // PHASE 5: Primary Lists Linked Devices & Revokes
    // ==========================================
    activeDevice = 'primary';
    const linkedDevices = await pairingService.listLinkedDevices();
    expect(linkedDevices.length).toBe(1);
    expect(linkedDevices[0].secondary_device_id).toBe(sessionData.secondaryDeviceId);

    const revokeSuccess = await pairingService.revokeLinkedDevice(sessionData.secondaryDeviceId);
    expect(revokeSuccess).toBe(true);

    const linkedAfterRevoke = await pairingService.listLinkedDevices();
    expect(linkedAfterRevoke.length).toBe(0);
  });
});
