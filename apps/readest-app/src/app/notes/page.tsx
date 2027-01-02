'use client';

import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  BookOpen,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  Highlighter,
  Lock,
  NotebookText,
  RefreshCw,
  Search,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';

import Spinner from '@/components/Spinner';
import { Toast } from '@/components/Toast';
import WindowButtons from '@/components/WindowButtons';
import { useAuth } from '@/context/AuthContext';
import { useEnv } from '@/context/EnvContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useLibrary } from '@/hooks/useLibrary';
import { useTheme } from '@/hooks/useTheme';
import { useTrafficLight } from '@/hooks/useTrafficLight';
import { useTranslation } from '@/hooks/useTranslation';
import {
  deleteGlobalNote,
  exportGlobalNotesAsMarkdown,
  filterGlobalNotes,
  type GlobalNoteItem,
  type GlobalNoteKind,
  loadAllLibraryNotes,
} from '@/services/globalNotesService';
import { formatLocalDateKey } from '@/services/readingStatsService';
import { useLibraryStore } from '@/store/libraryStore';
import { usePrivacyStore } from '@/store/privacyStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import type { AnnotationColor, Book } from '@/types/book';
import { ANNOTATION_COLORS, getAnnotationSwatch } from '@/utils/annotation';
import { eventDispatcher } from '@/utils/event';
import { getPanelTopInset } from '@/utils/insets';
import { navigateToReader } from '@/utils/nav';

