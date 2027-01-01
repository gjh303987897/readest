import {
  decryptVaultJson,
  deriveReadingStatCloudId,
  encryptVaultJson,
} from '@/services/vaultCrypto';
import { getUnlockedVaultKey, isBookHiddenInPrivacy } from '@/services/vaultLocal';
import { getUnlockedSyncKey, resolveCloudKeyForBook } from '@/services/vaultSync';
import type { Book } from '@/types/book';
import type {
  BookReadingRanking,
  DailyReadingPoint,
  EncryptedReadingStatWire,
  HeatmapDayPoint,
  ReadingStatBucket,
  ReadingStatsRange,
  ReadingStatsSummary,
} from '@/types/readingStats';

const DEVICE_ID_STORAGE_KEY = 'readest-stats-device-id-v1';
const PUBLIC_STATS_STORAGE_KEY = 'readest-reading-stats-v1';
const VAULT_STATS_STORAGE_KEY = 'readest-vault-reading-stats-v1';
const PENDING_STATS_STORAGE_KEY = 'readest-reading-stats-pending-v1';
const PENDING_TOMBSTONES_STORAGE_KEY = 'readest-reading-stats-tombstones-v1';
const TIMER_LEASE_PREFIX = 'readest-stats-timer-lease-v1:';
const DEFAULT_TIMER_LEASE_TTL_MS = 15_000;

const LOCAL_VAULT_STATS_SCOPE = 'local-reading-stats';
const LOCAL_VAULT_STATS_RECORD_ID = 'vault-stats-v1';

const pad2 = (n: number): string => String(n).padStart(2, '0');

