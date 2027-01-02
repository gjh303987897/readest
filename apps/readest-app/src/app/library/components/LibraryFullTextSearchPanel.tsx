'use client';

import clsx from 'clsx';
import {
  BookOpen,
  CaseSensitive,
  ChevronDown,
  FileSearch,
  Loader2,
  Lock,
  RefreshCw,
  Square,
} from 'lucide-react';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from '@/hooks/useTranslation';
import {
  createLibrarySearchSession,
  type LibrarySearchSession,
  resolveSearchResultCfi,
  searchLibraryBooks,
} from '@/services/librarySearchService';
import { isBookHiddenInPrivacy } from '@/services/vaultLocal';
import { usePrivacyStore } from '@/store/privacyStore';
import type {
  Book,
  LibrarySearchConfig,
  LibrarySearchMatch,
  LibrarySearchSectionResult,
  SearchExcerpt,
  SearchMode,
} from '@/types/book';
import type { AppService } from '@/types/system';
import { formatAuthors } from '@/utils/book';
import { isCJKStr } from '@/utils/lang';

export interface LibraryFullTextSearchPanelProps {
  query: string;
  books: Book[];
  appService: AppService | null;
  metadataMatchCount: number;
  onBackToLibraryResults: () => void;
  onOpenMatch: (book: Book, cfi: string | null) => void;
}

interface BookFullTextGroup {
  book: Book;
  sections: LibrarySearchSectionResult[];
  matchCount: number;
  truncated?: boolean;
}

const PRE_DISPLAY_LIMIT = 28;

const clipPreExcerpt = (pre: string): string => {
  const points = Array.from(pre);
  return points.length > PRE_DISPLAY_LIMIT ? `…${points.slice(-PRE_DISPLAY_LIMIT).join('')}` : pre;
};

const HighlightedExcerpt: React.FC<{ excerpt: SearchExcerpt }> = ({ excerpt }) => {
  if (excerpt.segments && excerpt.segments.length > 0) {
    return (
      <>
        <span>{clipPreExcerpt(excerpt.pre)}</span>
        {excerpt.segments.map((seg, idx) =>
          seg.emphasized ? (
            <mark
              key={idx}
              className='bg-warning/35 text-base-content rounded px-0.5 font-medium'
            >
              {seg.text}
            </mark>
          ) : (
            <span key={idx}>{seg.text}</span>
          ),
        )}
        <span>{excerpt.post}</span>
      </>
    );
  }
  return (
    <>
      <span>{clipPreExcerpt(excerpt.pre)}</span>
      <mark className='bg-warning/35 text-base-content rounded px-0.5 font-medium'>
        {excerpt.match}
      </mark>
      <span>{excerpt.post}</span>
    </>
  );
};

const meetsMinQueryLength = (term: string, mode: SearchMode): boolean => {
  if (!term) return false;
  if (mode === 'regex' || isCJKStr(term)) return term.length >= 1;
  return term.length >= 2;
};

