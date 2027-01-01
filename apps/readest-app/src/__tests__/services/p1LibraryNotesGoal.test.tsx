import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const bookConfigs = new Map<string, { annotations?: unknown[]; bookmarks?: unknown[] }>();
  const saveBookConfig = vi.fn(async () => {});
  const appService = {
    loadBookConfig: async (book: { hash: string }) =>
      bookConfigs.get(book.hash) ?? { annotations: [], bookmarks: [] },
    saveBookConfig,
  };
  return {
    pushRouter: vi.fn(),
    bookConfigs,
    saveBookConfig,
    appService,
    envConfig: {},
  };
});

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    user: null,
    token: null,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    appService: h.appService,
    envConfig: h.envConfig,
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

import BatchActionBar from '@/app/library/components/BatchActionBar';
import GlobalNotesPage from '@/app/notes/page';
import ReadingStatsPage from '@/app/stats/page';
import {
  deleteGlobalNote,
  exportGlobalNotesAsMarkdown,
  filterGlobalNotes,
  loadAllLibraryNotes,
} from '@/services/globalNotesService';
import {
  computeDailyGoalProgress,
  formatLocalDateKey,
  shiftLocalDateKey,
} from '@/services/readingStatsService';
import { useLibraryStore } from '@/store/libraryStore';
import { usePrivacyStore } from '@/store/privacyStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import type { Book, BookConfig } from '@/types/book';
import type { ReadingStatBucket } from '@/types/readingStats';
import type { SystemSettings } from '@/types/settings';
import type { AppService } from '@/types/system';
import {
  applyBatchAddTags,
  applyBatchReadingStatus,
  applyBatchShelf,
} from '@/utils/bookOrganization';

beforeEach(() => {
  localStorage.clear();
  h.pushRouter.mockClear();
  h.bookConfigs.clear();
  h.saveBookConfig.mockClear();
  useLibraryStore.setState({ library: [] });
  usePrivacyStore.setState(usePrivacyStore.getInitialState());
  useReadingStatsStore.setState(useReadingStatsStore.getInitialState());
});

afterEach(() => {
  cleanup();
});