export default function GlobalNotesPage() {
  const _ = useTranslation();
  const router = useAppRouter();
  const { appService } = useEnv();
  const { user } = useAuth();
  const { settings } = useSettingsStore();
  const { safeAreaInsets } = useThemeStore();
  const headerRef = useRef<HTMLElement>(null);

  const { libraryLoaded } = useLibrary();
  useTheme({ systemUIVisible: settings.alwaysShowStatusBar, appThemeColor: 'base-100' });
  const isTrafficLightVisible = Boolean(useTrafficLight(headerRef)?.isTrafficLightVisible);

  const library = useLibraryStore((s) => s.library);
  const { hasPin, isUnlocked: privacyUnlocked, vaultKey } = usePrivacyStore();

  const [items, setItems] = useState<GlobalNoteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [bookFilter, setBookFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | GlobalNoteKind>('all');
  const [colorFilter, setColorFilter] = useState<'all' | AnnotationColor>('all');
  const [notesOnly, setNotesOnly] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [discreetMode, setDiscreetMode] = useState(false);

  useEffect(() => {
    if (!privacyUnlocked) {
      setDiscreetMode(false);
    }
  }, [privacyUnlocked]);

  const booksByHash = useMemo(() => {
    const map = new Map<string, Book>();
    for (const book of library) {
      if (!book.deletedAt) map.set(book.hash, book);
    }
    return map;
  }, [library]);

  const loadNotes = useCallback(
    async (showSpinner = false) => {
      if (!appService || !libraryLoaded) return;
      if (showSpinner) setLoading(true);
      try {
        const loaded = await loadAllLibraryNotes(appService, library, settings);
        setItems(loaded);
      } finally {
        setLoading(false);
      }
    },
    [appService, library, libraryLoaded, settings],
  );

  useEffect(() => {
    void loadNotes(false);
  }, [loadNotes, privacyUnlocked, vaultKey]);

  const visibleItems = useMemo(
    () => (!privacyUnlocked || discreetMode ? items.filter((item) => !item.isHidden) : items),
    [discreetMode, items, privacyUnlocked],
  );

  useEffect(() => {
    if (bookFilter && !visibleItems.some((item) => item.bookHash === bookFilter)) {
      setBookFilter('');
    }
  }, [bookFilter, visibleItems]);

  const booksWithNotes = useMemo(() => {
    const map = new Map<string, { hash: string; title: string; count: number }>();
    for (const item of visibleItems) {
      const existing = map.get(item.bookHash);
      if (existing) existing.count += 1;
      else map.set(item.bookHash, { hash: item.bookHash, title: item.bookTitle, count: 1 });
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
  }, [visibleItems]);

  const filtered = useMemo(
    () =>
      filterGlobalNotes(visibleItems, {
        query,
        bookHash: bookFilter || undefined,
        kind: kindFilter,
        color: colorFilter,
        notesOnly,
      }),
    [visibleItems, query, bookFilter, kindFilter, colorFilter, notesOnly],
  );

  const groupedByBook = useMemo(() => {
    const groups = new Map<
      string,
      {
        bookHash: string;
        bookTitle: string;
        bookAuthor: string;
        coverImageUrl?: string | null;
        isHidden: boolean;
        notes: GlobalNoteItem[];
      }
    >();
    for (const item of filtered) {
      const existing = groups.get(item.bookHash);
      if (existing) {
        existing.notes.push(item);
      } else {
        groups.set(item.bookHash, {
          bookHash: item.bookHash,
          bookTitle: item.bookTitle,
          bookAuthor: item.bookAuthor,
          coverImageUrl: item.coverImageUrl,
          isHidden: item.isHidden,
          notes: [item],
        });
      }
    }
    return [...groups.values()];
  }, [filtered]);

  const handleCopyMarkdown = async () => {
    if (filtered.length === 0) return;
    try {
      await navigator.clipboard.writeText(exportGlobalNotesAsMarkdown(filtered));
      eventDispatcher.dispatch('toast', {
        type: 'info',
        timeout: 2200,
        message: _('Notes copied as Markdown'),
      });
    } catch {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        timeout: 2500,
        message: _('Failed to copy notes'),
      });
    }
  };

  const handleDownloadMarkdown = () => {
    if (filtered.length === 0) return;
    const markdown = exportGlobalNotesAsMarkdown(filtered);
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `readest-notes-${formatLocalDateKey(new Date())}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    eventDispatcher.dispatch('toast', {
      type: 'info',
      timeout: 2200,
      message: _('Notes exported as Markdown'),
    });
  };

  const handleCopyQuote = async (item: GlobalNoteItem) => {
    const content = [item.text, item.note].filter(Boolean).join('\n\n');
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedId(`${item.bookHash}:${item.id}`);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: _('Failed to copy notes'),
      });
    }
  };

  const handleDeleteNote = async (item: GlobalNoteItem) => {
    if (!appService || deletingKey) return;
    const book = booksByHash.get(item.bookHash);
    if (!book) return;
    const key = `${item.bookHash}:${item.id}`;
    setDeletingKey(key);
    try {
      const ok = await deleteGlobalNote(appService, book, settings, item, Boolean(user));
      if (ok) {
        setItems((prev) =>
          prev.filter((entry) => !(entry.bookHash === item.bookHash && entry.id === item.id)),
        );
        eventDispatcher.dispatch('toast', {
          type: 'info',
          timeout: 2200,
          message: _('Note deleted'),
        });
      }
    } finally {
      setDeletingKey(null);
    }
  };

  const handleOpenBook = (bookHash: string) => {
    if (!booksByHash.has(bookHash)) return;
    navigateToReader(router, [bookHash]);
  };

  const hasFilters = Boolean(
    query.trim() || bookFilter || kindFilter !== 'all' || colorFilter !== 'all' || notesOnly,
  );

  const resetFilters = () => {
    setQuery('');
    setBookFilter('');
    setKindFilter('all');
    setColorFilter('all');
    setNotesOnly(false);
  };

  const headerTopInset = getPanelTopInset({
    isMobile: false,
    isFullHeightInMobile: true,
    systemUIVisible: Boolean(settings.alwaysShowStatusBar),
    statusBarHeight: 0,
    safeAreaInsets,
  });
  const showWindowControls = Boolean(
    appService?.hasWindowBar && !appService?.hasTrafficLight && !appService?.isMacOSApp,
  );

  return (
    <main
      className='bg-base-200/40 text-base-content flex h-dvh w-full flex-col overflow-hidden'
      style={{ paddingTop: headerTopInset ? `${headerTopInset}px` : undefined }}
    >
      <header
        ref={headerRef}
        className={clsx(
          'bg-base-100 border-base-200 relative flex h-14 shrink-0 select-none items-center justify-between gap-3 border-b ps-4 sm:ps-6',
          isTrafficLightVisible && '!pl-[88px]',
          showWindowControls ? 'pe-36 sm:pe-40' : 'pe-4 sm:pe-6',
        )}
      >
        <div className='flex min-w-0 items-center gap-2'>
          <button
            type='button'
            className='btn btn-ghost btn-square h-9 min-h-9 w-9 shrink-0'
            title={_('Back to Library')}
            aria-label={_('Back to Library')}
            onClick={() => router.push('/library')}
          >
            <ArrowLeft aria-hidden='true' className='h-4 w-4 rtl:rotate-180' />
          </button>
          <div className='flex min-w-0 items-center gap-2'>
            <NotebookText aria-hidden='true' className='text-base-content/75 h-4 w-4 shrink-0' />
            <h1 className='truncate text-base font-semibold tracking-tight'>
              {_('Notes & Highlights')}
            </h1>
          </div>
        </div>

        <div className='flex shrink-0 items-center gap-1.5'>
          {hasPin && privacyUnlocked && (
            <button
              type='button'
              aria-pressed={discreetMode}
              title={discreetMode ? _('Show Private Books') : _('Hide Private Books')}
              aria-label={discreetMode ? _('Show Private Books') : _('Hide Private Books')}
              onClick={() => setDiscreetMode((prev) => !prev)}
              className={clsx(
                'btn btn-ghost btn-sm eink-bordered h-8 min-h-8 gap-1.5 px-2.5',
                discreetMode && 'bg-base-200 text-base-content font-medium',
              )}
            >
              {discreetMode ? (
                <EyeOff aria-hidden='true' className='h-3.5 w-3.5' />
              ) : (
                <Eye aria-hidden='true' className='h-3.5 w-3.5' />
              )}
              <span className='hidden md:inline'>
                {discreetMode ? _('Private Hidden') : _('Hide Private')}
              </span>
            </button>
          )}
          <button
            type='button'
            className='btn btn-ghost btn-sm eink-bordered gap-1.5'
            disabled={filtered.length === 0}
            onClick={() => void handleCopyMarkdown()}
          >
            <Copy aria-hidden='true' className='h-3.5 w-3.5' />
            <span className='hidden sm:inline'>{_('Copy Markdown')}</span>
          </button>
          <button
            type='button'
            className='btn btn-contrast btn-sm gap-1.5'
            disabled={filtered.length === 0}
            onClick={handleDownloadMarkdown}
          >
            <Download aria-hidden='true' className='h-3.5 w-3.5' />
            <span className='hidden sm:inline'>{_('Export Markdown')}</span>
          </button>
          <button
            type='button'
            className='btn btn-ghost btn-square h-9 min-h-9 w-9 shrink-0'
            title={_('Refresh')}
            aria-label={_('Refresh')}
            disabled={loading}
            onClick={() => void loadNotes()}
          >
            <RefreshCw aria-hidden='true' className={clsx('h-4 w-4', loading && 'animate-spin')} />
          </button>
        </div>

        {appService?.hasWindowBar && (
          <WindowButtons
            className='absolute end-4 top-1/2 z-30 -translate-y-1/2 sm:end-6'
            headerRef={headerRef}
            showMinimize={showWindowControls}
            showMaximize={showWindowControls}
            showClose={showWindowControls}
          />
        )}
      </header>

      <div className='flex-1 overflow-y-auto px-4 py-5 sm:px-6'>
        <div className='mx-auto max-w-5xl space-y-4 pb-8'>
          {/* Search & Filter Controls */}
          <section className='bg-base-100 eink-bordered space-y-3 rounded-xl border border-base-200 p-4'>
            <div className='flex flex-wrap items-center gap-2.5'>
              <div className='bg-base-200/70 eink-bordered flex h-9 min-w-52 flex-1 items-center gap-2 rounded-lg px-2.5'>
                <Search aria-hidden='true' className='text-base-content/55 h-4 w-4 shrink-0' />
                <input
                  type='search'
                  value={query}
                  placeholder={_('Search highlights, notes, or book titles...')}
                  aria-label={_('Search Notes')}
                  className='min-w-0 flex-1 bg-transparent text-sm outline-none'
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query && (
                  <button
                    type='button'
                    className='text-base-content/55 hover:text-base-content'
                    aria-label={_('Clear Search')}
                    onClick={() => setQuery('')}
                  >
                    <X className='h-3.5 w-3.5' />
                  </button>
                )}
              </div>

              <select
                value={bookFilter}
                aria-label={_('Filter by Book')}
                className='select select-bordered select-sm eink-bordered max-w-56 text-xs'
                onChange={(event) => setBookFilter(event.target.value)}
              >
                <option value=''>{_('All Books')}</option>
                {booksWithNotes.map((book) => (
                  <option key={book.hash} value={book.hash}>
                    {book.title} ({book.count})
                  </option>
                ))}
              </select>

              <div
                role='radiogroup'
                aria-label={_('Filter by Type')}
                className='bg-base-200/80 eink-bordered flex items-center rounded-lg p-0.5'
              >
                {(
                  [
                    { value: 'all', label: _('All') },
                    { value: 'annotation', label: _('Highlights') },
                    { value: 'bookmark', label: _('Bookmarks') },
                  ] as const
                ).map((option) => {
                  const active = kindFilter === option.value;
                  return (
                    <button
                      key={option.value}
                      type='button'
                      role='radio'
                      aria-checked={active}
                      className={clsx(
                        'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
                        active
                          ? 'bg-base-100 text-base-content eink-bordered'
                          : 'text-base-content/65 hover:text-base-content',
                      )}
                      onClick={() => setKindFilter(option.value)}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className='flex flex-wrap items-center justify-between gap-2'>
              <div className='flex flex-wrap items-center gap-1.5'>
                <button
                  type='button'
                  aria-pressed={colorFilter === 'all'}
                  className={clsx(
                    'btn btn-ghost btn-xs eink-bordered',
                    colorFilter === 'all' && 'bg-base-200 font-semibold',
                  )}
                  onClick={() => setColorFilter('all')}
                >
                  {_('All Colors')}
                </button>
                {ANNOTATION_COLORS.map((swatch) => {
                  const active = colorFilter === swatch.id;
                  return (
                    <button
                      key={swatch.id}
                      type='button'
                      aria-label={swatch.label}
                      aria-pressed={active}
                      className={clsx(
                        'eink-bordered flex h-6 w-6 items-center justify-center rounded-full transition-colors duration-150',
                        active && 'ring-2 ring-base-content/50 ring-offset-1',
                      )}
                      style={{ backgroundColor: swatch.fill }}
                      onClick={() => setColorFilter(active ? 'all' : swatch.id)}
                    >
                      {active && <Check className='h-3 w-3 text-black/80' />}
                    </button>
                  );
                })}

                <button
                  type='button'
                  aria-pressed={notesOnly}
                  className={clsx(
                    'btn btn-ghost btn-xs eink-bordered ms-1 gap-1',
                    notesOnly && 'bg-base-200 font-semibold',
                  )}
                  onClick={() => setNotesOnly((prev) => !prev)}
                >
                  <StickyNote aria-hidden='true' className='h-3.5 w-3.5' />
                  <span>{_('With Notes Only')}</span>
                </button>

                {hasFilters && (
                  <button type='button' className='btn btn-ghost btn-xs' onClick={resetFilters}>
                    {_('Reset')}
                  </button>
                )}
              </div>

              <span className='text-base-content/60 text-xs tabular-nums'>
                {_('{{notes}} item(s) across {{books}} book(s)', {
                  notes: String(filtered.length),
                  books: String(groupedByBook.length),
                })}
              </span>
            </div>
          </section>

          {hasPin && !privacyUnlocked && (
            <p className='text-base-content/60 px-1 text-xs'>
              {_('Notes from hidden books are excluded while Privacy Mode is locked.')}
            </p>
          )}
          {hasPin && privacyUnlocked && discreetMode && (
            <p className='text-base-content/60 px-1 text-xs'>
              {_(
                'Private books are temporarily hidden on this page for discreet viewing or screenshots.',
              )}
            </p>
          )}

          {/* Notes Content */}
          {loading ? (
            <div className='flex min-h-48 items-center justify-center'>
              <Spinner loading />
            </div>
          ) : groupedByBook.length === 0 ? (
            <section className='bg-base-100 eink-bordered flex flex-col items-center justify-center rounded-xl border border-base-200 px-6 py-12 text-center'>
              <div className='bg-base-200 eink-bordered mb-3 flex h-11 w-11 items-center justify-center rounded-full'>
                <Highlighter aria-hidden='true' className='text-base-content/55 h-5 w-5' />
              </div>
              <p className='text-sm font-medium'>
                {hasFilters ? _('No matching notes found') : _('No highlights or bookmarks yet')}
              </p>
              <p className='text-base-content/60 mt-1 max-w-sm text-xs leading-relaxed'>
                {hasFilters
                  ? _('Try adjusting your search query or filters.')
                  : _(
                      'Highlight passages or add bookmarks while reading and they will appear here across your entire library.',
                    )}
              </p>
              {hasFilters && (
                <button
                  type='button'
                  className='btn btn-ghost btn-sm eink-bordered mt-3'
                  onClick={resetFilters}
                >
                  {_('Clear Filters')}
                </button>
              )}
            </section>
          ) : (
            <div className='space-y-4'>
              {groupedByBook.map((group) => (
                <section
                  key={group.bookHash}
                  className='bg-base-100 eink-bordered overflow-hidden rounded-xl border border-base-200'
                >
                  <div className='border-base-200 flex items-center justify-between gap-3 border-b px-4 py-3 sm:px-5'>
                    <div className='flex min-w-0 items-center gap-3'>
                      <div className='bg-base-200 eink-bordered flex h-11 w-8 shrink-0 items-center justify-center overflow-hidden rounded'>
                        {group.coverImageUrl ? (
                          <img
                            src={group.coverImageUrl}
                            alt=''
                            className='h-full w-full object-cover'
                          />
                        ) : (
                          <BookOpen aria-hidden='true' className='text-base-content/45 h-4 w-4' />
                        )}
                      </div>
                      <div className='min-w-0'>
                        <div className='flex items-center gap-1.5'>
                          <h2 className='truncate text-sm font-semibold'>{group.bookTitle}</h2>
                          {group.isHidden && (
                            <Lock
                              aria-label={_('Hidden in Privacy Mode')}
                              className='text-base-content/55 h-3.5 w-3.5 shrink-0'
                            />
                          )}
                        </div>
                        {group.bookAuthor && (
                          <p className='text-base-content/60 truncate text-xs'>
                            {group.bookAuthor}
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type='button'
                      className='btn btn-ghost btn-xs eink-bordered shrink-0'
                      onClick={() => handleOpenBook(group.bookHash)}
                    >
                      {_('Open Book')}
                    </button>
                  </div>

                  <div className='divide-base-200 divide-y'>
                    {group.notes.map((item) => {
                      const itemKey = `${item.bookHash}:${item.id}`;
                      const isCopied = copiedId === itemKey;
                      const isDeleting = deletingKey === itemKey;
                      return (
                        <article
                          key={itemKey}
                          className='flex items-start justify-between gap-3 px-4 py-3 sm:px-5'
                        >
                          <div
                            className='min-w-0 flex-1 border-s-4 ps-3'
                            style={{
                              borderColor:
                                item.kind === 'annotation'
                                  ? getAnnotationSwatch(item.color).border
                                  : 'var(--fallback-bc, oklch(var(--bc) / 0.35))',
                            }}
                          >
                            <div className='text-base-content/55 mb-1 flex items-center gap-2 text-[11px]'>
                              {item.kind === 'bookmark' ? (
                                <span className='inline-flex items-center gap-1 font-medium'>
                                  <Bookmark aria-hidden='true' className='h-3 w-3' />
                                  {item.label || _('Bookmark')}
                                </span>
                              ) : (
                                <span className='inline-flex items-center gap-1 font-medium'>
                                  <Highlighter aria-hidden='true' className='h-3 w-3' />
                                  {_('Highlight')}
                                </span>
                              )}
                              {item.updatedAt > 0 && (
                                <span className='tabular-nums'>
                                  {new Date(item.updatedAt).toISOString().slice(0, 10)}
                                </span>
                              )}
                            </div>

                            {item.text && (
                              <blockquote className='text-sm leading-relaxed whitespace-pre-wrap'>
                                {item.text}
                              </blockquote>
                            )}
                            {item.note.trim() && (
                              <p className='bg-base-200/50 eink-bordered text-base-content/85 mt-2 rounded-md px-2.5 py-1.5 text-xs leading-relaxed whitespace-pre-wrap'>
                                {item.note}
                              </p>
                            )}
                          </div>

                          <div className='flex shrink-0 items-center gap-1'>
                            <button
                              type='button'
                              className='btn btn-ghost btn-square h-8 min-h-8 w-8'
                              title={_('Copy')}
                              aria-label={_('Copy')}
                              onClick={() => void handleCopyQuote(item)}
                            >
                              {isCopied ? (
                                <Check className='h-3.5 w-3.5' />
                              ) : (
                                <Copy className='h-3.5 w-3.5' />
                              )}
                            </button>
                            <button
                              type='button'
                              className='btn btn-ghost btn-square text-error h-8 min-h-8 w-8'
                              title={_('Delete')}
                              aria-label={_('Delete')}
                              disabled={isDeleting}
                              onClick={() => void handleDeleteNote(item)}
                            >
                              <Trash2 className='h-3.5 w-3.5' />
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>

      <Toast />
    </main>
  );
}
