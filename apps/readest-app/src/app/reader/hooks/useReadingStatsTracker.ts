import { useEffect, useRef } from 'react';

import { useAuth } from '@/context/AuthContext';
import {
  releaseReadingTimerLease,
  tryAcquireReadingTimerLease,
} from '@/services/readingStatsService';
import { useBookDataStore } from '@/store/bookDataStore';
import { useBookProgress } from '@/store/readerProgressStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import type { BookProgress } from '@/types/book';

const IDLE_THRESHOLD_MS = 120_000;
const TICK_INTERVAL_MS = 5_000;
const FLUSH_THRESHOLD_SECONDS = 30;
const CLOUD_SYNC_MIN_INTERVAL_MS = 60_000;

const computeProgressFraction = (progress: BookProgress | null | undefined): number | undefined => {
  if (!progress) return undefined;
  if (progress.pageinfo && progress.pageinfo.total > 0) {
    return Math.min(1, Math.max(0, progress.pageinfo.current / progress.pageinfo.total));
  }
  if (progress.section && progress.section.total > 0) {
    return Math.min(1, Math.max(0, (progress.section.current + 1) / progress.section.total));
  }
  return undefined;
};

/**
 * Tracks active reading duration, session counts, page turns, and reading progress
 * for an open book, flushing encrypted daily buckets to readingStatsStore and the backend.
 */
export const useReadingStatsTracker = (bookKey: string) => {
  const { user } = useAuth();
  const progress = useBookProgress(bookKey);

  const userLoggedInRef = useRef(Boolean(user));
  userLoggedInRef.current = Boolean(user);

  const bookHash = bookKey.split('-')[0]?.toLowerCase() ?? '';
  const tabIdRef = useRef<string>(
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  );
  const stateRef = useRef({
    lastTickAt: Date.now(),
    lastActiveAt: Date.now(),
    lastCloudSyncAt: 0,
    pendingSeconds: 0,
    pendingPageTurns: 0,
    sessionRecorded: false,
    lastLocation: null as string | null,
    latestProgress: undefined as number | undefined,
  });

  // Track page/location transitions as reading activity + page turns.
  useEffect(() => {
    const location = progress?.location ?? null;
    const fraction = computeProgressFraction(progress);
    if (fraction !== undefined) {
      stateRef.current.latestProgress = fraction;
    }
    if (!location) return;
    if (stateRef.current.lastLocation === null) {
      stateRef.current.lastLocation = location;
      return;
    }
    if (location !== stateRef.current.lastLocation) {
      stateRef.current.lastLocation = location;
      stateRef.current.lastActiveAt = Date.now();
      stateRef.current.pendingPageTurns += 1;
    }
  }, [progress]);

  useEffect(() => {
    if (!bookHash) return;

    const tracker = stateRef.current;
    tracker.lastTickAt = Date.now();
    tracker.lastActiveAt = Date.now();
    tracker.pendingSeconds = 0;
    tracker.pendingPageTurns = 0;
    tracker.sessionRecorded = false;
    tracker.lastLocation = null;

    const markActive = () => {
      tracker.lastActiveAt = Date.now();
    };

    const tabId = tabIdRef.current;

    const accumulateElapsed = () => {
      const now = Date.now();
      const elapsedMs = now - tracker.lastTickAt;
      tracker.lastTickAt = now;
      const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
      if (isVisible && elapsedMs > 0 && now - tracker.lastActiveAt <= IDLE_THRESHOLD_MS) {
        if (!tryAcquireReadingTimerLease(bookHash, tabId, now)) {
          return;
        }
        // Clamp any single tick to avoid huge jumps after OS sleep/hibernate.
        const clampedSeconds = Math.min(elapsedMs / 1000, (TICK_INTERVAL_MS * 3) / 1000);
        tracker.pendingSeconds += clampedSeconds;
      }
    };

    const flush = (syncNow: boolean) => {
      accumulateElapsed();
      const wholeSeconds = Math.floor(tracker.pendingSeconds);
      const turns = tracker.pendingPageTurns;
      if (wholeSeconds <= 0 && turns <= 0) return;

      tracker.pendingSeconds -= wholeSeconds;
      tracker.pendingPageTurns = 0;
      const isNewSession = !tracker.sessionRecorded;
      if (wholeSeconds > 0 || turns > 0) {
        tracker.sessionRecorded = true;
      }

      const bookData = useBookDataStore.getState().getBookData(bookKey);
      const book = bookData?.book;
      const fallbackProgress =
        book?.progress && book.progress[1] > 0 ? book.progress[0] / book.progress[1] : undefined;

      void useReadingStatsStore
        .getState()
        .recordReadingDelta({
          bookHash,
          deltaSeconds: wholeSeconds,
          pageTurns: turns,
          progress: tracker.latestProgress ?? fallbackProgress,
          bookTitle: book?.title,
          bookAuthor: book?.author,
          isNewSession,
        })
        .then(() => {
          const now = Date.now();
          if (
            userLoggedInRef.current &&
            (syncNow || now - tracker.lastCloudSyncAt >= CLOUD_SYNC_MIN_INTERVAL_MS)
          ) {
            tracker.lastCloudSyncAt = now;
            void useReadingStatsStore.getState().syncWithCloud();
          }
        });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flush(true);
        releaseReadingTimerLease(bookHash, tabId);
      } else {
        tracker.lastTickAt = Date.now();
        tracker.lastActiveAt = Date.now();
        tryAcquireReadingTimerLease(bookHash, tabId);
      }
    };

    const handlePageHide = () => {
      flush(true);
      releaseReadingTimerLease(bookHash, tabId);
    };

    tryAcquireReadingTimerLease(bookHash, tabId);

    const interval = setInterval(() => {
      accumulateElapsed();
      if (tracker.pendingSeconds >= FLUSH_THRESHOLD_SECONDS) {
        flush(false);
      }
    }, TICK_INTERVAL_MS);

    window.addEventListener('pointerdown', markActive, { passive: true });
    window.addEventListener('keydown', markActive, { passive: true });
    window.addEventListener('wheel', markActive, { passive: true });
    window.addEventListener('touchstart', markActive, { passive: true });
    window.addEventListener('focus', markActive);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      clearInterval(interval);
      window.removeEventListener('pointerdown', markActive);
      window.removeEventListener('keydown', markActive);
      window.removeEventListener('wheel', markActive);
      window.removeEventListener('touchstart', markActive);
      window.removeEventListener('focus', markActive);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      flush(true);
      releaseReadingTimerLease(bookHash, tabId);
    };
  }, [bookKey, bookHash]);
};
