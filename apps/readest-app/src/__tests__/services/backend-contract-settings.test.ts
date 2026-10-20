import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getStorageType } from '@/utils/storage';
import { getStoragePlanData } from '@/utils/access';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

beforeEach(() => {
  localStorage.clear();
  delete window.__READEST_RUNTIME_CONFIG;
});
afterEach(() => vi.unstubAllGlobals());

it('uses the selected server storage strategy ahead of the page configuration', () => {
  window.__READEST_RUNTIME_CONFIG = { objectStorageType: 's3' };
  localStorage.setItem(
    'readest:backend-connection',
    JSON.stringify({
      endpoint: 'https://tiny.example.com',
      supabaseUrl: 'https://tiny.example.com',
      supabaseAnonKey: 'anon',
      apiBaseUrl: 'https://tiny.example.com',
      objectStorageType: 'r2',
    }),
  );
  expect(getStorageType()).toBe('r2');
});

it('keeps legacy local runtime configuration on a supported file naming strategy', () => {
  window.__READEST_RUNTIME_CONFIG = { objectStorageType: 'local' };
  expect(getStorageType()).toBe('r2');
});

it('calculates a per-account quota using the selected server base, including a smaller quota', () => {
  localStorage.setItem(
    'readest:backend-connection',
    JSON.stringify({
      endpoint: 'https://tiny.example.com',
      supabaseUrl: 'https://tiny.example.com',
      supabaseAnonKey: 'anon',
      apiBaseUrl: 'https://tiny.example.com',
      storageFixedQuota: 1024 ** 3,
    }),
  );
  const claims = {
    plan: 'free',
    storage_usage_bytes: 123,
    storage_purchased_bytes: -512 * 1024 ** 2,
  };
  const token = `${btoa('{}')}.${btoa(JSON.stringify(claims))}.signature`;
  expect(getStoragePlanData(token)).toEqual({ plan: 'free', usage: 123, quota: 512 * 1024 ** 2 });
});