export const LibraryFullTextSearchPanel: React.FC<LibraryFullTextSearchPanelProps> = ({
  query,
  books,
  appService,
  metadataMatchCount,
  onBackToLibraryResults,
  onOpenMatch,
}) => {
  const _ = useTranslation();
  const isPrivacyUnlocked = usePrivacyStore((s) => s.isUnlocked);

  const [mode, setMode] = useState<SearchMode>('contains');
  const [matchCase, setMatchCase] = useState(false);
  const [status, setStatus] = useState<'idle' | 'searching' | 'completed' | 'aborted'>('idle');
  const [progressFraction, setProgressFraction] = useState(0);
  const [currentBookIndex, setCurrentBookIndex] = useState(0);
  const [searchedBooksCount, setSearchedBooksCount] = useState(0);
  const [skippedBooksCount, setSkippedBooksCount] = useState(0);
  const [totalMatches, setTotalMatches] = useState(0);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [groups, setGroups] = useState<BookFullTextGroup[]>([]);
  const [collapsedHashes, setCollapsedHashes] = useState<Record<string, boolean>>({});
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [runNonce, setRunNonce] = useState(0);

  const sessionRef = useRef<LibrarySearchSession | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const booksRef = useRef<Book[]>(books);
  booksRef.current = books;

  const trimmedQuery = query.trim();
  const validQuery = meetsMinQueryLength(trimmedQuery, mode);
  const booksSignature = useMemo(
    () => books.map((book) => `${book.hash}:${book.updatedAt}`).join('|'),
    [books],
  );

  // Immediately abort and scrub any hidden-book search state if Privacy Mode locks.
  useEffect(() => {
    if (!isPrivacyUnlocked) {
      abortRef.current?.abort();
      void sessionRef.current?.close();
      sessionRef.current = null;
      setGroups((prev) => prev.filter((group) => !isBookHiddenInPrivacy(group.book.hash)));
    }
  }, [isPrivacyUnlocked]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      void sessionRef.current?.close();
      sessionRef.current = null;
    },
    [],
  );

  const stopSearch = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus('aborted');
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;

    if (!appService || !validQuery || booksRef.current.length === 0) {
      setStatus('idle');
      setGroups([]);
      setTotalMatches(0);
      setProgressFraction(0);
      setCurrentBookIndex(0);
      setSearchedBooksCount(0);
      setSkippedBooksCount(0);
      setSearchError(null);
      return;
    }

    const timer = setTimeout(() => {
      const controller = new AbortController();
      abortRef.current = controller;
      const session = (sessionRef.current ??= createLibrarySearchSession(appService));
      const targetBooks = booksRef.current;

      const config: Partial<LibrarySearchConfig> = {
        mode,
        scope: 'book',
        matchCase,
        matchDiacritics: false,
        matchWholeWords: mode === 'whole-words',
      };

      setStatus('searching');
      setGroups([]);
      setTotalMatches(0);
      setProgressFraction(0);
      setCurrentBookIndex(0);
      setSearchedBooksCount(0);
      setSkippedBooksCount(0);
      setSearchError(null);

      void (async () => {
        const groupMap = new Map<string, BookFullTextGroup>();
        let runningMatches = 0;
        let runningSkipped = 0;
        let runningSearched = 0;

        try {
          for await (const event of searchLibraryBooks(appService, targetBooks, trimmedQuery, {
            config,
            session,
            signal: controller.signal,
          })) {
            if (controller.signal.aborted) return;

            if (event.type === 'book-started') {
              setCurrentBookIndex(event.bookIndex + 1);
            } else if (event.type === 'progress') {
              setProgressFraction(event.progress);
            } else if (event.type === 'result') {
              runningMatches += event.result.subitems.length;
              const existing = groupMap.get(event.book.hash);
              if (existing) {
                existing.sections = [...existing.sections, event.result];
                existing.matchCount += event.result.subitems.length;
              } else {
                groupMap.set(event.book.hash, {
                  book: event.book,
                  sections: [event.result],
                  matchCount: event.result.subitems.length,
                });
              }
              setTotalMatches(runningMatches);
              setGroups([...groupMap.values()]);
            } else if (event.type === 'book-completed') {
              runningSearched += 1;
              setSearchedBooksCount(runningSearched);
              if (event.truncated) {
                const existing = groupMap.get(event.book.hash);
                if (existing) {
                  existing.truncated = true;
                  setGroups([...groupMap.values()]);
                }
              }
            } else if (event.type === 'book-skipped') {
              runningSkipped += 1;
              setSkippedBooksCount(runningSkipped);
            } else if (event.type === 'completed') {
              setSearchedBooksCount(event.searchedBooks);
              setSkippedBooksCount(event.skippedBooks);
              setTotalMatches(event.matchCount);
              setProgressFraction(1);
              setStatus('completed');
            }
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          setSearchError(error instanceof Error ? error.message : String(error));
          setStatus('completed');
        }
      })();
    }, 240);

    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [appService, booksSignature, matchCase, mode, runNonce, trimmedQuery, validQuery]);

  const handleSelectMatch = async (book: Book, match: LibrarySearchMatch, rowKey: string) => {
    if (!appService || openingKey) return;
    setOpeningKey(rowKey);
    try {
      const session = (sessionRef.current ??= createLibrarySearchSession(appService));
      const cfi = await resolveSearchResultCfi(session, book, match.locator).catch(() => null);
      onOpenMatch(book, cfi);
    } finally {
      setOpeningKey(null);
    }
  };

  const toggleBookCollapse = (hash: string) => {
    setCollapsedHashes((prev) => ({ ...prev, [hash]: !prev[hash] }));
  };

  return (
    <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
      {/* Controls & Progress Header */}
      <div className='bg-base-100 border-base-200 shrink-0 border-b px-4 py-2.5 sm:px-6'>
        <div className='mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2.5'>
          <div
            role='tablist'
            aria-label={_('Search Scope')}
            className='bg-base-200/80 eink-bordered inline-flex items-center rounded-lg p-0.5'
          >
            <button
              type='button'
              role='tab'
              aria-selected={false}
              className='text-base-content/70 hover:text-base-content rounded-md px-2.5 py-1 text-xs font-medium transition-colors'
              onClick={onBackToLibraryResults}
            >
              {_('Titles & Metadata ({{count}})', { count: String(metadataMatchCount) })}
            </button>
            <button
              type='button'
              role='tab'
              aria-selected={true}
              className='bg-base-100 text-base-content eink-bordered inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium'
            >
              <FileSearch aria-hidden='true' className='h-3.5 w-3.5' />
              <span>{_('Full-Text Search')}</span>
            </button>
          </div>

          <div className='flex flex-wrap items-center gap-2'>
            <select
              aria-label={_('Match Mode')}
              value={mode}
              onChange={(event) => setMode(event.target.value as SearchMode)}
              className='select select-bordered select-xs bg-base-100 eink-bordered h-8 min-h-8 text-xs'
            >
              <option value='contains'>{_('Contains')}</option>
              <option value='whole-words'>{_('Whole Words')}</option>
              <option value='fuzzy'>{_('Fuzzy')}</option>
              <option value='regex'>{_('Regular Expression')}</option>
            </select>

            <button
              type='button'
              aria-pressed={matchCase}
              title={_('Match Case')}
              aria-label={_('Match Case')}
              onClick={() => setMatchCase((prev) => !prev)}
              className={clsx(
                'btn btn-ghost btn-xs eink-bordered h-8 min-h-8 gap-1 px-2.5',
                matchCase && 'bg-base-200 text-base-content font-semibold',
              )}
            >
              <CaseSensitive aria-hidden='true' className='h-4 w-4' />
              <span className='hidden sm:inline'>{_('Match Case')}</span>
            </button>

            {status === 'searching' ? (
              <button
                type='button'
                onClick={stopSearch}
                className='btn btn-ghost btn-xs text-error eink-bordered h-8 min-h-8 gap-1 px-2.5'
              >
                <Square aria-hidden='true' className='h-3 w-3 fill-current' />
                <span>{_('Stop')}</span>
              </button>
            ) : (
              <button
                type='button'
                disabled={!validQuery || books.length === 0}
                title={_('Search Again')}
                aria-label={_('Search Again')}
                onClick={() => setRunNonce((n) => n + 1)}
                className='btn btn-ghost btn-square btn-xs eink-bordered h-8 min-h-8 w-8'
              >
                <RefreshCw aria-hidden='true' className='h-3.5 w-3.5' />
              </button>
            )}
          </div>
        </div>

        {/* Live Status & Progress Bar */}
        {validQuery && books.length > 0 && (
          <div className='mx-auto mt-2 max-w-5xl'>
            <div className='text-base-content/65 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums'>
              <span>
                {status === 'searching'
                  ? _('Searching book {{current}} of {{total}} · {{matches}} match(es)', {
                      current: String(Math.max(1, currentBookIndex)),
                      total: String(books.length),
                      matches: String(totalMatches),
                    })
                  : _('Found {{matches}} match(es) in {{books}} book(s)', {
                      matches: String(totalMatches),
                      books: String(groups.length),
                    })}
              </span>
              {(skippedBooksCount > 0 || searchedBooksCount > 0) && (
                <span className='text-base-content/55'>
                  {skippedBooksCount > 0
                    ? _('{{searched}} searched · {{skipped}} not downloaded', {
                        searched: String(searchedBooksCount),
                        skipped: String(skippedBooksCount),
                      })
                    : _('{{count}} book(s) scanned', { count: String(searchedBooksCount) })}
                </span>
              )}
            </div>
            {status === 'searching' && (
              <div className='bg-base-200 mt-1.5 h-1 w-full overflow-hidden rounded-full'>
                <div
                  className='bg-base-content/75 h-full rounded-full transition-[width] duration-150'
                  style={{ width: `${Math.max(4, Math.round(progressFraction * 100))}%` }}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Results Body */}
      <div className='flex-1 overflow-y-auto px-4 py-4 sm:px-6'>
        <div className='mx-auto max-w-5xl space-y-3 pb-8'>
          {!validQuery ? (
            <div className='text-base-content/60 py-14 text-center text-sm'>
              {_('Enter at least 2 characters to search book contents.')}
            </div>
          ) : searchError ? (
            <div role='alert' className='text-error py-10 text-center text-sm'>
              {searchError}
            </div>
          ) : groups.length === 0 && status !== 'searching' ? (
            <div className='text-base-content/60 flex flex-col items-center justify-center gap-2 py-14 text-center text-sm'>
              <FileSearch aria-hidden='true' className='h-9 w-9 opacity-35' />
              <p>{_('No matching passages found in downloaded books.')}</p>
            </div>
          ) : (
            groups.map((group) => {
              const isCollapsed = Boolean(collapsedHashes[group.book.hash]);
              const isHidden = isBookHiddenInPrivacy(group.book.hash);
              const authorText = formatAuthors(group.book.author, group.book.primaryLanguage);
              return (
                <section
                  key={group.book.hash}
                  className='bg-base-100 eink-bordered overflow-hidden rounded-xl border border-base-200'
                >
                  <button
                    type='button'
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleBookCollapse(group.book.hash)}
                    className='hover:bg-base-200/45 flex w-full items-center gap-3 px-4 py-3 text-start transition-colors'
                  >
                    <div className='bg-base-200 eink-bordered flex h-12 w-9 shrink-0 items-center justify-center overflow-hidden rounded'>
                      {group.book.coverImageUrl ? (
                        <img
                          src={group.book.coverImageUrl}
                          alt=''
                          className='h-full w-full object-cover'
                        />
                      ) : (
                        <BookOpen aria-hidden='true' className='text-base-content/45 h-4 w-4' />
                      )}
                    </div>
                    <div className='min-w-0 flex-1'>
                      <div className='flex items-center gap-1.5'>
                        <h2 className='truncate text-sm font-semibold'>{group.book.title}</h2>
                        {isHidden && (
                          <Lock
                            aria-label={_('Hidden in Privacy Mode')}
                            className='text-base-content/55 h-3.5 w-3.5 shrink-0'
                          />
                        )}
                      </div>
                      {authorText && (
                        <p className='text-base-content/60 truncate text-xs'>{authorText}</p>
                      )}
                    </div>
                    <span className='bg-base-200/80 eink-bordered shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium tabular-nums'>
                      {group.truncated
                        ? _('{{count}}+ matches', { count: String(group.matchCount) })
                        : _('{{count}} match(es)', { count: String(group.matchCount) })}
                    </span>
                    <ChevronDown
                      aria-hidden='true'
                      className={clsx(
                        'text-base-content/55 h-4 w-4 shrink-0 transition-transform duration-150',
                        isCollapsed && '-rotate-90',
                      )}
                    />
                  </button>

                  {!isCollapsed && (
                    <div className='border-base-200 divide-base-200 divide-y border-t'>
                      {group.sections.map((section) => (
                        <div key={section.index} className='px-4 py-2.5'>
                          <div className='text-base-content/60 mb-1.5 text-xs font-medium'>
                            {section.label ||
                              _('Section {{num}}', { num: String(section.index + 1) })}
                          </div>
                          <div className='space-y-1.5'>
                            {section.subitems.map((match, matchIdx) => {
                              const rowKey = `${group.book.hash}:${section.index}:${match.locator.start}:${matchIdx}`;
                              const isOpening = openingKey === rowKey;
                              return (
                                <button
                                  key={rowKey}
                                  type='button'
                                  disabled={Boolean(openingKey)}
                                  onClick={() => void handleSelectMatch(group.book, match, rowKey)}
                                  className='hover:bg-base-200/60 focus-visible:ring-base-content/20 flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-start text-sm leading-relaxed transition-colors focus-visible:outline-none focus-visible:ring-2'
                                >
                                  <span className='line-clamp-3 min-w-0 flex-1'>
                                    <HighlightedExcerpt excerpt={match.excerpt} />
                                  </span>
                                  {isOpening && (
                                    <Loader2
                                      aria-hidden='true'
                                      className='text-base-content/60 mt-0.5 h-4 w-4 shrink-0 animate-spin'
                                    />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};

export default LibraryFullTextSearchPanel;