export const formatLocalDateKey = (date = new Date()): string =>
  `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

export const parseLocalDateKey = (dateKey: string): Date => {
  const [y, m, d] = dateKey.split('-').map((part) => Number.parseInt(part, 10));
  return new Date(y || 1970, (m || 1) - 1, d || 1);
};

export const shiftLocalDateKey = (dateKey: string, deltaDays: number): string => {
  const dt = parseLocalDateKey(dateKey);
  dt.setDate(dt.getDate() + deltaDays);
  return formatLocalDateKey(dt);
};

export const makeReadingStatBucketId = (
  deviceId: string,
  bookHash: string,
  dateKey: string,
): string => `${deviceId}:${bookHash.toLowerCase()}:${dateKey}`;

export const readStatsDeviceId = (): string => {
  if (typeof localStorage === 'undefined') return '';
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    return existing && /^[0-9a-f]{16}$/.test(existing) ? existing : '';
  } catch {
    return '';
  }
};

export const getOrCreateStatsDeviceId = (): string => {
  if (typeof localStorage === 'undefined') return '0000000000000000';
  const existing = readStatsDeviceId();
  if (existing) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
  } catch {
    // Ignore storage quota errors; keep ephemeral ID in memory.
  }
  return generated;
};

const isValidReadingStatBucket = (value: unknown): value is ReadingStatBucket => {
  if (!value || typeof value !== 'object') return false;
  const b = value as Partial<ReadingStatBucket>;
  return (
    typeof b.id === 'string' &&
    b.id.length > 0 &&
    typeof b.deviceId === 'string' &&
    typeof b.bookHash === 'string' &&
    b.bookHash.length > 0 &&
    typeof b.date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(b.date) &&
    typeof b.durationSeconds === 'number' &&
    Number.isFinite(b.durationSeconds) &&
    b.durationSeconds >= 0 &&
    typeof b.updatedAt === 'number'
  );
};

export const isReadingStatBucketVisible = (bucket: ReadingStatBucket): boolean => {
  if (bucket.deletedAt || bucket.durationSeconds <= 0) return false;
  if (isBookHiddenInPrivacy(bucket.bookHash) && !getUnlockedVaultKey()) return false;
  return true;
};

export const loadPublicLocalBuckets = (): ReadingStatBucket[] => {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(PUBLIC_STATS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const vaultUnlocked = Boolean(getUnlockedVaultKey());
    return parsed.filter(
      (item): item is ReadingStatBucket =>
        isValidReadingStatBucket(item) &&
        !item.deletedAt &&
        (vaultUnlocked || !isBookHiddenInPrivacy(item.bookHash)),
    );
  } catch {
    return [];
  }
};

export const savePublicLocalBuckets = (buckets: ReadingStatBucket[]): void => {
  if (typeof localStorage === 'undefined') return;
  const publicOnly = buckets.filter((b) => !b.deletedAt && !isBookHiddenInPrivacy(b.bookHash));
  localStorage.setItem(PUBLIC_STATS_STORAGE_KEY, JSON.stringify(publicOnly));
};

export const loadVaultLocalBuckets = async (vaultKey: string): Promise<ReadingStatBucket[]> => {
  if (typeof localStorage === 'undefined' || !vaultKey) return [];
  try {
    const raw = localStorage.getItem(VAULT_STATS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = await decryptVaultJson<unknown>(
      vaultKey,
      LOCAL_VAULT_STATS_SCOPE,
      'reading-stat',
      LOCAL_VAULT_STATS_RECORD_ID,
      raw,
    );
    return Array.isArray(parsed) ? parsed.filter(isValidReadingStatBucket) : [];
  } catch {
    return [];
  }
};

export const saveVaultLocalBuckets = async (
  vaultKey: string,
  buckets: ReadingStatBucket[],
): Promise<void> => {
  if (typeof localStorage === 'undefined' || !vaultKey) return;
  const hiddenOnly = buckets.filter((b) => !b.deletedAt && isBookHiddenInPrivacy(b.bookHash));
  if (hiddenOnly.length === 0) {
    localStorage.removeItem(VAULT_STATS_STORAGE_KEY);
    return;
  }
  const encrypted = await encryptVaultJson(
    vaultKey,
    LOCAL_VAULT_STATS_SCOPE,
    'reading-stat',
    LOCAL_VAULT_STATS_RECORD_ID,
    hiddenOnly,
  );
  localStorage.setItem(VAULT_STATS_STORAGE_KEY, encrypted);
};

export const stashPendingEncryptedStats = (records: EncryptedReadingStatWire[]): void => {
  if (typeof localStorage === 'undefined' || records.length === 0) return;
  try {
    const raw = localStorage.getItem(PENDING_STATS_STORAGE_KEY);
    const existing: EncryptedReadingStatWire[] = raw ? JSON.parse(raw) : [];
    const byId = new Map<string, EncryptedReadingStatWire>();
    for (const row of existing) {
      if (row?.id && row?.encryptedPayload) byId.set(row.id, row);
    }
    for (const row of records) {
      if (row?.id && row?.encryptedPayload) byId.set(row.id, row);
    }
    localStorage.setItem(PENDING_STATS_STORAGE_KEY, JSON.stringify([...byId.values()]));
  } catch {
    // Ignore storage quota errors.
  }
};

export const drainPendingEncryptedStats = (): EncryptedReadingStatWire[] => {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(PENDING_STATS_STORAGE_KEY);
    if (!raw) return [];
    localStorage.removeItem(PENDING_STATS_STORAGE_KEY);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as EncryptedReadingStatWire[]) : [];
  } catch {
    return [];
  }
};

export const clearPendingEncryptedStats = (): void => {
  if (typeof localStorage === 'undefined') return;
  localStorage.removeItem(PENDING_STATS_STORAGE_KEY);
};

export const stashPendingStatTombstones = (records: EncryptedReadingStatWire[]): void => {
  if (typeof localStorage === 'undefined' || records.length === 0) return;
  try {
    const raw = localStorage.getItem(PENDING_TOMBSTONES_STORAGE_KEY);
    const existing: EncryptedReadingStatWire[] = raw ? JSON.parse(raw) : [];
    const byId = new Map<string, EncryptedReadingStatWire>();
    for (const row of existing) {
      if (row?.id && row?.encryptedPayload) byId.set(row.id, row);
    }
    for (const row of records) {
      if (row?.id && row?.encryptedPayload) byId.set(row.id, row);
    }
    localStorage.setItem(PENDING_TOMBSTONES_STORAGE_KEY, JSON.stringify([...byId.values()]));
  } catch {
    // Ignore storage quota errors.
  }
};

export const peekPendingStatTombstones = (): EncryptedReadingStatWire[] => {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(PENDING_TOMBSTONES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as EncryptedReadingStatWire[]) : [];
  } catch {
    return [];
  }
};

export const removePendingStatTombstones = (ids: Iterable<string>): void => {
  if (typeof localStorage === 'undefined') return;
  const removeSet = new Set([...ids].map((id) => id.toLowerCase()));
  if (removeSet.size === 0) return;
  try {
    const existing = peekPendingStatTombstones();
    const remaining = existing.filter((row) => !removeSet.has(row.id.toLowerCase()));
    if (remaining.length === 0) {
      localStorage.removeItem(PENDING_TOMBSTONES_STORAGE_KEY);
    } else {
      localStorage.setItem(PENDING_TOMBSTONES_STORAGE_KEY, JSON.stringify(remaining));
    }
  } catch {
    // Ignore storage errors.
  }
};

export const clearPendingStatTombstones = (): void => {
  if (typeof localStorage === 'undefined') return;
  localStorage.removeItem(PENDING_TOMBSTONES_STORAGE_KEY);
};

export const clearAllLocalReadingStats = (): void => {
  if (typeof localStorage === 'undefined') return;
  localStorage.removeItem(PUBLIC_STATS_STORAGE_KEY);
  localStorage.removeItem(VAULT_STATS_STORAGE_KEY);
  localStorage.removeItem(PENDING_STATS_STORAGE_KEY);
  localStorage.removeItem(PENDING_TOMBSTONES_STORAGE_KEY);
};

/**
 * Cross-tab/multi-window lease preventing duplicate reading time accumulation
 * when the same book is open in multiple tabs or windows simultaneously.
 */
export const tryAcquireReadingTimerLease = (
  bookHash: string,
  tabId: string,
  nowMs = Date.now(),
  ttlMs = DEFAULT_TIMER_LEASE_TTL_MS,
): boolean => {
  if (typeof localStorage === 'undefined' || !bookHash || !tabId) return true;
  const key = `${TIMER_LEASE_PREFIX}${bookHash.toLowerCase()}`;
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as { tabId?: string; expiresAt?: number };
      if (
        parsed.tabId &&
        parsed.tabId !== tabId &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > nowMs
      ) {
        return false;
      }
    }
    localStorage.setItem(key, JSON.stringify({ tabId, expiresAt: nowMs + ttlMs }));
    return true;
  } catch {
    return true;
  }
};

export const releaseReadingTimerLease = (bookHash: string, tabId: string): void => {
  if (typeof localStorage === 'undefined' || !bookHash || !tabId) return;
  const key = `${TIMER_LEASE_PREFIX}${bookHash.toLowerCase()}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { tabId?: string };
    if (parsed.tabId === tabId) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
};

