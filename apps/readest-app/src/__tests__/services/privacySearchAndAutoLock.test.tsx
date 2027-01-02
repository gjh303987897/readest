import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  pushRouter: vi.fn(),
  user: { id: 'u-priv-search', email: 'reader@example.com' } as {
    id: string;
    email: string;
  } | null,
  configsByBookHash: new Map<string, Partial<BookConfig>>(),
  appService: null as unknown,
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    user: h.user,
    token: h.user ? 'mock-token' : null,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    appService: h.appService,
    envConfig: {},
  }),
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: h.pushRouter, back: vi.fn() }),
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

vi.mock('@/libs/readingStatsSync', () => ({
  pushReadingStats: vi.fn(async () => ({
    records: [],
    usage: { recordCount: 0, storageBytes: 0 },
  })),
  pullReadingStats: vi.fn(async () => ({
    records: [],
    usage: { recordCount: 0, storageBytes: 0 },
  })),
  fetchReadingStatsUsage: vi.fn(async () => ({ recordCount: 0, storageBytes: 0 })),
  purgeCloudReadingStats: vi.fn(async () => ({ recordCount: 0, storageBytes: 0 })),
}));

vi.mock('@/libs/syncKeySync', () => ({
  pullSyncKey: vi.fn(async () => null),
  pushSyncKey: vi.fn(async (r: unknown) => r),
}));

import LibraryFullTextSearchPanel from '@/app/library/components/LibraryFullTextSearchPanel';
import GlobalNotesPage from '@/app/notes/page';
import ReadingStatsPage from '@/app/stats/page';
import { NodeDatabaseService } from '@/services/database/nodeDatabaseService';
import { migrate } from '@/services/database/migrate';
import { getMigrations } from '@/services/database/migrations';
import { BookFileNotFoundError } from '@/services/errors';
import { openLibrarySearchDb } from '@/services/librarySearchIndex';
import { searchLibraryBooks } from '@/services/librarySearchService';
import { migrateBookToVault } from '@/services/vaultMigration';
import { useLibraryStore } from '@/store/libraryStore';
import { initializePrivacyStore, usePrivacyStore } from '@/store/privacyStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import type { Book, BookConfig, BookContent, LibrarySearchConfig } from '@/types/book';
import type { DatabaseService } from '@/types/database';
import type { AppService } from '@/types/system';

const makeMdFile = (text: string) => {
  const file = new File([text], 'book.md', { type: 'text/markdown' }) as File & {
    close: ReturnType<typeof vi.fn>;
  };
  file.close = vi.fn().mockResolvedValue(undefined);
  return file;
};

const makeSearchAppService = (files: Map<string, File | null>) => {
  const searchDbs = new Map<string, Promise<DatabaseService>>();
  return {
    searchDbs,
    service: {
      hasWindowBar: false,
      getBookFileSize: vi.fn(async (book: Book) => files.get(book.hash)?.size ?? null),
      loadBookContent: vi.fn(async (book: Book): Promise<BookContent> => {
        const file = files.get(book.hash);
        if (!file) throw new BookFileNotFoundError();
        return { book, file };
      }),
      resolveNativeBookFilePath: vi.fn().mockResolvedValue(null),
      loadBookNav: vi.fn().mockResolvedValue(null),
      databaseExists: vi.fn(async (path: string) => searchDbs.has(path)),
      deleteDatabase: vi.fn(async (path: string) => {
        searchDbs.delete(path);
      }),
      openDatabase: vi.fn(
        async (schema: 'library-search', path: string): Promise<DatabaseService> => {
          let pending = searchDbs.get(path);
          if (!pending) {
            pending = (async () => {
              const db = await NodeDatabaseService.open(':memory:');
              await migrate(db, getMigrations(schema));
              return db;
            })();
            searchDbs.set(path, pending);
          }
          const db = await pending;
          return {
            execute: db.execute.bind(db),
            select: db.select.bind(db),
            batch: db.batch.bind(db),
            close: async () => {},
          };
        },
      ),
      loadBookConfig: vi.fn(async (book: Book) => h.configsByBookHash.get(book.hash) ?? {}),
      saveBookConfig: vi.fn(async (book: Book, cfg: BookConfig) => {
        h.configsByBookHash.set(book.hash, cfg);
      }),
    } as unknown as AppService,
  };
};

