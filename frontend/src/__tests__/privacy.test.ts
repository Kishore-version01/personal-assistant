import { PrivacyPolicyService } from '../services/privacyPolicy';
import { AppConfigStore, CONFIG_KEYS } from '../config/storage';

jest.mock('../config/storage', () => ({
  AppConfigStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
  },
  CONFIG_KEYS: {
    STRICT_PRIVACY_MODE: 'pa_config_strict_privacy_mode',
  },
}));

describe('PrivacyPolicyService (Strict Privacy Mode Enforcement)', () => {
  const mockedConfigStore = jest.mocked(AppConfigStore);
  let privacyService: PrivacyPolicyService;

  beforeEach(() => {
    jest.clearAllMocks();
    privacyService = new PrivacyPolicyService();
  });

  describe('Default Value and Persistence', () => {
    it('defaults to TRUE (Strict Privacy Mode ON) on fresh installation when storage is empty', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce(null);

      const isStrict = await privacyService.isStrictPrivacyModeEnabled();

      expect(isStrict).toBe(true);
      expect(mockedConfigStore.getItem).toHaveBeenCalledWith(CONFIG_KEYS.STRICT_PRIVACY_MODE);
    });

    it('persists enabled preference to storage', async () => {
      mockedConfigStore.setItem.mockResolvedValueOnce(true);

      const saved = await privacyService.setStrictPrivacyMode(true);

      expect(saved).toBe(true);
      expect(mockedConfigStore.setItem).toHaveBeenCalledWith(
        CONFIG_KEYS.STRICT_PRIVACY_MODE,
        'true'
      );
    });

    it('persists disabled preference to storage', async () => {
      mockedConfigStore.setItem.mockResolvedValueOnce(true);

      const saved = await privacyService.setStrictPrivacyMode(false);

      expect(saved).toBe(true);
      expect(mockedConfigStore.setItem).toHaveBeenCalledWith(
        CONFIG_KEYS.STRICT_PRIVACY_MODE,
        'false'
      );
    });

    it('correctly reads disabled setting when stored as false', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce('false');

      const isStrict = await privacyService.isStrictPrivacyModeEnabled();

      expect(isStrict).toBe(false);
    });
  });

  describe('Fail-Closed Safety on Storage Errors', () => {
    it('fails closed (defaults to TRUE / DENY) if storage read throws an error', async () => {
      mockedConfigStore.getItem.mockRejectedValueOnce(new Error('Storage I/O failure'));

      const isStrict = await privacyService.isStrictPrivacyModeEnabled();

      expect(isStrict).toBe(true);
    });
  });

  describe('Centralized Policy Gatekeeping (enforcePrivacyPolicy)', () => {
    it('always permits local targets regardless of strict mode setting', async () => {
      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'local',
        isRouterEscalated: false,
      });

      expect(decision.allowed).toBe(true);
      expect(decision.reason).toContain('Local');
    });

    it('strictly denies Gemini when Strict Privacy Mode is active', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce('true');

      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'gemini',
        isRouterEscalated: true,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.strictModeActive).toBe(true);
      expect(decision.reason).toContain('Strict Privacy Mode is active');
    });

    it('denies Gemini on fresh install (default-on)', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce(null);

      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'gemini',
        isRouterEscalated: true,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.strictModeActive).toBe(true);
    });

    it('denies Gemini if storage errors out (fail-closed)', async () => {
      mockedConfigStore.getItem.mockRejectedValueOnce(new Error('Disk read fault'));

      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'gemini',
        isRouterEscalated: true,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.strictModeActive).toBe(true);
    });

    it('denies Gemini even if strict mode is OFF if the request was NOT escalated by the router', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce('false');

      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'gemini',
        isRouterEscalated: false, // Not escalated by deterministic router
      });

      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain('deterministic engine without external escalation');
    });

    it('permits Gemini ONLY when strict mode is OFF AND request was explicitly escalated by router', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce('false');

      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'gemini',
        isRouterEscalated: true,
      });

      expect(decision.allowed).toBe(true);
      expect(decision.strictModeActive).toBe(false);
    });

    it('strictly denies target cloud when Strict Privacy Mode is active', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce('true');

      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'cloud',
        isRouterEscalated: false,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.strictModeActive).toBe(true);
      expect(decision.reason).toContain('Strict Privacy Mode is active');
    });

    it('permits target cloud when Strict Privacy Mode is disabled', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce('false');

      const decision = await privacyService.enforcePrivacyPolicy({
        target: 'cloud',
        isRouterEscalated: false,
      });

      expect(decision.allowed).toBe(true);
      expect(decision.strictModeActive).toBe(false);
      expect(decision.reason).toContain('Approved cloud communication is permitted');
    });
  });
});