const escapeCsvField = (value: string | number): string => {
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

export const exportReadingStatsAsJson = (
  buckets: ReadingStatBucket[],
  booksByHash: Map<string, Book>,
): string => {
  const summary = computeReadingStatsSummary(buckets, 'all', booksByHash);
  const records = [...buckets]
    .filter(isReadingStatBucketVisible)
    .sort((a, b) =>
      a.date === b.date ? a.bookHash.localeCompare(b.bookHash) : a.date.localeCompare(b.date),
    )
    .map((b) => {
      const book = booksByHash.get(b.bookHash.toLowerCase());
      return {
        date: b.date,
        bookHash: b.bookHash,
        title: book?.title || b.bookTitle || b.bookHash.slice(0, 8),
        author: book?.author || b.bookAuthor || '',
        durationSeconds: b.durationSeconds,
        sessionsCount: b.sessionsCount,
        pageTurns: b.pageTurns,
        progressStart: b.progressStart,
        progressEnd: b.progressEnd,
        hourlySeconds: b.hourlySeconds,
      };
    });
  return JSON.stringify(
    {
      version: 1,
      exportedAt: new Date().toISOString(),
      summary: {
        totalSeconds: summary.totalSeconds,
        activeDays: summary.activeDays,
        totalSessions: summary.totalSessions,
        totalPageTurns: summary.totalPageTurns,
        booksReadCount: summary.booksReadCount,
        currentStreak: summary.currentStreak,
        longestStreak: summary.longestStreak,
      },
      books: summary.bookRankings.map(({ coverImageUrl: _cov, ...rest }) => rest),
      records,
    },
    null,
    2,
  );
};

export const exportReadingStatsAsCsv = (
  buckets: ReadingStatBucket[],
  booksByHash: Map<string, Book>,
): string => {
  const header = [
    'Date',
    'Book Title',
    'Author',
    'Duration (Minutes)',
    'Duration (Seconds)',
    'Sessions',
    'Page Turns',
    'Progress (%)',
  ].join(',');
  const rows = [...buckets]
    .filter(isReadingStatBucketVisible)
    .sort((a, b) =>
      a.date === b.date ? a.bookHash.localeCompare(b.bookHash) : a.date.localeCompare(b.date),
    )
    .map((b) => {
      const book = booksByHash.get(b.bookHash.toLowerCase());
      const title = book?.title || b.bookTitle || b.bookHash.slice(0, 8);
      const author = book?.author || b.bookAuthor || '';
      const minutes = (b.durationSeconds / 60).toFixed(1);
      const progressPct = Math.round(Math.min(1, Math.max(0, b.progressEnd)) * 100);
      return [
        escapeCsvField(b.date),
        escapeCsvField(title),
        escapeCsvField(author),
        escapeCsvField(minutes),
        escapeCsvField(b.durationSeconds),
        escapeCsvField(b.sessionsCount),
        escapeCsvField(b.pageTurns),
        escapeCsvField(progressPct),
      ].join(',');
    });
  return `\uFEFF${[header, ...rows].join('\r\n')}\r\n`;
};

export const DEFAULT_DAILY_GOAL_MINUTES = 30;
export const MAX_DAILY_GOAL_MINUTES = 480;

export interface DailyGoalProgress {
  goalMinutes: number;
  goalSeconds: number;
  todaySeconds: number;
  percent: number;
  reached: boolean;
  goalStreak: number;
  daysMetInRange: number;
}

export const normalizeDailyGoalMinutes = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_DAILY_GOAL_MINUTES, Math.max(5, Math.round(value)));
};

