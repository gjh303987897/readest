import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cloudRecords: new Map<
    string,
    {
      id: string;
      encryptedPayload: string;
      payloadBytes: number;
      createdAt: string;
      updatedAt: string;
      deletedAt: string | null;
      syncedAt: string;
    }
  >(),
  pushRouter: vi.fn(),
  user: { id: 'u-stats', email: 'stats@example.com' } as { id: string; email: string } | null,
  appService: null as {
    hasWindowBar?: boolean;
    hasTrafficLight?: boolean;
    isMacOSApp?: boolean;
  } | null,
}));

vi.mock('@/libs/readingStatsSync', () => ({
  pushReadingStats: vi.fn(
    async (
      records: Array<{
        id: string;
        encryptedPayload: string;
        createdAt: number | string;
        updatedAt: number | string;
        deletedAt?: number | string | null;
      }>,
    ) => {
      const nowIso = new Date().toISOString();
      for (const rec of records) {
        const existing = mocks.cloudRecords.get(rec.id);
        const nextUpdatedMs = new Date(rec.updatedAt).getTime();
        const existingUpdatedMs = existing ? new Date(existing.updatedAt).getTime() : -1;
        if (existing && nextUpdatedMs < existingUpdatedMs) continue;
        mocks.cloudRecords.set(rec.id, {
          id: rec.id,
          encryptedPayload: rec.encryptedPayload,
          payloadBytes: rec.encryptedPayload.length,
          createdAt: new Date(rec.createdAt).toISOString(),
          updatedAt: new Date(rec.updatedAt).toISOString(),
          deletedAt: rec.deletedAt ? new Date(rec.deletedAt).toISOString() : null,
          syncedAt: nowIso,
        });
      }
      const all = [...mocks.cloudRecords.values()];
      const active = all.filter((item) => !item.deletedAt);
      return {
        records: all,
        usage: {
          recordCount: active.length,
          storageBytes: active.reduce((sum, item) => sum + item.payloadBytes, 0),
        },
      };
    },
  ),
  pullReadingStats: vi.fn(async () => {
    const all = [...mocks.cloudRecords.values()];
    const active = all.filter((item) => !item.deletedAt);
    return {
      records: all,
      usage: {
        recordCount: active.length,
        storageBytes: active.reduce((sum, item) => sum + item.payloadBytes, 0),
      },
    };
  }),
  fetchReadingStatsUsage: vi.fn(async () => {
    const active = [...mocks.cloudRecords.values()].filter((item) => !item.deletedAt);
    return {
      recordCount: active.length,
      storageBytes: active.reduce((sum, item) => sum + item.payloadBytes, 0),
    };
  }),
  purgeCloudReadingStats: vi.fn(async () => {
    mocks.cloudRecords.clear();
    return { recordCount: 0, storageBytes: 0 };
  }),
}));

vi.mock('@/libs/syncKeySync', () => ({
  pullSyncKey: vi.fn(async () => null),
  pushSyncKey: vi.fn(async (r: unknown) => r),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    user: mocks.user,
    token: mocks.user ? 'mock-token' : null,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: mocks.appService, envConfig: {} }),
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: mocks.pushRouter, back: vi.fn() }),
}));

vi.mock('@/hooks/useLibrary', () => ({
  useLibrary: () => ({ libraryLoaded: true }),
}));

vi.mock('@/hooks/useTheme', () => ({
  useTheme: () => {},
}));

vi.mock('@/hooks/useTrafficLight', () => ({
  useTrafficLight: () => ({ isTrafficLightVisible: false }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, params?: Record<string, string>) =>
    params ? key.replace(/\{\{(\w+)\}\}/g, (_, k) => params[k] ?? '') : key,
}));

