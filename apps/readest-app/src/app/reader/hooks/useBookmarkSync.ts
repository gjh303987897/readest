import { useCallback, useEffect, useRef } from 'react';

import { useAuth } from '@/context/AuthContext';
import { useEnv } from '@/context/EnvContext';
import { useSyncContext } from '@/context/SyncContext';
import { useBookDataStore } from '@/store/bookDataStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { BookBookmark, BookNote } from '@/types/book';
import type { DBBookNote } from '@/types/records';
import { mergeAnnotations } from '@/utils/annotation';
import { mergeBookmarks } from '@/utils/bookmark';
import { debounce } from '@/utils/debounce';
import { eventDispatcher } from '@/utils/event';
import {
  transformBookmarkToBookNote,
  transformBookNoteFromDB,
  transformBookNoteToAnnotation,
  transformBookNoteToBookmark,
} from '@/utils/transform';

const EMPTY_BOOKMARKS: BookBookmark[] = [];
const EMPTY_ANNOTATIONS: BookNote[] = [];
const PULL_RETRY_DELAYS_MS = [1500, 4000, 10000];
const PUSH_DEBOUNCE_MS = 1000;

const sameList = (left: unknown[], right: unknown[]) =>
  JSON.stringify(left) === JSON.stringify(right);