export const computeDailyGoalProgress = (
  allBuckets: ReadingStatBucket[],
  goalMinutes: number,
  dailySeriesDates: string[],
  todayDate = new Date(),
): DailyGoalProgress => {
  const normalizedGoal = normalizeDailyGoalMinutes(goalMinutes);
  const goalSeconds = normalizedGoal * 60;
  const todayKey = formatLocalDateKey(todayDate);

  const dailyTotals = new Map<string, number>();
  for (const b of allBuckets) {
    if (!isReadingStatBucketVisible(b)) continue;
    dailyTotals.set(b.date, (dailyTotals.get(b.date) ?? 0) + b.durationSeconds);
  }

  const todaySeconds = dailyTotals.get(todayKey) ?? 0;
  if (goalSeconds <= 0) {
    return {
      goalMinutes: 0,
      goalSeconds: 0,
      todaySeconds,
      percent: 0,
      reached: false,
      goalStreak: 0,
      daysMetInRange: 0,
    };
  }

  const percent = Math.min(100, Math.round((todaySeconds / goalSeconds) * 100));
  const reached = todaySeconds >= goalSeconds;

  const metDates = new Set<string>();
  for (const [dateKey, secs] of dailyTotals.entries()) {
    if (secs >= goalSeconds) metDates.add(dateKey);
  }

  let goalStreak = 0;
  let cursor = metDates.has(todayKey) ? todayKey : shiftLocalDateKey(todayKey, -1);
  while (metDates.has(cursor)) {
    goalStreak += 1;
    cursor = shiftLocalDateKey(cursor, -1);
  }

  let daysMetInRange = 0;
  for (const dateKey of dailySeriesDates) {
    if (metDates.has(dateKey)) daysMetInRange += 1;
  }

  return {
    goalMinutes: normalizedGoal,
    goalSeconds,
    todaySeconds,
    percent,
    reached,
    goalStreak,
    daysMetInRange,
  };
};