import ReadingStatsPage, { formatReadingDuration } from '@/app/stats/page';
import {
  computeDailyGoalProgress,
  computeReadingStatsSummary,
  encryptReadingStatBucket,
  exportReadingStatsAsCsv,
  exportReadingStatsAsJson,
  formatLocalDateKey,
  releaseReadingTimerLease,
  shiftLocalDateKey,
  tryAcquireReadingTimerLease,
  tryDecryptReadingStatRecord,
} from '@/services/readingStatsService';
import { deriveReadingStatCloudId } from '@/services/vaultCrypto';
import { migrateBookFromVault, migrateBookToVault } from '@/services/vaultMigration';
import { useLibraryStore } from '@/store/libraryStore';
import { usePrivacyStore } from '@/store/privacyStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import type { Book } from '@/types/book';
import type { ReadingStatBucket } from '@/types/readingStats';

beforeEach(() => {
  localStorage.clear();
  mocks.cloudRecords.clear();
  mocks.pushRouter.mockClear();
  mocks.user = { id: 'u-stats', email: 'stats@example.com' };
  useSyncKeyStore.setState(useSyncKeyStore.getInitialState());
  usePrivacyStore.setState(usePrivacyStore.getInitialState());
  useReadingStatsStore.setState(useReadingStatsStore.getInitialState());
  useLibraryStore.setState({ library: [] });
});

afterEach(() => {
  cleanup();
});