describe('P1-5: Library multi-select batch operations', () => {
  it('applies batch reading status, shelf assignment/removal, and deduplicated tags only to selected books', () => {
    const books: Book[] = [
      {
        hash: 'b1',
        format: 'EPUB',
        title: 'Book One',
        author: 'A',
        tags: ['existing'],
        createdAt: 100,
        updatedAt: 100,
      },
      {
        hash: 'b2',
        format: 'EPUB',
        title: 'Book Two',
        author: 'B',
        groupName: 'Old Shelf',
        createdAt: 100,
        updatedAt: 100,
      },
    ];
    const selected = new Set(['b1']);

    const withStatus = applyBatchReadingStatus(books, selected, 'finished', 500);
    expect(withStatus[0]?.readingStatus).toBe('finished');
    expect(withStatus[0]?.readingStatusUpdatedAt).toBe(500);
    expect(withStatus[1]?.readingStatus).toBeUndefined();

    const withShelf = applyBatchShelf(withStatus, selected, 'Sci-Fi', 600);
    expect(withShelf[0]?.groupName).toBe('Sci-Fi');
    expect(withShelf[0]?.groupId).toBeTruthy();
    expect(withShelf[1]?.groupName).toBe('Old Shelf');

    const clearedShelf = applyBatchShelf(withShelf, selected, null, 700);
    expect(clearedShelf[0]?.groupName).toBeNull();
    expect(clearedShelf[0]?.groupId).toBeNull();

    const withTags = applyBatchAddTags(
      clearedShelf,
      selected,
      ['Existing', 'favorites', 'sci-fi'],
      800,
    );
    expect(withTags[0]?.tags).toEqual(['existing', 'favorites', 'sci-fi']);
    expect(withTags[1]?.tags).toBeUndefined();
  });

  it('triggers BatchActionBar shelf, tags, status, and inline delete actions', async () => {
    const onApplyShelf = vi.fn(async () => {});
    const onAddTags = vi.fn(async () => {});
    const onApplyStatus = vi.fn(async () => {});
    const onDeleteSelected = vi.fn(async () => {});

    render(
      <BatchActionBar
        selectedCount={2}
        totalVisibleCount={3}
        allVisibleSelected={false}
        busy={false}
        isLoggedIn={true}
        canTogglePrivacy={false}
        hasDownloadable={false}
        hasUploadable={false}
        hasHiddenSelected={false}
        hasPublicSelected={true}
        groups={[{ id: 'g1', name: 'Favorites', count: 1 }]}
        onToggleSelectAll={() => {}}
        onExit={() => {}}
        onApplyStatus={onApplyStatus}
        onApplyShelf={onApplyShelf}
        onAddTags={onAddTags}
        onUploadSelected={async () => {}}
        onDownloadSelected={async () => {}}
        onHideSelected={async () => {}}
        onUnhideSelected={async () => {}}
        onDeleteSelected={onDeleteSelected}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Shelf' }));
    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
    await waitFor(() => expect(onApplyShelf).toHaveBeenCalledWith('Favorites'));

    fireEvent.click(screen.getByRole('button', { name: 'Tags' }));
    fireEvent.change(screen.getByLabelText('Add Tags'), {
      target: { value: 'classic, philosophy' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(onAddTags).toHaveBeenCalledWith(['classic', 'philosophy']));

    fireEvent.click(screen.getByRole('button', { name: 'Status' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finished' }));
    await waitFor(() => expect(onApplyStatus).toHaveBeenCalledWith('finished'));

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Local Copy' }));
    await waitFor(() => expect(onDeleteSelected).toHaveBeenCalledWith('local'));
  });
});

describe('P1-6: Cross-library Notes & Highlights center', () => {
  it('loads, filters, exports Markdown, deletes notes, and respects Privacy Mode lock', async () => {
    await usePrivacyStore.getState().setPin('NotesPin@2027');
    await usePrivacyStore.getState().hideBook('hidden-book');

    const books: Book[] = [
      {
        hash: 'pub-book',
        format: 'EPUB',
        title: 'Designing Data-Intensive Applications',
        author: 'Martin Kleppmann',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        hash: 'hidden-book',
        format: 'EPUB',
        title: 'Secret Journal',
        author: 'Me',
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const configs = new Map<string, BookConfig>([
      [
        'pub-book',
        {
          annotations: [
            {
              id: 'a1',
              bookHash: 'pub-book',
              type: 'annotation',
              cfi: 'epubcfi(/6/2)',
              text: 'Reliability means continuing to work correctly even when things go wrong.',
              note: 'Core distributed systems principle',
              color: 'yellow',
              createdAt: 1000,
              updatedAt: 2000,
            },
          ],
          bookmarks: [
            {
              id: 'bm1',
              location: 'epubcfi(/6/4)',
              title: 'Chapter 1 start',
              sectionLabel: 'Chapter 1',
              createdAt: 1500,
              updatedAt: 1500,
            },
          ],
          updatedAt: 2000,
        },
      ],
      [
        'hidden-book',
        {
          annotations: [
            {
              id: 'a-hid',
              bookHash: 'hidden-book',
              type: 'annotation',
              cfi: 'epubcfi(/6/8)',
              text: 'Confidential secret excerpt',
              color: 'violet',
              createdAt: 3000,
              updatedAt: 3000,
            },
          ],
          updatedAt: 3000,
        },
      ],
    ]);

    const mockAppService = {
      loadBookConfig: async (book: Book) => configs.get(book.hash) ?? {},
      saveBookConfig: vi.fn(async (book: Book, config: BookConfig) => {
        configs.set(book.hash, config);
      }),
    } as unknown as AppService;
    const settings = {} as SystemSettings;

    // While Privacy Mode is locked, hidden book notes must not be loaded.
    usePrivacyStore.getState().lock();
    const lockedItems = await loadAllLibraryNotes(mockAppService, books, settings);
    expect(lockedItems.map((i) => i.id)).toEqual(['a1', 'bm1']);

    // Unlock Privacy Mode -> hidden book notes appear too.
    await usePrivacyStore.getState().unlock('NotesPin@2027');
    const unlockedItems = await loadAllLibraryNotes(mockAppService, books, settings);
    expect(unlockedItems.map((i) => i.id)).toEqual(['a-hid', 'a1', 'bm1']);

    // Filter by query, kind, and notesOnly.
    expect(filterGlobalNotes(unlockedItems, { query: 'distributed' }).map((i) => i.id)).toEqual([
      'a1',
    ]);
    expect(filterGlobalNotes(unlockedItems, { kind: 'bookmark' }).map((i) => i.id)).toEqual([
      'bm1',
    ]);
    expect(filterGlobalNotes(unlockedItems, { notesOnly: true }).map((i) => i.id)).toEqual(['a1']);

    // Markdown export groups by book and formats quotes cleanly.
    const md = exportGlobalNotesAsMarkdown(lockedItems);
    expect(md).toContain('# Reading Notes & Highlights');
    expect(md).toContain('## Designing Data-Intensive Applications — Martin Kleppmann');
    expect(md).toContain('> Reliability means continuing to work correctly');
    expect(md).toContain('Core distributed systems principle');
    expect(md).toContain('- **Bookmark**: Chapter 1');

    // Deleting marks tombstone and persists config.
    await expect(
      deleteGlobalNote(mockAppService, books[0]!, settings, lockedItems[0]!, false),
    ).resolves.toBe(true);
    expect(configs.get('pub-book')?.annotations?.[0]?.deletedAt).toBeTruthy();
  });

  it('renders GlobalNotesPage and filters highlights interactively', async () => {
    const book: Book = {
      hash: 'pub-ui',
      format: 'EPUB',
      title: 'Pragmatic Programmer',
      author: 'Hunt & Thomas',
      createdAt: 1,
      updatedAt: 1,
    };
    useLibraryStore.setState({ library: [book] });
    h.bookConfigs.set('pub-ui', {
      annotations: [
        {
          id: 'ann-ui-1',
          bookHash: 'pub-ui',
          type: 'annotation',
          cfi: 'epubcfi(/6/2)',
          text: 'Care about your craft.',
          note: 'Timeless advice',
          color: 'green',
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
      bookmarks: [],
    });

    render(<GlobalNotesPage />);
    expect(await screen.findByText('Care about your craft.')).toBeTruthy();
    expect(screen.getByText('Timeless advice')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Search Notes'), { target: { value: 'nonexistent' } });
    expect(screen.getByText('No matching notes found')).toBeTruthy();
  });
});

describe('P1-7: Daily Reading Goal & dashboard linkage', () => {
  it('computes goal progress, goal streak, and persists goal preference across reloads', async () => {
    const today = new Date(2027, 0, 15, 14, 0, 0);
    const d0 = formatLocalDateKey(today);
    const d1 = shiftLocalDateKey(d0, -1);
    const d2 = shiftLocalDateKey(d0, -2);

    const buckets: ReadingStatBucket[] = [
      {
        id: `dev:b1:${d0}`,
        deviceId: 'dev',
        bookHash: 'b1',
        date: d0,
        durationSeconds: 1800,
        sessionsCount: 1,
        pageTurns: 10,
        progressStart: 0,
        progressEnd: 0.2,
        hourlySeconds: { '14': 1800 },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: `dev:b1:${d1}`,
        deviceId: 'dev',
        bookHash: 'b1',
        date: d1,
        durationSeconds: 2100,
        sessionsCount: 1,
        pageTurns: 12,
        progressStart: 0.2,
        progressEnd: 0.4,
        hourlySeconds: { '20': 2100 },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: `dev:b1:${d2}`,
        deviceId: 'dev',
        bookHash: 'b1',
        date: d2,
        durationSeconds: 600, // below 30m goal
        sessionsCount: 1,
        pageTurns: 4,
        progressStart: 0.4,
        progressEnd: 0.45,
        hourlySeconds: { '21': 600 },
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const goal = computeDailyGoalProgress(buckets, 30, [d2, d1, d0], today);
    expect(goal.reached).toBe(true);
    expect(goal.percent).toBe(100);
    expect(goal.goalStreak).toBe(2);
    expect(goal.daysMetInRange).toBe(2);

    useReadingStatsStore.getState().setDailyGoalMinutes(45);
    expect(useReadingStatsStore.getState().dailyGoalMinutes).toBe(45);
    useReadingStatsStore.setState(useReadingStatsStore.getInitialState());
    await useReadingStatsStore.getState().hydrate();
    expect(useReadingStatsStore.getState().dailyGoalMinutes).toBe(45);
  });

  it('renders Daily Reading Goal card on ReadingStatsPage and updates goal via preset button', async () => {
    await useReadingStatsStore.getState().recordReadingDelta({
      bookHash: 'goal-book',
      deltaSeconds: 1800,
      pageTurns: 10,
      progress: 0.3,
      bookTitle: 'Habit Book',
      isNewSession: true,
    });

    render(<ReadingStatsPage />);
    expect(screen.getByText('Daily Reading Goal')).toBeTruthy();
    expect(screen.getByText('Goal reached!')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Goal' }));
    fireEvent.click(screen.getByRole('button', { name: '45m' }));
    expect(useReadingStatsStore.getState().dailyGoalMinutes).toBe(45);
  });
});
