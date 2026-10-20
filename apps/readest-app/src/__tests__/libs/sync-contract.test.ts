import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncClient } from '@/libs/sync';

vi.mock('@/services/environment', () => ({
  getAPIBaseUrl: () => 'https://reader.example.com/api',
}));
vi.mock('@/utils/access', () => ({ getAccessToken: async () => 'access-token' }));

const fetcher = vi.fn();

beforeEach(() => {
  localStorage.clear();
  delete window.__READEST_RUNTIME_CONFIG;
  vi.stubGlobal('fetch', fetcher);
  fetcher.mockReset();
  fetcher.mockImplementation(async (_url, init) => {
    const payload = JSON.parse(init.body);
    return new Response(JSON.stringify({ books: [], configs: [], notes: [], ...payload }));
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('sync request contract', () => {
  it('splits large book and bookmark pushes and returns all acknowledged records', async () => {
    const books = Array.from({ length: 1001 }, (_, i) => ({ hash: String(i) }));
    const notes = Array.from({ length: 1001 }, (_, i) => ({ id: String(i), deletedAt: i }));
    const result = await new SyncClient().pushChanges({ books, notes });
    expect(result.books).toEqual(books);
    expect(result.notes).toEqual(notes);
    expect(fetcher).toHaveBeenCalledTimes(4);
    for (const [, init] of fetcher.mock.calls) {
      for (const records of Object.values(JSON.parse(init.body))) {
        expect((records as unknown[]).length).toBeLessThanOrEqual(1000);
      }
    }
  });

  it('uses the selected server limits and counts UTF-8 bytes, including the JSON wrapper', async () => {
    localStorage.setItem(
      'readest:backend-connection',
      JSON.stringify({
        endpoint: 'https://reader.example.com',
        supabaseUrl: 'https://reader.example.com',
        supabaseAnonKey: 'anon',
        apiBaseUrl: 'https://reader.example.com',
        syncMaxRecords: 3,
        syncMaxBodyBytes: 256,
      }),
    );
    const notes = Array.from({ length: 8 }, (_, i) => ({ id: String(i), text: '书'.repeat(30) }));
    const result = await new SyncClient().pushChanges({ notes });
    expect(result.notes).toEqual(notes);
    expect(fetcher.mock.calls.length).toBeGreaterThan(1);
    for (const [, init] of fetcher.mock.calls) {
      expect(new TextEncoder().encode(init.body).length).toBeLessThanOrEqual(256);
      expect(JSON.parse(init.body).notes.length).toBeLessThanOrEqual(3);
    }
  });

  it('rejects an oversized single record instead of sending an invalid request', async () => {
    window.__READEST_RUNTIME_CONFIG = { syncMaxBodyBytes: 100 };
    await expect(
      new SyncClient().pushChanges({ notes: [{ id: 'large', text: '书'.repeat(100) }] }),
    ).rejects.toThrow('size limit');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps a revoked session recognizable as an authentication failure', async () => {
    fetcher.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error_code: 'session_not_found',
          message: 'Session is no longer valid',
        }),
        { status: 401 },
      ),
    );
    await expect(new SyncClient().pullChanges(0, 'books')).rejects.toMatchObject({
      status: 401,
      code: 'session_not_found',
      message: expect.stringContaining('Not authenticated'),
    });
  });

  it('does not label a storage permission error as an expired session', async () => {
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Access denied' }), { status: 403 }),
    );
    await expect(new SyncClient().pullChanges(0, 'books')).rejects.toMatchObject({
      status: 403,
      message: 'Access denied',
    });
  });
});
