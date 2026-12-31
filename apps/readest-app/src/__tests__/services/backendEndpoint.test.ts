import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BACKEND_CONNECTION_STORAGE_KEY,
  BackendEndpointError,
  connectBackendEndpoint,
  getAdminConsoleUrl,
  getConfiguredBackendEndpoint,
  getStoredBackendConnection,
  isAdminUser,
  normalizeBackendEndpoint,
} from '@/services/backendEndpoint';

describe('backend endpoint configuration', () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.__READEST_RUNTIME_CONFIG;
  });

  it('returns an empty configured endpoint when no self-hosted backend is configured', () => {
    expect(getConfiguredBackendEndpoint()).toBe('');

    window.__READEST_RUNTIME_CONFIG = {
      supabaseUrl: 'https://auth.example.com',
      supabaseAnonKey: 'anon-key',
      apiBaseUrl: 'https://api.example.com',
    };
    expect(getConfiguredBackendEndpoint()).toBe('https://api.example.com');

    localStorage.setItem(
      BACKEND_CONNECTION_STORAGE_KEY,
      JSON.stringify({
        endpoint: 'https://tiny.example.com',
        supabaseUrl: 'https://tiny.example.com',
        supabaseAnonKey: 'tiny-anon',
        apiBaseUrl: 'https://tiny.example.com',
      }),
    );
    expect(getConfiguredBackendEndpoint()).toBe('https://tiny.example.com');
  });

  it('normalizes a server root and removes paths, query strings, and trailing slashes', () => {
    expect(normalizeBackendEndpoint(' https://reader.example.com/base/?mode=test#login ')).toBe(
      'https://reader.example.com',
    );
  });

  it('loads runtime configuration from the selected endpoint and persists it', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          supabaseUrl: 'https://auth.example.com',
          supabaseAnonKey: 'public-anon-key',
          apiBaseUrl: 'https://api.example.com/',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const connection = await connectBackendEndpoint('https://reader.example.com/', fetcher);

    expect(fetcher).toHaveBeenCalledWith(
      'https://reader.example.com/runtime-config.js?format=json',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(connection).toEqual({
      endpoint: 'https://reader.example.com',
      supabaseUrl: 'https://auth.example.com',
      supabaseAnonKey: 'public-anon-key',
      apiBaseUrl: 'https://api.example.com',
    });
    expect(getStoredBackendConnection()).toEqual(connection);
    expect(JSON.parse(localStorage.getItem(BACKEND_CONNECTION_STORAGE_KEY)!)).toEqual(connection);
  });

  it('rejects endpoints that do not expose authentication configuration', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ apiBaseUrl: 'https://api.example.com' }), { status: 200 }),
      );

    await expect(connectBackendEndpoint('https://reader.example.com', fetcher)).rejects.toThrow(
      'invalid runtime configuration',
    );
    expect(getStoredBackendConnection()).toBeNull();
  });

  it('persists storage, sync limits and account capabilities from the selected server', async () => {
    const extra = {
      objectStorageType: 'r2',
      storageFixedQuota: 1024 ** 3,
      signupEnabled: false,
      emailChangeRequiresConfirmation: false,
      syncMaxRecords: 1000,
      syncMaxBodyBytes: 2 * 1024 ** 2,
    };
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          supabaseUrl: 'https://reader.example.com',
          supabaseAnonKey: 'anon',
          ...extra,
        }),
      ),
    );
    await connectBackendEndpoint('https://reader.example.com', fetcher);
    expect(getStoredBackendConnection()).toMatchObject(extra);
  });

  it('provides error codes and status for localized UI messages', async () => {
    expect(() => normalizeBackendEndpoint('ftp://reader.example.com')).toThrowError(
      expect.objectContaining({ code: 'invalidProtocol' }),
    );
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    await expect(
      connectBackendEndpoint('https://reader.example.com', fetcher),
    ).rejects.toMatchObject({
      code: 'connectionFailed',
      status: 503,
    } satisfies Partial<BackendEndpointError>);
  });

  it('resolves admin role and admin console URL from configured endpoint', () => {
    expect(isAdminUser(null)).toBe(false);
    expect(isAdminUser({ app_metadata: { is_admin: false } })).toBe(false);
    expect(isAdminUser({ app_metadata: { is_admin: true } })).toBe(true);

    expect(getAdminConsoleUrl('')).toBeNull();
    expect(getAdminConsoleUrl('not-a-url')).toBeNull();
    expect(getAdminConsoleUrl('https://reader.example.com/some/path')).toBe(
      'https://reader.example.com/admin/',
    );
  });
});