export const encryptReadingStatBucketWithKey = async (
  bucket: ReadingStatBucket,
  key: string,
): Promise<EncryptedReadingStatWire> => {
  const cloudRecordId = await deriveReadingStatCloudId(key, bucket.id);
  const encryptedPayload = await encryptVaultJson(
    key,
    cloudRecordId,
    'reading-stat',
    cloudRecordId,
    bucket,
  );
  return {
    id: cloudRecordId,
    encryptedPayload,
    createdAt: bucket.createdAt,
    updatedAt: bucket.updatedAt,
    deletedAt: bucket.deletedAt ?? null,
  };
};

export const encryptScrubbedReadingStatTombstone = async (
  bucket: ReadingStatBucket,
  key: string,
  tombstoneTimestamp: number,
): Promise<EncryptedReadingStatWire> => {
  const scrubbed: ReadingStatBucket = {
    id: bucket.id,
    deviceId: bucket.deviceId,
    bookHash: bucket.bookHash,
    date: bucket.date,
    durationSeconds: 0,
    sessionsCount: 0,
    pageTurns: 0,
    progressStart: 0,
    progressEnd: 0,
    hourlySeconds: {},
    createdAt: bucket.createdAt,
    updatedAt: tombstoneTimestamp,
    deletedAt: tombstoneTimestamp,
  };
  return encryptReadingStatBucketWithKey(scrubbed, key);
};

export const encryptReadingStatBucket = async (
  bucket: ReadingStatBucket,
): Promise<EncryptedReadingStatWire | null> => {
  const resolved = await resolveCloudKeyForBook(bucket.bookHash);
  if (!resolved) return null;
  return encryptReadingStatBucketWithKey(bucket, resolved.key);
};

export const tryDecryptReadingStatRecord = async (
  wire: EncryptedReadingStatWire,
): Promise<{ bucket: ReadingStatBucket; scope: 'vault' | 'sync' } | null> => {
  if (!wire?.id || !wire?.encryptedPayload) return null;
  const candidates: Array<{ key: string; scope: 'vault' | 'sync' }> = [];
  const vaultKey = getUnlockedVaultKey();
  if (vaultKey) candidates.push({ key: vaultKey, scope: 'vault' });
  const syncKey = getUnlockedSyncKey();
  if (syncKey && syncKey !== vaultKey) candidates.push({ key: syncKey, scope: 'sync' });

  const cloudRecordId = wire.id.toLowerCase();
  for (const candidate of candidates) {
    try {
      const bucket = await decryptVaultJson<ReadingStatBucket>(
        candidate.key,
        cloudRecordId,
        'reading-stat',
        cloudRecordId,
        wire.encryptedPayload,
      );
      if (!isValidReadingStatBucket(bucket)) continue;
      const expectedId = await deriveReadingStatCloudId(candidate.key, bucket.id);
      if (expectedId !== cloudRecordId) continue;
      return { bucket, scope: candidate.scope };
    } catch {
      // Try next candidate key.
    }
  }
  return null;
};

export const mergeReadingStatBuckets = (
  local: ReadingStatBucket | undefined,
  incoming: ReadingStatBucket,
): ReadingStatBucket => {
  if (!local) return incoming;
  if (incoming.updatedAt > local.updatedAt) {
    if (incoming.deletedAt || local.deletedAt) {
      return incoming;
    }
    return {
      ...incoming,
      durationSeconds: Math.max(local.durationSeconds, incoming.durationSeconds),
      sessionsCount: Math.max(local.sessionsCount, incoming.sessionsCount),
      pageTurns: Math.max(local.pageTurns, incoming.pageTurns),
      bookTitle: incoming.bookTitle || local.bookTitle,
      bookAuthor: incoming.bookAuthor || local.bookAuthor,
    };
  }
  return local;
};

