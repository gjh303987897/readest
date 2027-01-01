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
      deletedAt: null;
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
      }>,
    ) => {
      const nowIso = new Date().toISOString();
      for (const rec of records) {
        mocks.cloudRecords.set(rec.id, {
          id: rec.id,
          encryptedPayload: rec.encryptedPayload,
          payloadBytes: rec.encryptedPayload.length,
          createdAt: new Date(rec.createdAt).toISOString(),
          updatedAt: new Date(rec.updatedAt).toISOString(),
          deletedAt: null,
          syncedAt: nowIso,
        });
      }
      const all = [...mocks.cloudRecords.values()];
      return {
        records: all,
        usage: {
          recordCount: all.length,
          storageBytes: all.reduce((sum, item) => sum + item.payloadBytes, 0),
        },
      };
    },
  ),
  pullReadingStats: vi.fn(async () => {
    const all = [...mocks.cloudRecords.values()];
    return {
      records: all,
      usage: {
        recordCount: all.length,
        storageBytes: all.reduce((sum, item) => sum + item.payloadBytes, 0),
      },
    };
  }),
  fetchReadingStatsUsage: vi.fn(async () => {
    const all = [...mocks.cloudRecords.values()];
    return {
      recordCount: all.length,
      storageBytes: all.reduce((sum, item) => sum + item.payloadBytes, 0),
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
