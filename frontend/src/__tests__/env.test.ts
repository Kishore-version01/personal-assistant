import { validateAndNormalizeUrl, getEnvConfig } from '../config/env';

// Mock expo-constants to avoid importing native ESM in node test runner
jest.mock('expo-constants', () => ({
  expoConfig: {
    extra: {},
  },
}));

describe('Environment Configuration (env.ts)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('validateAndNormalizeUrl', () => {
    it('accepts and normalizes valid http/https URLs by trimming trailing slashes', () => {
      expect(validateAndNormalizeUrl('http://localhost:8000/')).toBe('http://localhost:8000');
      expect(validateAndNormalizeUrl('https://api.myassistant.app///')).toBe(
        'https://api.myassistant.app'
      );
      expect(validateAndNormalizeUrl('http://10.0.2.2:8000')).toBe('http://10.0.2.2:8000');
    });

    it('rejects invalid, non-http, or empty strings', () => {
      expect(validateAndNormalizeUrl('')).toBeNull();
      expect(validateAndNormalizeUrl('   ')).toBeNull();
      expect(validateAndNormalizeUrl('not-a-url')).toBeNull();
      expect(validateAndNormalizeUrl('ftp://ftp.example.com')).toBeNull();
      expect(validateAndNormalizeUrl(null)).toBeNull();
      expect(validateAndNormalizeUrl(12345)).toBeNull();
    });
  });

  describe('getEnvConfig', () => {
    it('reads cloud API url and EAS project ID from EXPO_PUBLIC_* variables when present', () => {
      process.env.EXPO_PUBLIC_CLOUD_API_URL = 'https://cloud-api.production.internal/';
      process.env.EXPO_PUBLIC_EAS_PROJECT_ID = 'eas-project-uuid-999';
      process.env.NODE_ENV = 'production';

      const config = getEnvConfig();

      expect(config.cloudApiBaseUrl).toBe('https://cloud-api.production.internal');
      expect(config.easProjectId).toBe('eas-project-uuid-999');
      expect(config.environment).toBe('production');
    });

    it('returns nulls when cloud API url and EAS project ID are not provided', () => {
      delete process.env.EXPO_PUBLIC_CLOUD_API_URL;
      delete process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
      process.env.NODE_ENV = 'development';

      const config = getEnvConfig();

      expect(config.cloudApiBaseUrl).toBeNull();
      expect(config.easProjectId).toBeNull();
      expect(config.environment).toBe('development');
    });
  });
});