const defaultSearchConfig: Partial<LibrarySearchConfig> = {
  mode: 'contains',
  scope: 'book',
  matchCase: false,
  matchDiacritics: false,
  matchWholeWords: false,
};

describe('Full-text search privacy hardening & Library full-text search panel', () => {
  beforeEach(() => {
    localStorage.clear();
    h.pushRouter.mockReset();
    h.configsByBookHash.clear();
    usePrivacyStore.setState({
      credential: null,
      syncUserId: null,
      hiddenBookHashes: [],
      encryptedEnvelope: null,
      pendingCloudRecord: null,
      isInitialized: true,
      hasPin: false,
      isUnlocked: false,
      vaultKey: null,
      masterKey: null,
      autoLockMinutes: 15,
      lockOnBackground: true,
    });
    useReadingStatsStore.setState({
      initialized: true,
      deviceId: 'dev-test-12345678',
      buckets: {},
      vaultBucketIds: [],
      dirtyIds: [],
      lastSyncedAt: 0,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('never writes plaintext search.db for hidden books, skips them when locked, and purges search.db on hide migration', async () => {
    const publicBook: Book = {
      hash: 'pub-hash-111111111111111111111111',
      format: 'MD',
      title: 'Public Astronomy',
      author: 'Carl Sagan',
      createdAt: 1,
      updatedAt: 1,
      primaryLanguage: 'en',
    };
    const hiddenBook: Book = {
      hash: 'sec-hash-222222222222222222222222',
      format: 'MD',
      title: 'Classified Journal',
      author: 'Private Writer',
      createdAt: 1,
      updatedAt: 1,
      primaryLanguage: 'en',
    };

    const files = new Map<string, File | null>([
      [publicBook.hash, makeMdFile('# Stars\n\nNebula light travels across galaxies.')],
      [hiddenBook.hash, makeMdFile('# Secret\n\nNebula cipher inside encrypted vault.')],
    ]);
    const { service, searchDbs } = makeSearchAppService(files);

    // First search while both books are public -> creates search.db for both.
    for await (const _ev of searchLibraryBooks(service, [publicBook, hiddenBook], 'Nebula', {
      config: defaultSearchConfig,
    })) {
      // consume stream
    }
    expect(searchDbs.has(`${publicBook.hash}/search.db`)).toBe(true);
    expect(searchDbs.has(`${hiddenBook.hash}/search.db`)).toBe(true);

    // Hide the second book via migrateBookToVault -> historical search.db must be destroyed!
    await usePrivacyStore.getState().setPin('SearchPin@2027');
    await migrateBookToVault(hiddenBook, { appService: service, isLoggedIn: false });
    expect(service.deleteDatabase).toHaveBeenCalledWith(`${hiddenBook.hash}/search.db`, 'Books');
    expect(searchDbs.has(`${hiddenBook.hash}/search.db`)).toBe(false);

    // Direct openLibrarySearchDb for a hidden book must reject rather than create search.db.
    await expect(openLibrarySearchDb(service, hiddenBook)).rejects.toThrow(/disabled/);

    // Searching while UNLOCKED finds matches in both books in memory WITHOUT recreating hidden search.db!
    const unlockedMatches: string[] = [];
    for await (const ev of searchLibraryBooks(service, [publicBook, hiddenBook], 'Nebula', {
      config: defaultSearchConfig,
    })) {
      if (ev.type === 'result') {
        unlockedMatches.push(ev.book.hash);
      }
    }
    expect(unlockedMatches).toEqual([publicBook.hash, hiddenBook.hash]);
    expect(searchDbs.has(`${hiddenBook.hash}/search.db`)).toBe(false);

    // Searching while LOCKED completely skips the hidden book without opening its content.
    usePrivacyStore.getState().lock();
    (service.loadBookContent as ReturnType<typeof vi.fn>).mockClear();
    const lockedMatches: string[] = [];
    for await (const ev of searchLibraryBooks(service, [publicBook, hiddenBook], 'Nebula', {
      config: defaultSearchConfig,
    })) {
      if (ev.type === 'result') {
        lockedMatches.push(ev.book.hash);
      }
    }
    expect(lockedMatches).toEqual([publicBook.hash]);
    expect(service.loadBookContent).not.toHaveBeenCalled();
  });

  it('renders LibraryFullTextSearchPanel results and opens Reader at resolved CFI', async () => {
    const book: Book = {
      hash: 'ft-book-333333333333333333333333',
      format: 'MD',
      title: 'Distributed Systems',
      author: 'Martin Kleppmann',
      createdAt: 1,
      updatedAt: 1,
      primaryLanguage: 'en',
    };
    const files = new Map<string, File | null>([
      [book.hash, makeMdFile('# Consensus\n\nRaft guarantees linearizable replication.')],
    ]);
    const { service } = makeSearchAppService(files);
    const onOpenMatch = vi.fn();
    const onBack = vi.fn();

    render(
      <LibraryFullTextSearchPanel
        query='linearizable'
        books={[book]}
        appService={service}
        metadataMatchCount={0}
        onBackToLibraryResults={onBack}
        onOpenMatch={onOpenMatch}
      />,
    );

    await waitFor(() => expect(screen.getByText('Distributed Systems')).toBeTruthy(), {
      timeout: 4000,
    });
    expect(screen.getByText('linearizable')).toBeTruthy();

    fireEvent.click(screen.getByText('linearizable').closest('button')!);
    await waitFor(() => expect(onOpenMatch).toHaveBeenCalledTimes(1));
    expect(onOpenMatch.mock.calls[0]?.[0]).toEqual(book);
    expect(typeof onOpenMatch.mock.calls[0]?.[1]).toBe('string');
  });
});

describe('Privacy Mode auto-lock & discreet screenshot toggles on /stats and /notes', () => {
  beforeEach(() => {
    localStorage.clear();
    h.pushRouter.mockReset();
    h.configsByBookHash.clear();
    usePrivacyStore.setState({
      credential: null,
      syncUserId: null,
      hiddenBookHashes: [],
      encryptedEnvelope: null,
      pendingCloudRecord: null,
      isInitialized: true,
      hasPin: false,
      isUnlocked: false,
      vaultKey: null,
      masterKey: null,
      autoLockMinutes: 15,
      lockOnBackground: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('auto-locks after configured inactivity timeout and respects lockOnBackground toggle', async () => {
    await usePrivacyStore.getState().setPin('AutoLockPin@2027');
    expect(usePrivacyStore.getState().isUnlocked).toBe(true);

    vi.useFakeTimers();
    // Re-unlock under fake timers because initializePrivacyStore calls hydrate() on startup.
    const cleanupAutoLock = initializePrivacyStore();
    try {
      await usePrivacyStore.getState().unlock('AutoLockPin@2027');
      usePrivacyStore.getState().setAutoLockMinutes(5);
      expect(usePrivacyStore.getState().isUnlocked).toBe(true);

      // Advance 4 minutes, then simulate user keydown -> should reset 5-minute idle window!
      act(() => {
        vi.advanceTimersByTime(4 * 60_000);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      });
      expect(usePrivacyStore.getState().isUnlocked).toBe(true);

      // Another 3 minutes (7 total, only 3 since keydown) -> still unlocked!
      act(() => {
        vi.advanceTimersByTime(3 * 60_000);
      });
      expect(usePrivacyStore.getState().isUnlocked).toBe(true);

      // Remaining 2+ minutes of silence -> auto-locks!
      act(() => {
        vi.advanceTimersByTime(2 * 60_000 + 500);
      });
      expect(usePrivacyStore.getState().isUnlocked).toBe(false);

      // Re-unlock and verify lockOnBackground = false prevents background lock, while true locks.
      await usePrivacyStore.getState().unlock('AutoLockPin@2027');
      usePrivacyStore.getState().setLockOnBackground(false);
      Object.defineProperty(document, 'visibilityState', {
        value: 'hidden',
        configurable: true,
      });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(usePrivacyStore.getState().isUnlocked).toBe(true);

      usePrivacyStore.getState().setLockOnBackground(true);
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(usePrivacyStore.getState().isUnlocked).toBe(false);
    } finally {
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      cleanupAutoLock();
    }
  });

  it('toggles discreet private-book hiding on /stats and /notes without locking Privacy Mode', async () => {
    await useSyncKeyStore.getState().initForUser('u-priv-search');
    await useSyncKeyStore.getState().setupPassphrase('DiscreetPin@2027');
    await usePrivacyStore.getState().setPin('DiscreetPin@2027');

    const pubBook: Book = {
      hash: 'pub-aaaa111111111111111111111111',
      format: 'EPUB',
      title: 'Public Pragmatic Programmer',
      author: 'Andy Hunt',
      createdAt: 10,
      updatedAt: 10,
    };
    const privBook: Book = {
      hash: 'priv-bbbb222222222222222222222222',
      format: 'EPUB',
      title: 'Secret Diary Entry',
      author: 'Private Self',
      createdAt: 10,
      updatedAt: 10,
    };
    await usePrivacyStore.getState().hideBook(privBook.hash);
    useLibraryStore.getState().setLibrary([pubBook, privBook]);

    // 1. Test /stats discreet toggle
    await useReadingStatsStore.getState().recordReadingDelta({
      bookHash: pubBook.hash,
      deltaSeconds: 1200,
      pageTurns: 10,
      bookTitle: pubBook.title,
      isNewSession: true,
    });
    await useReadingStatsStore.getState().recordReadingDelta({
      bookHash: privBook.hash,
      deltaSeconds: 2400,
      pageTurns: 20,
      bookTitle: privBook.title,
      isNewSession: true,
    });

    const { service } = makeSearchAppService(new Map());
    h.appService = service;

    const { unmount } = render(<ReadingStatsPage />);
    await waitFor(() => expect(screen.getByText('Secret Diary Entry')).toBeTruthy());
    expect(screen.getByText('Public Pragmatic Programmer')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Hide Private Books' }));
    expect(screen.queryByText('Secret Diary Entry')).toBeNull();
    expect(screen.getByText('Public Pragmatic Programmer')).toBeTruthy();
    // Privacy Mode itself remains unlocked globally!
    expect(usePrivacyStore.getState().isUnlocked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Show Private Books' }));
    expect(screen.getByText('Secret Diary Entry')).toBeTruthy();
    unmount();

    // 2. Test /notes discreet toggle
    const pubCfg: Partial<BookConfig> = {
      annotations: [
        {
          id: 'n-pub',
          bookHash: pubBook.hash,
          type: 'annotation',
          cfi: 'epubcfi(/6/2!/4/2)',
          text: 'Public wisdom quote',
          note: '',
          color: 'yellow',
          style: 'highlight',
          createdAt: 100,
          updatedAt: 100,
        },
      ],
    };
    const privCfg: Partial<BookConfig> = {
      annotations: [
        {
          id: 'n-priv',
          bookHash: privBook.hash,
          type: 'annotation',
          cfi: 'epubcfi(/6/4!/4/2)',
          text: 'Private confidential quote',
          note: '',
          color: 'violet',
          style: 'highlight',
          createdAt: 200,
          updatedAt: 200,
        },
      ],
    };
    h.configsByBookHash.set(pubBook.hash, pubCfg);
    h.configsByBookHash.set(privBook.hash, privCfg);

    render(<GlobalNotesPage />);
    await waitFor(() => expect(screen.getByText('Private confidential quote')).toBeTruthy());
    expect(screen.getByText('Public wisdom quote')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Hide Private Books' }));
    expect(screen.queryByText('Private confidential quote')).toBeNull();
    expect(screen.getByText('Public wisdom quote')).toBeTruthy();
    expect(usePrivacyStore.getState().isUnlocked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Show Private Books' }));
    expect(screen.getByText('Private confidential quote')).toBeTruthy();
  });
});