describe('readingStatsService E2EE and aggregation', () => {
  it('encrypts public and hidden reading buckets under separate keys with zero plaintext on wire', async () => {
    await useSyncKeyStore.getState().initForUser('u-stats');
    await useSyncKeyStore.getState().setupPassphrase('StatsPin@2027');
    await usePrivacyStore.getState().setPin('StatsPin@2027');

    const publicHash = '11111111111111111111111111111111';
    const hiddenHash = '22222222222222222222222222222222';
    await usePrivacyStore.getState().hideBook(hiddenHash);

    const publicBucket: ReadingStatBucket = {
      id: `dev1:${publicHash}:2027-01-01`,
      deviceId: 'dev1',
      bookHash: publicHash,
      date: '2027-01-01',
      durationSeconds: 1800,
      sessionsCount: 2,
      pageTurns: 25,
      progressStart: 0.1,
      progressEnd: 0.35,
      hourlySeconds: { '21': 1800 },
      bookTitle: 'Public Sci-Fi Novel',
      bookAuthor: 'Author A',
      createdAt: 1000,
      updatedAt: 2000,
    };
    const hiddenBucket: ReadingStatBucket = {
      id: `dev1:${hiddenHash}:2027-01-01`,
      deviceId: 'dev1',
      bookHash: hiddenHash,
      date: '2027-01-01',
      durationSeconds: 900,
      sessionsCount: 1,
      pageTurns: 12,
      progressStart: 0.2,
      progressEnd: 0.4,
      hourlySeconds: { '22': 900 },
      bookTitle: 'Private Vault Diary',
      bookAuthor: 'Secret Author',
      createdAt: 1000,
      updatedAt: 2000,
    };

    const pubWire = (await encryptReadingStatBucket(publicBucket))!;
    const hidWire = (await encryptReadingStatBucket(hiddenBucket))!;
    expect(pubWire.id).toMatch(/^[0-9a-f]{32}$/);
    expect(hidWire.id).toMatch(/^[0-9a-f]{32}$/);
    expect(pubWire.id).not.toBe(hidWire.id);
    expect(JSON.stringify(pubWire)).not.toContain('Public Sci-Fi Novel');
    expect(JSON.stringify(pubWire)).not.toContain(publicHash);
    expect(JSON.stringify(pubWire)).not.toContain('2027-01-01');
    expect(JSON.stringify(hidWire)).not.toContain('Private Vault Diary');
    expect(JSON.stringify(hidWire)).not.toContain(hiddenHash);

    const decPub = await tryDecryptReadingStatRecord(pubWire);
    expect(decPub?.scope).toBe('sync');
    expect(decPub?.bucket.durationSeconds).toBe(1800);

    const decHid = await tryDecryptReadingStatRecord(hidWire);
    expect(decHid?.scope).toBe('vault');
    expect(decHid?.bucket.bookTitle).toBe('Private Vault Diary');

    // Swapping IDs fails AAD authentication.
    await expect(tryDecryptReadingStatRecord({ ...pubWire, id: hidWire.id })).resolves.toBeNull();
  });

  it('computes streaks, daily series, hourly distribution, and ranked books', () => {
    const today = new Date(2027, 0, 10, 15, 0, 0);
    const todayKey = formatLocalDateKey(today);
    const yesterdayKey = shiftLocalDateKey(todayKey, -1);
    const twoDaysAgoKey = shiftLocalDateKey(todayKey, -2);
    const oldStreakA = shiftLocalDateKey(todayKey, -10);
    const oldStreakB = shiftLocalDateKey(todayKey, -9);

    const bookA: Book = {
      hash: 'aaaa',
      format: 'EPUB',
      title: 'Deep Work',
      author: 'Cal Newport',
      progress: [50, 100],
      createdAt: 1,
      updatedAt: 1,
    };
    const booksByHash = new Map<string, Book>([['aaaa', bookA]]);

    const buckets: ReadingStatBucket[] = [
      {
        id: `d1:aaaa:${todayKey}`,
        deviceId: 'd1',
        bookHash: 'aaaa',
        date: todayKey,
        durationSeconds: 2400,
        sessionsCount: 2,
        pageTurns: 30,
        progressStart: 0.2,
        progressEnd: 0.5,
        hourlySeconds: { '20': 1800, '21': 600 },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: `d2:aaaa:${yesterdayKey}`,
        deviceId: 'd2',
        bookHash: 'aaaa',
        date: yesterdayKey,
        durationSeconds: 1200,
        sessionsCount: 1,
        pageTurns: 15,
        progressStart: 0.1,
        progressEnd: 0.2,
        hourlySeconds: { '20': 1200 },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: `d1:bbbb:${twoDaysAgoKey}`,
        deviceId: 'd1',
        bookHash: 'bbbb',
        date: twoDaysAgoKey,
        durationSeconds: 600,
        sessionsCount: 1,
        pageTurns: 8,
        progressStart: 0,
        progressEnd: 0.1,
        hourlySeconds: { '9': 600 },
        bookTitle: 'Snapshot Book',
        bookAuthor: 'Author B',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: `d1:aaaa:${oldStreakA}`,
        deviceId: 'd1',
        bookHash: 'aaaa',
        date: oldStreakA,
        durationSeconds: 300,
        sessionsCount: 1,
        pageTurns: 4,
        progressStart: 0,
        progressEnd: 0.05,
        hourlySeconds: { '8': 300 },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: `d1:aaaa:${oldStreakB}`,
        deviceId: 'd1',
        bookHash: 'aaaa',
        date: oldStreakB,
        durationSeconds: 300,
        sessionsCount: 1,
        pageTurns: 4,
        progressStart: 0.05,
        progressEnd: 0.1,
        hourlySeconds: { '8': 300 },
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const summary = computeReadingStatsSummary(buckets, '7d', booksByHash, today);
    expect(summary.totalSeconds).toBe(4200);
    expect(summary.todaySeconds).toBe(2400);
    expect(summary.currentStreak).toBe(3);
    expect(summary.longestStreak).toBe(3);
    expect(summary.peakHour).toBe(20);
    expect(summary.booksReadCount).toBe(2);
    expect(summary.bookRankings[0]?.title).toBe('Deep Work');
    expect(summary.bookRankings[0]?.totalSeconds).toBe(3600);
    expect(summary.bookRankings[1]?.title).toBe('Snapshot Book');
    expect(summary.heatmapDays).toHaveLength(112);
    expect(summary.dailySeries).toHaveLength(7);
  });

  it('enforces cross-tab timer lease mutual exclusion and exports JSON/CSV cleanly', () => {
    const hash = 'abc123def456';
    expect(tryAcquireReadingTimerLease(hash, 'tab-a', 1000, 15_000)).toBe(true);
    expect(tryAcquireReadingTimerLease(hash, 'tab-b', 5000, 15_000)).toBe(false);
    // Lease owner can renew, and another tab can acquire after expiry or explicit release.
    expect(tryAcquireReadingTimerLease(hash, 'tab-a', 6000, 15_000)).toBe(true);
    releaseReadingTimerLease(hash, 'tab-a');
    expect(tryAcquireReadingTimerLease(hash, 'tab-b', 7000, 15_000)).toBe(true);
    expect(tryAcquireReadingTimerLease(hash, 'tab-a', 25_000, 15_000)).toBe(true);

    const book: Book = {
      hash,
      format: 'EPUB',
      title: 'Comma, "Quoted" Book',
      author: 'Author, One',
      progress: [25, 100],
      createdAt: 1,
      updatedAt: 1,
    };
    const buckets: ReadingStatBucket[] = [
      {
        id: `d1:${hash}:2027-01-01`,
        deviceId: 'd1',
        bookHash: hash,
        date: '2027-01-01',
        durationSeconds: 900,
        sessionsCount: 2,
        pageTurns: 18,
        progressStart: 0.1,
        progressEnd: 0.25,
        hourlySeconds: { '20': 900 },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const booksMap = new Map([[hash, book]]);
    const json = JSON.parse(exportReadingStatsAsJson(buckets, booksMap));
    expect(json.summary.totalSeconds).toBe(900);
    expect(json.records[0].title).toBe('Comma, "Quoted" Book');

    const csv = exportReadingStatsAsCsv(buckets, booksMap);
    expect(csv.startsWith('\uFEFFDate,Book Title,Author')).toBe(true);
    expect(csv).toContain('"Comma, ""Quoted"" Book"');
    expect(csv).toContain(',15.0,900,2,18,25');
  });
});

describe('useReadingStatsStore encrypted persistence and sync', () => {
  it('isolates hidden book stats from plaintext localStorage, syncs encrypted cloud records, and reports usage', async () => {
    await useSyncKeyStore.getState().initForUser('u-stats');
    await useSyncKeyStore.getState().setupPassphrase('StatsPin@2027');
    await usePrivacyStore.getState().setPin('StatsPin@2027');

    const publicHash = '33333333333333333333333333333333';
    const hiddenHash = '44444444444444444444444444444444';
    await usePrivacyStore.getState().hideBook(hiddenHash);

    await useReadingStatsStore.getState().recordReadingDelta({
      bookHash: publicHash,
      deltaSeconds: 1500,
      pageTurns: 14,
      progress: 0.4,
      bookTitle: 'Public Book',
      bookAuthor: 'Public Author',
      isNewSession: true,
    });
    await useReadingStatsStore.getState().recordReadingDelta({
      bookHash: hiddenHash,
      deltaSeconds: 600,
      pageTurns: 5,
      progress: 0.25,
      bookTitle: 'Hidden Secret Book',
      bookAuthor: 'Hidden Author',
      isNewSession: true,
    });

    // Hidden book stats must NEVER leak into plaintext public localStorage.
    const publicRaw = localStorage.getItem('readest-reading-stats-v1') ?? '';
    const vaultRaw = localStorage.getItem('readest-vault-reading-stats-v1') ?? '';
    expect(publicRaw).toContain('Public Book');
    expect(publicRaw).not.toContain('Hidden Secret Book');
    expect(publicRaw).not.toContain(hiddenHash);
    expect(vaultRaw).toBeTruthy();
    expect(vaultRaw).not.toContain('Hidden Secret Book');

    // Sync pushes encrypted buckets to backend and reports non-zero cloud storage usage.
    await useReadingStatsStore.getState().syncWithCloud();
    expect(mocks.cloudRecords.size).toBe(2);
    for (const wire of mocks.cloudRecords.values()) {
      expect(wire.encryptedPayload).not.toContain('Public Book');
      expect(wire.encryptedPayload).not.toContain('Hidden Secret Book');
    }
    const usage = useReadingStatsStore.getState().cloudUsage;
    expect(usage?.recordCount).toBe(2);
    expect((usage?.storageBytes ?? 0) > 0).toBe(true);

    // Locking Privacy Mode purges hidden book stats from memory immediately.
    useReadingStatsStore.getState().purgeHiddenFromMemory();
    const hashesAfterLock = Object.values(useReadingStatsStore.getState().buckets).map(
      (b) => b.bookHash,
    );
    expect(hashesAfterLock).toEqual([publicHash]);

    // Unlocking restores hidden stats cleanly from encrypted local vault.
    await useReadingStatsStore.getState().hydrateOnKeyUnlock();
    const hashesAfterUnlock = Object.values(useReadingStatsStore.getState().buckets)
      .map((b) => b.bookHash)
      .sort();
    expect(hashesAfterUnlock).toEqual([publicHash, hiddenHash]);
  });

  it('migrates pre-hide reading stats from syncKey to vaultKey and scrubs plaintext/cloud copies so locked rankings never leak', async () => {
    await useSyncKeyStore.getState().initForUser('u-stats');
    await useSyncKeyStore.getState().setupPassphrase('MigratePin@2027');
    await usePrivacyStore.getState().setPin('MigratePin@2027');
    const syncKey = useSyncKeyStore.getState().syncKey!;
    const vaultKey = usePrivacyStore.getState().vaultKey!;
    expect(syncKey).not.toBe(vaultKey);

    // Mixed-case book hash to also verify case-insensitive privacy matching.
    const mixedBookHash = 'AbCdEf0123456789AbCdEf0123456789';
    const lowerBookHash = mixedBookHash.toLowerCase();
    const book = {
      hash: mixedBookHash,
      format: 'EPUB' as const,
      title: 'Secret After Reading',
      author: 'Confidential Author',
      createdAt: 100,
      updatedAt: 100,
    };

    // 1. Read the book while it is still PUBLIC and sync to cloud (encrypted under syncKey).
    await useReadingStatsStore.getState().recordReadingDelta({
      bookHash: mixedBookHash,
      deltaSeconds: 1800,
      pageTurns: 25,
      progress: 0.5,
      bookTitle: book.title,
      bookAuthor: book.author,
      isNewSession: true,
    });
    await useReadingStatsStore.getState().syncWithCloud();

    const [bucketId] = Object.keys(useReadingStatsStore.getState().buckets);
    expect(bucketId).toBeTruthy();
    const syncCloudId = await deriveReadingStatCloudId(syncKey, bucketId!);
    const vaultCloudId = await deriveReadingStatCloudId(vaultKey, bucketId!);
    expect(mocks.cloudRecords.has(syncCloudId)).toBe(true);
    expect(mocks.cloudRecords.get(syncCloudId)?.deletedAt).toBeNull();
    expect(localStorage.getItem('readest-reading-stats-v1')).toContain('Secret After Reading');

    // 2. Hide the book via migrateBookToVault: stats must move from public/syncKey to vaultKey.
    const hiddenOk = await migrateBookToVault(book, { isLoggedIn: true });
    expect(hiddenOk).toBe(true);

    // Plaintext localStorage must be scrubbed immediately; encrypted vault storage must hold it.
    const publicAfterHide = localStorage.getItem('readest-reading-stats-v1') ?? '';
    expect(publicAfterHide).not.toContain(lowerBookHash);
    expect(publicAfterHide).not.toContain('Secret After Reading');
    const vaultAfterHide = localStorage.getItem('readest-vault-reading-stats-v1') ?? '';
    expect(vaultAfterHide.length).toBeGreaterThan(20);
    expect(vaultAfterHide).not.toContain('Secret After Reading');

    // Cloud syncKey record must be tombstoned and scrubbed; vaultKey record must be active.
    const syncCloudRow = mocks.cloudRecords.get(syncCloudId);
    const vaultCloudRow = mocks.cloudRecords.get(vaultCloudId);
    expect(syncCloudRow?.deletedAt).toBeTruthy();
    expect(vaultCloudRow?.deletedAt).toBeNull();
    expect(useReadingStatsStore.getState().cloudUsage?.recordCount).toBe(1);

    // 3. Lock Privacy Mode (keeping syncKey unlocked, simulating locked desktop session / reload).
    usePrivacyStore.getState().lock();
    useReadingStatsStore.getState().purgeHiddenFromMemory();
    useReadingStatsStore.setState({ initialized: false, buckets: {}, vaultBucketIds: [] });
    await useReadingStatsStore.getState().hydrate();
    await useReadingStatsStore.getState().syncWithCloud(true);

    // Decrypting the tombstoned syncKey record must NOT resurrect any hidden stats.
    const lockedBuckets = Object.values(useReadingStatsStore.getState().buckets);
    expect(lockedBuckets).toHaveLength(0);
    const lockedSummary = computeReadingStatsSummary(lockedBuckets, 'all', new Map());
    expect(lockedSummary.bookRankings).toHaveLength(0);
    expect(lockedSummary.totalSeconds).toBe(0);
    expect(computeDailyGoalProgress(lockedBuckets, 30, []).todaySeconds).toBe(0);
    expect(exportReadingStatsAsJson(lockedBuckets, new Map())).not.toContain('Secret After Reading');
    expect(exportReadingStatsAsCsv(lockedBuckets, new Map())).not.toContain('Secret After Reading');

    // Even if a stale hidden bucket is passed directly while locked, hard filter excludes it.
    const staleBucket = {
      id: bucketId!,
      deviceId: 'dev1',
      bookHash: lowerBookHash,
      date: formatLocalDateKey(new Date()),
      durationSeconds: 999,
      sessionsCount: 1,
      pageTurns: 10,
      progressStart: 0,
      progressEnd: 0.5,
      hourlySeconds: { '10': 999 },
      bookTitle: 'Secret After Reading',
      bookAuthor: 'Confidential Author',
      createdAt: 100,
      updatedAt: 200,
      deletedAt: null,
    };
    expect(computeReadingStatsSummary([staleBucket], 'all', new Map()).bookRankings).toHaveLength(0);
    expect(exportReadingStatsAsCsv([staleBucket], new Map())).not.toContain('Secret After Reading');

    // 4. Unlock Privacy Mode -> full migrated stats are cleanly restored from vaultKey.
    await usePrivacyStore.getState().unlock('MigratePin@2027');
    await useReadingStatsStore.getState().hydrateOnKeyUnlock();
    const unlockedSummary = computeReadingStatsSummary(
      Object.values(useReadingStatsStore.getState().buckets),
      'all',
      new Map(),
    );
    expect(unlockedSummary.bookRankings).toHaveLength(1);
    expect(unlockedSummary.bookRankings[0]?.title).toBe('Secret After Reading');
    expect(unlockedSummary.bookRankings[0]?.totalSeconds).toBe(1800);
    expect(unlockedSummary.bookRankings[0]?.isHidden).toBe(true);

    // 5. Unhide the book via migrateBookFromVault -> moves back to public/syncKey cleanly.
    const unhiddenOk = await migrateBookFromVault(book, { isLoggedIn: true });
    expect(unhiddenOk).toBe(true);
    expect(localStorage.getItem('readest-reading-stats-v1')).toContain('Secret After Reading');
    expect(localStorage.getItem('readest-vault-reading-stats-v1')).toBeNull();
    expect(mocks.cloudRecords.get(vaultCloudId)?.deletedAt).toBeTruthy();
    expect(mocks.cloudRecords.get(syncCloudId)?.deletedAt).toBeNull();

    // Locking Privacy Mode now still keeps the unhidden book visible in rankings.
    usePrivacyStore.getState().lock();
    useReadingStatsStore.getState().purgeHiddenFromMemory();
    const publicRestoredSummary = computeReadingStatsSummary(
      Object.values(useReadingStatsStore.getState().buckets),
      'all',
      new Map(),
    );
    expect(publicRestoredSummary.bookRankings).toHaveLength(1);
    expect(publicRestoredSummary.bookRankings[0]?.isHidden).toBe(false);
    expect(publicRestoredSummary.bookRankings[0]?.totalSeconds).toBe(1800);
  });

  it('evicts vault-loaded buckets on purgeHiddenFromMemory even if hiddenBookHashes is empty', () => {
    const today = formatLocalDateKey(new Date());
    useReadingStatsStore.setState({
      buckets: {
        'dev:pub:1': {
          id: 'dev:pub:1',
          deviceId: 'dev',
          bookHash: 'public-hash',
          date: today,
          durationSeconds: 300,
          sessionsCount: 1,
          pageTurns: 5,
          progressStart: 0,
          progressEnd: 0.2,
          hourlySeconds: {},
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
        },
        'dev:sec:1': {
          id: 'dev:sec:1',
          deviceId: 'dev',
          bookHash: 'hidden-hash-cleared',
          date: today,
          durationSeconds: 600,
          sessionsCount: 1,
          pageTurns: 8,
          progressStart: 0,
          progressEnd: 0.4,
          hourlySeconds: {},
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
        },
      },
      vaultBucketIds: ['dev:sec:1'],
    });
    usePrivacyStore.setState({ hiddenBookHashes: [], isUnlocked: false, vaultKey: null });

    useReadingStatsStore.getState().purgeHiddenFromMemory();

    expect(Object.keys(useReadingStatsStore.getState().buckets)).toEqual(['dev:pub:1']);
    expect(useReadingStatsStore.getState().vaultBucketIds).toEqual([]);
  });
});

describe('ReadingStatsPage UI', () => {
  it('renders reading KPIs, books ranking, range tabs, and encrypted cloud storage usage', async () => {
    const id = (k: string, p?: Record<string, string>) =>
      p ? k.replace(/\{\{(\w+)\}\}/g, (_, key) => p[key] ?? '') : k;
    expect(formatReadingDuration(0, id)).toBe('0m');
    expect(formatReadingDuration(30, id)).toBe('< 1m');
    expect(formatReadingDuration(5400, id)).toBe('1h 30m');

    await useSyncKeyStore.getState().initForUser('u-stats');
    await useSyncKeyStore.getState().setupPassphrase('StatsPin@2027');

    const bookHash = '55555555555555555555555555555555';
    useLibraryStore.getState().setLibrary([
      {
        hash: bookHash,
        format: 'EPUB',
        title: 'Clean Architecture',
        author: 'Robert Martin',
        progress: [40, 100],
        createdAt: 100,
        updatedAt: 100,
      },
    ]);
    await useReadingStatsStore.getState().recordReadingDelta({
      bookHash,
      deltaSeconds: 3600,
      pageTurns: 42,
      progress: 0.4,
      bookTitle: 'Clean Architecture',
      bookAuthor: 'Robert Martin',
      isNewSession: true,
    });
    await useReadingStatsStore.getState().syncWithCloud();

    render(<ReadingStatsPage />);

    expect(screen.getByText('Reading Statistics')).toBeTruthy();
    expect(screen.getByText('Total Reading Time')).toBeTruthy();
    expect(screen.getByText('Clean Architecture')).toBeTruthy();
    expect(screen.getByText('End-to-end encrypted reading statistics')).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/Cloud stats storage:/)).toBeTruthy());

    fireEvent.click(screen.getByRole('radio', { name: '7D' }));
    expect(screen.getByRole('radio', { name: '7D' }).getAttribute('aria-checked')).toBe('true');

    // Inline clear confirmation clears both local and cloud reading stats.
    fireEvent.click(screen.getByRole('button', { name: 'Clear Data' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Clear' }));
    await waitFor(() =>
      expect(Object.keys(useReadingStatsStore.getState().buckets)).toHaveLength(0),
    );
    expect(mocks.cloudRecords.size).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Back to Library' }));
    expect(mocks.pushRouter).toHaveBeenCalledWith('/library');
  });

  it('reserves non-overlapping right padding for desktop WindowButtons without sm:px-6 override', () => {
    mocks.appService = {
      hasWindowBar: true,
      hasTrafficLight: false,
      isMacOSApp: false,
    };
    try {
      const { container } = render(<ReadingStatsPage />);
      const header = container.querySelector('header');
      expect(header).toBeTruthy();
      expect(header?.className).toContain('ps-4');
      expect(header?.className).toContain('sm:ps-6');
      expect(header?.className).toContain('pe-36');
      expect(header?.className).toContain('sm:pe-40');
      expect(header?.className).not.toContain('sm:px-6');
      expect(container.querySelector('.window-buttons')).toBeTruthy();
    } finally {
      mocks.appService = null;
    }
  });
});