export const useBookmarkSync = (bookKey: string) => {
  const { user: authenticatedUser } = useAuth();
  const { envConfig } = useEnv();
  const { syncClient } = useSyncContext();
  const settings = useSettingsStore((state) => state.settings);
  const bookId = bookKey.split('-')[0]!;
  const cacheOnly = useBookDataStore((state) => state.booksData[bookId]?.book?.cacheOnly);
  const user = cacheOnly ? null : authenticatedUser;
  const storedBookmarks = useBookDataStore(
    (state) => state.booksData[bookId]?.config?.bookmarks ?? EMPTY_BOOKMARKS,
  );
  const storedAnnotations = useBookDataStore(
    (state) => state.booksData[bookId]?.config?.annotations ?? EMPTY_ANNOTATIONS,
  );
  const getBookData = useBookDataStore((state) => state.getBookData);
  const getConfig = useBookDataStore((state) => state.getConfig);
  const setConfig = useBookDataStore((state) => state.setConfig);
  const saveConfig = useBookDataStore((state) => state.saveConfig);
  const pullReady = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const persistNotes = useCallback(
    async (incomingBookmarks: BookBookmark[], incomingAnnotations: BookNote[]) => {
      const config = getConfig(bookKey);
      if (!config) return;
      const currentBookmarks = config.bookmarks ?? EMPTY_BOOKMARKS;
      const currentAnnotations = config.annotations ?? EMPTY_ANNOTATIONS;
      const mergedBookmarks = mergeBookmarks(currentBookmarks, incomingBookmarks);
      const mergedAnnotations = mergeAnnotations(currentAnnotations, incomingAnnotations);
      const bookmarksChanged = !sameList(currentBookmarks, mergedBookmarks);
      const annotationsChanged = !sameList(currentAnnotations, mergedAnnotations);
      if (!bookmarksChanged && !annotationsChanged) return;

      const patch: Partial<typeof config> = {};
      if (bookmarksChanged) patch.bookmarks = mergedBookmarks;
      if (annotationsChanged) patch.annotations = mergedAnnotations;

      setConfig(bookKey, patch);
      await saveConfig(envConfig, bookKey, { ...config, ...patch }, settings);
    },
    [bookKey, envConfig, getConfig, saveConfig, setConfig, settings],
  );

  const unpackRemoteNotes = useCallback((records: unknown[] | null) => {
    if (!records) return { bookmarks: EMPTY_BOOKMARKS, annotations: EMPTY_ANNOTATIONS };
    const notes = records.map((record) => transformBookNoteFromDB(record as DBBookNote));
    return {
      bookmarks: notes
        .map(transformBookNoteToBookmark)
        .filter((bookmark): bookmark is BookBookmark => bookmark !== null),
      annotations: notes
        .map(transformBookNoteToAnnotation)
        .filter((annotation): annotation is BookNote => annotation !== null),
    };
  }, []);

  const pushLatestNotes = useCallback(async () => {
    const book = getBookData(bookKey)?.book;
    const config = getConfig(bookKey);
    if (!user || !book || book.cacheOnly || !config) return;

    const bookmarks = config.bookmarks ?? EMPTY_BOOKMARKS;
    const annotations = config.annotations ?? EMPTY_ANNOTATIONS;
    const response = await syncClient.pushChanges({
      notes: [
        ...bookmarks.map((bookmark) =>
          transformBookmarkToBookNote(bookmark, book.hash, book.metaHash),
        ),
        ...annotations.map((annotation) => ({
          ...annotation,
          bookHash: book.hash,
          metaHash: annotation.metaHash ?? book.metaHash,
          type: 'annotation' as const,
        })),
      ],
    });
    const unpacked = unpackRemoteNotes(response.notes);
    await persistNotes(unpacked.bookmarks, unpacked.annotations);
  }, [bookKey, getBookData, getConfig, persistNotes, syncClient, unpackRemoteNotes, user]);

  const pushLatestNotesSafely = useCallback(async () => {
    try {
      await pushLatestNotes();
    } catch (error) {
      console.warn('Failed to push notes', error);
    }
  }, [pushLatestNotes]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const schedulePush = useCallback(debounce(pushLatestNotesSafely, PUSH_DEBOUNCE_MS), [
    pushLatestNotesSafely,
  ]);

  const pullAndReconcile = useCallback(async () => {
    const book = getBookData(bookKey)?.book;
    if (book?.cacheOnly) return true;
    if (!user || !book) return false;

    const response = await syncClient.pullChanges(0, 'notes', book.hash, book.metaHash);
    const unpacked = unpackRemoteNotes(response.notes);
    await persistNotes(unpacked.bookmarks, unpacked.annotations);
    pullReady.current = true;
    await pushLatestNotesSafely();
    return true;
  }, [
    bookKey,
    getBookData,
    persistNotes,
    pushLatestNotesSafely,
    syncClient,
    unpackRemoteNotes,
    user,
  ]);

  useEffect(() => {
    pullReady.current = false;
    let cancelled = false;

    const run = async (attempt: number) => {
      try {
        if (await pullAndReconcile()) return;
      } catch (error) {
        console.warn('Failed to synchronize bookmarks', error);
      }
      if (cancelled) return;
      const delay = PULL_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        // Server-side LWW still protects newer remote rows if the initial pull
        // cannot complete. Release local pushes so offline edits are not lost.
        pullReady.current = true;
        schedulePush();
        return;
      }
      retryTimer.current = setTimeout(() => run(attempt + 1), delay);
    };

    if (user) run(0);
    return () => {
      cancelled = true;
      if (retryTimer.current) clearTimeout(retryTimer.current);
      retryTimer.current = null;
    };
  }, [bookKey, pullAndReconcile, schedulePush, user]);

  useEffect(() => {
    if (user && pullReady.current) schedulePush();
  }, [schedulePush, storedAnnotations, storedBookmarks, user]);

  useEffect(() => {
    const handleManualSync = (event: CustomEvent) => {
      if (event.detail.bookKey !== bookKey || !user) return;
      schedulePush.flush();
      pullAndReconcile().catch((error) => {
        console.warn('Failed to synchronize bookmarks', error);
      });
    };
    eventDispatcher.on('sync-book-progress', handleManualSync);
    return () => {
      eventDispatcher.off('sync-book-progress', handleManualSync);
      schedulePush.flush();
    };
  }, [bookKey, pullAndReconcile, schedulePush, user]);
};