const computeStreaks = (
  activeDateSet: Set<string>,
  todayKey: string,
): { currentStreak: number; longestStreak: number } => {
  if (activeDateSet.size === 0) return { currentStreak: 0, longestStreak: 0 };

  const sorted = [...activeDateSet].sort();
  let longest = 1;
  let run = 1;
  for (let i = 1; i < sorted.length; i += 1) {
    if (shiftLocalDateKey(sorted[i - 1]!, 1) === sorted[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  let current = 0;
  let cursor = activeDateSet.has(todayKey) ? todayKey : shiftLocalDateKey(todayKey, -1);
  while (activeDateSet.has(cursor)) {
    current += 1;
    cursor = shiftLocalDateKey(cursor, -1);
  }
  return { currentStreak: current, longestStreak: longest };
};

export const computeReadingStatsSummary = (
  allBuckets: ReadingStatBucket[],
  range: ReadingStatsRange,
  booksByHash: Map<string, Book>,
  todayDate = new Date(),
): ReadingStatsSummary => {
  const todayKey = formatLocalDateKey(todayDate);
  const validBuckets = allBuckets.filter(isReadingStatBucketVisible);

  // All-time daily totals for streaks & heatmap (unaffected by range filter).
  const allTimeDailySeconds = new Map<string, number>();
  for (const b of validBuckets) {
    allTimeDailySeconds.set(b.date, (allTimeDailySeconds.get(b.date) ?? 0) + b.durationSeconds);
  }
  const activeDatesAllTime = new Set(allTimeDailySeconds.keys());
  const { currentStreak, longestStreak } = computeStreaks(activeDatesAllTime, todayKey);
  const todaySeconds = allTimeDailySeconds.get(todayKey) ?? 0;

  // Build 16-week (112-day) heatmap ending today.
  const heatmapRaw: Array<{ date: string; seconds: number }> = [];
  let heatmapMax = 0;
  for (let offset = -111; offset <= 0; offset += 1) {
    const dateKey = shiftLocalDateKey(todayKey, offset);
    const seconds = allTimeDailySeconds.get(dateKey) ?? 0;
    if (seconds > heatmapMax) heatmapMax = seconds;
    heatmapRaw.push({ date: dateKey, seconds });
  }
  const heatmapDays: HeatmapDayPoint[] = heatmapRaw.map(({ date, seconds }) => {
    if (seconds <= 0 || heatmapMax <= 0) return { date, seconds, level: 0 };
    const ratio = seconds / heatmapMax;
    const level: 1 | 2 | 3 | 4 = ratio >= 0.75 ? 4 : ratio >= 0.5 ? 3 : ratio >= 0.25 ? 2 : 1;
    return { date, seconds, level };
  });

  // Determine range start date.
  let startDateKey: string;
  if (range === '7d') {
    startDateKey = shiftLocalDateKey(todayKey, -6);
  } else if (range === '30d') {
    startDateKey = shiftLocalDateKey(todayKey, -29);
  } else if (range === '90d') {
    startDateKey = shiftLocalDateKey(todayKey, -89);
  } else {
    const earliest = [...activeDatesAllTime].sort()[0];
    startDateKey =
      earliest && earliest < shiftLocalDateKey(todayKey, -29)
        ? earliest
        : shiftLocalDateKey(todayKey, -29);
  }

  const scopedBuckets =
    range === 'all' ? validBuckets : validBuckets.filter((b) => b.date >= startDateKey);

  const dailyMap = new Map<string, DailyReadingPoint>();
  const hourlyTotals = Array.from({ length: 24 }, () => 0);
  const bookMap = new Map<
    string,
    {
      totalSeconds: number;
      sessionsCount: number;
      pageTurns: number;
      progress: number;
      lastReadDate: string;
      snapshotTitle?: string;
      snapshotAuthor?: string;
    }
  >();

  let totalSeconds = 0;
  let totalSessions = 0;
  let totalPageTurns = 0;

  for (const b of scopedBuckets) {
    totalSeconds += b.durationSeconds;
    totalSessions += b.sessionsCount;
    totalPageTurns += b.pageTurns;

    const existingDay = dailyMap.get(b.date) ?? {
      date: b.date,
      seconds: 0,
      sessions: 0,
      pageTurns: 0,
    };
    existingDay.seconds += b.durationSeconds;
    existingDay.sessions += b.sessionsCount;
    existingDay.pageTurns += b.pageTurns;
    dailyMap.set(b.date, existingDay);

    if (b.hourlySeconds) {
      for (const [hourStr, secs] of Object.entries(b.hourlySeconds)) {
        const hour = Number.parseInt(hourStr, 10);
        if (hour >= 0 && hour < 24 && Number.isFinite(secs) && secs > 0) {
          hourlyTotals[hour] = (hourlyTotals[hour] ?? 0) + secs;
        }
      }
    }

    const existingBook = bookMap.get(b.bookHash);
    if (!existingBook) {
      bookMap.set(b.bookHash, {
        totalSeconds: b.durationSeconds,
        sessionsCount: b.sessionsCount,
        pageTurns: b.pageTurns,
        progress: b.progressEnd,
        lastReadDate: b.date,
        snapshotTitle: b.bookTitle,
        snapshotAuthor: b.bookAuthor,
      });
    } else {
      existingBook.totalSeconds += b.durationSeconds;
      existingBook.sessionsCount += b.sessionsCount;
      existingBook.pageTurns += b.pageTurns;
      if (b.date >= existingBook.lastReadDate) {
        existingBook.lastReadDate = b.date;
        existingBook.progress = Math.max(existingBook.progress, b.progressEnd);
        if (b.bookTitle) existingBook.snapshotTitle = b.bookTitle;
        if (b.bookAuthor) existingBook.snapshotAuthor = b.bookAuthor;
      }
    }
  }

  // Construct continuous daily series from startDateKey through todayKey (capped to last 120 days for chart readability).
  const chartStart =
    range === 'all' && startDateKey < shiftLocalDateKey(todayKey, -119)
      ? shiftLocalDateKey(todayKey, -119)
      : startDateKey;
  const dailySeries: DailyReadingPoint[] = [];
  let cursor = chartStart;
  let guard = 0;
  while (cursor <= todayKey && guard < 150) {
    dailySeries.push(
      dailyMap.get(cursor) ?? { date: cursor, seconds: 0, sessions: 0, pageTurns: 0 },
    );
    cursor = shiftLocalDateKey(cursor, 1);
    guard += 1;
  }

  let peakHour: number | null = null;
  let peakHourSeconds = 0;
  for (let h = 0; h < 24; h += 1) {
    if (hourlyTotals[h]! > peakHourSeconds) {
      peakHourSeconds = hourlyTotals[h]!;
      peakHour = h;
    }
  }

  const bookRankings: BookReadingRanking[] = [...bookMap.entries()]
    .map(([bookHash, agg]) => {
      const book = booksByHash.get(bookHash);
      const bookProgress =
        book?.progress && book.progress[1] > 0 ? book.progress[0] / book.progress[1] : agg.progress;
      return {
        bookHash,
        title: book?.title || agg.snapshotTitle || bookHash.slice(0, 8),
        author: book?.author || agg.snapshotAuthor || '',
        coverImageUrl: book?.coverImageUrl ?? null,
        totalSeconds: agg.totalSeconds,
        sessionsCount: agg.sessionsCount,
        pageTurns: agg.pageTurns,
        progress: Math.min(1, Math.max(0, bookProgress)),
        lastReadDate: agg.lastReadDate,
        isHidden: isBookHiddenInPrivacy(bookHash),
      };
    })
    .sort((a, b) => b.totalSeconds - a.totalSeconds);

  const activeDays = dailyMap.size;
  const averageDailySeconds = activeDays > 0 ? Math.round(totalSeconds / activeDays) : 0;
  const finishedBooksCount = bookRankings.filter((item) => {
    const book = booksByHash.get(item.bookHash);
    return book?.readingStatus === 'finished' || item.progress >= 0.98;
  }).length;

  return {
    totalSeconds,
    todaySeconds,
    averageDailySeconds,
    activeDays,
    totalSessions,
    totalPageTurns,
    booksReadCount: bookRankings.length,
    finishedBooksCount,
    currentStreak,
    longestStreak,
    dailySeries,
    heatmapDays,
    hourlyTotals,
    peakHour,
    bookRankings,
  };
};
