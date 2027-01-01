import { create } from 'zustand';

import {
  fetchReadingStatsUsage,
  pullReadingStats,
  purgeCloudReadingStats,
  pushReadingStats,
} from '@/libs/readingStatsSync';
import {
  clearAllLocalReadingStats,
  clearPendingEncryptedStats,
  DEFAULT_DAILY_GOAL_MINUTES,
  drainPendingEncryptedStats,
  encryptReadingStatBucket,
  formatLocalDateKey,
  getOrCreateStatsDeviceId,
  loadPublicLocalBuckets,
  loadVaultLocalBuckets,
  makeReadingStatBucketId,
  mergeReadingStatBuckets,
  normalizeDailyGoalMinutes,
  readStatsDeviceId,
  savePublicLocalBuckets,
  saveVaultLocalBuckets,
  stashPendingEncryptedStats,
  tryDecryptReadingStatRecord,
} from '@/services/readingStatsService';
import { getUnlockedVaultKey, isBookHiddenInPrivacy } from '@/services/vaultLocal';
import { getUnlockedSyncKey, isSyncKeyPendingUnlock } from '@/services/vaultSync';
import type {
  EncryptedReadingStatWire,
  ReadingStatBucket,
  ReadingStatsUsage,
} from '@/types/readingStats';

const LAST_SYNCED_KEY = 'readest-reading-stats-last-synced-v1';
const DIRTY_IDS_KEY = 'readest-reading-stats-dirty-v1';
const DAILY_GOAL_KEY = 'readest-reading-goal-minutes-v1';

export interface RecordReadingDeltaInput {
  bookHash: string;
  deltaSeconds: number;
  pageTurns?: number;
  progress?: number;
  bookTitle?: string;
  bookAuthor?: string;
  isNewSession?: boolean;
  timestamp?: number;
}

interface ReadingStatsState {
  initialized: boolean;
  deviceId: string;
  buckets: Record<string, ReadingStatBucket>;
  dirtyIds: string[];
  lastSyncedAt: number;
  dailyGoalMinutes: number;
  cloudUsage: ReadingStatsUsage | null;
  syncing: boolean;
  lastSyncError: string | null;
  hydrate: () => Promise<void>;
  setDailyGoalMinutes: (minutes: number) => void;
  recordReadingDelta: (input: RecordReadingDeltaInput) => Promise<void>;
  syncWithCloud: (forceFullPull?: boolean) => Promise<void>;
  refreshCloudUsage: () => Promise<void>;
  clearAllStats: () => Promise<void>;
  hydrateOnKeyUnlock: () => Promise<void>;
  purgeHiddenFromMemory: () => void;
  clearForLogout: () => void;
}

const readStoredNumber = (key: string): number => {
  if (typeof localStorage === 'undefined') return 0;
  const raw = localStorage.getItem(key);
  const parsed = raw ? Number(raw) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

const readStoredDirtyIds = (): string[] => {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(DIRTY_IDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
};

const readStoredGoalMinutes = (): number => {
  if (typeof localStorage === 'undefined') return DEFAULT_DAILY_GOAL_MINUTES;
  const raw = localStorage.getItem(DAILY_GOAL_KEY);
  if (raw === null) return DEFAULT_DAILY_GOAL_MINUTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_DAILY_GOAL_MINUTES;
  return normalizeDailyGoalMinutes(parsed);
};

const persistMeta = (lastSyncedAt: number, dirtyIds: string[]) => {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(LAST_SYNCED_KEY, String(lastSyncedAt));
  localStorage.setItem(DIRTY_IDS_KEY, JSON.stringify(dirtyIds));
};

const persistBucketsByScope = async (bucketsMap: Record<string, ReadingStatBucket>) => {
  const all = Object.values(bucketsMap);
  savePublicLocalBuckets(all);
  const vaultKey = getUnlockedVaultKey();
  if (vaultKey) {
    await saveVaultLocalBuckets(vaultKey, all);
  }
};

export const useReadingStatsStore = create<ReadingStatsState>((set, get) => ({
  initialized: false,
  deviceId: '',
  buckets: {},
  dirtyIds: [],
  lastSyncedAt: 0,
  dailyGoalMinutes: DEFAULT_DAILY_GOAL_MINUTES,
  cloudUsage: null,
  syncing: false,
  lastSyncError: null,

  hydrate: async () => {
    const deviceId = readStatsDeviceId();
    const publicBuckets = loadPublicLocalBuckets();
    const vaultKey = getUnlockedVaultKey();
    const vaultBuckets = vaultKey ? await loadVaultLocalBuckets(vaultKey) : [];
    const merged: Record<string, ReadingStatBucket> = {};
    for (const bucket of [...publicBuckets, ...vaultBuckets]) {
      merged[bucket.id] = mergeReadingStatBuckets(merged[bucket.id], bucket);
    }
    set({
      initialized: true,
      deviceId,
      buckets: merged,
      dirtyIds: readStoredDirtyIds(),
      lastSyncedAt: readStoredNumber(LAST_SYNCED_KEY),
      dailyGoalMinutes: readStoredGoalMinutes(),
    });
  },

  setDailyGoalMinutes: (minutes: number) => {
    const normalized = normalizeDailyGoalMinutes(minutes);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DAILY_GOAL_KEY, String(normalized));
    }
    set({ dailyGoalMinutes: normalized });
  },

  recordReadingDelta: async (input) => {
    const deltaSeconds = Math.round(input.deltaSeconds);
    const pageTurns = Math.max(0, Math.round(input.pageTurns ?? 0));
    if (!input.bookHash || (deltaSeconds <= 0 && pageTurns <= 0 && !input.isNewSession)) return;

    if (!get().initialized) {
      await get().hydrate();
    }

    const nowMs = input.timestamp ?? Date.now();
    const nowDate = new Date(nowMs);
    const dateKey = formatLocalDateKey(nowDate);
    const hourKey = String(nowDate.getHours());
    const deviceId = get().deviceId || getOrCreateStatsDeviceId();
    const bookHash = input.bookHash.toLowerCase();
    const id = makeReadingStatBucketId(deviceId, bookHash, dateKey);

    const existing = get().buckets[id];
    const progress =
      typeof input.progress === 'number' && Number.isFinite(input.progress)
        ? Math.min(1, Math.max(0, input.progress))
        : (existing?.progressEnd ?? 0);

    const nextHourly = { ...(existing?.hourlySeconds ?? {}) };
    if (deltaSeconds > 0) {
      nextHourly[hourKey] = (nextHourly[hourKey] ?? 0) + deltaSeconds;
    }

    const nextBucket: ReadingStatBucket = existing
      ? {
          ...existing,
          durationSeconds: existing.durationSeconds + Math.max(0, deltaSeconds),
          sessionsCount: existing.sessionsCount + (input.isNewSession ? 1 : 0),
          pageTurns: existing.pageTurns + pageTurns,
          progressEnd: progress,
          hourlySeconds: nextHourly,
          bookTitle: input.bookTitle || existing.bookTitle,
          bookAuthor: input.bookAuthor || existing.bookAuthor,
          updatedAt: Math.max(nowMs, existing.updatedAt + 1),
          deletedAt: null,
        }
      : {
          id,
          deviceId,
          bookHash,
          date: dateKey,
          durationSeconds: Math.max(0, deltaSeconds),
          sessionsCount: input.isNewSession ? 1 : deltaSeconds > 0 ? 1 : 0,
          pageTurns,
          progressStart: progress,
          progressEnd: progress,
          hourlySeconds: nextHourly,
          bookTitle: input.bookTitle,
          bookAuthor: input.bookAuthor,
          createdAt: nowMs,
          updatedAt: nowMs,
          deletedAt: null,
        };

    const nextBuckets = { ...get().buckets, [id]: nextBucket };
    const nextDirty = get().dirtyIds.includes(id) ? get().dirtyIds : [...get().dirtyIds, id];
    set({ buckets: nextBuckets, dirtyIds: nextDirty });
    persistMeta(get().lastSyncedAt, nextDirty);
    await persistBucketsByScope(nextBuckets);
  },

  syncWithCloud: async (forceFullPull = false) => {
    if (get().syncing) return;
    if (!get().initialized) {
      await get().hydrate();
    }
    const hasKey = Boolean(getUnlockedSyncKey() || getUnlockedVaultKey());
    if (!hasKey && isSyncKeyPendingUnlock()) {
      return;
    }

    set({ syncing: true, lastSyncError: null });
    try {
      const state = get();
      const dirtySet = new Set(state.dirtyIds);
      const allBuckets = Object.values(state.buckets);
      const toPushBuckets =
        dirtySet.size > 0
          ? allBuckets.filter((b) => dirtySet.has(b.id))
          : forceFullPull
            ? allBuckets
            : [];

      const pushedSourceIds: string[] = [];
      const encryptedPayloadBatch: EncryptedReadingStatWire[] = [];

      for (const bucket of toPushBuckets) {
        const encrypted = await encryptReadingStatBucket(bucket);
        if (encrypted) {
          encryptedPayloadBatch.push(encrypted);
          pushedSourceIds.push(bucket.id);
        }
      }

      let latestUsage = state.cloudUsage;
      if (encryptedPayloadBatch.length > 0) {
        const pushResult = await pushReadingStats(encryptedPayloadBatch);
        if (!pushResult) {
          // Not authenticated.
          set({ syncing: false });
          return;
        }
        latestUsage = pushResult.usage;
        for (const id of pushedSourceIds) dirtySet.delete(id);
      }

      let cursor = forceFullPull ? 0 : state.lastSyncedAt;
      let maxSyncedMs = cursor;
      const mergedBuckets = { ...get().buckets };
      const undecrypted: EncryptedReadingStatWire[] = [];

      for (let page = 0; page < 20; page += 1) {
        const pulled = await pullReadingStats(cursor, 500);
        if (!pulled) {
          set({ syncing: false });
          return;
        }
        latestUsage = pulled.usage;
        if (pulled.records.length === 0) break;

        let pageMax = cursor;
        for (const wire of pulled.records) {
          const syncedMs = wire.syncedAt ? new Date(wire.syncedAt).getTime() : 0;
          if (Number.isFinite(syncedMs) && syncedMs > pageMax) pageMax = syncedMs;
          const decrypted = await tryDecryptReadingStatRecord(wire);
          if (decrypted) {
            mergedBuckets[decrypted.bucket.id] = mergeReadingStatBuckets(
              mergedBuckets[decrypted.bucket.id],
              decrypted.bucket,
            );
          } else {
            undecrypted.push(wire);
          }
        }
        if (pageMax > maxSyncedMs) maxSyncedMs = pageMax;
        if (pulled.records.length < 500 || pageMax <= cursor) break;
        cursor = pageMax;
      }

      if (undecrypted.length > 0) {
        stashPendingEncryptedStats(undecrypted);
      }

      const nextDirty = [...dirtySet];
      set({
        buckets: mergedBuckets,
        dirtyIds: nextDirty,
        lastSyncedAt: maxSyncedMs,
        cloudUsage: latestUsage,
        syncing: false,
        lastSyncError: null,
      });
      persistMeta(maxSyncedMs, nextDirty);
      await persistBucketsByScope(mergedBuckets);
    } catch (error) {
      set({
        syncing: false,
        lastSyncError: error instanceof Error ? error.message : 'Failed to sync reading stats',
      });
    }
  },

  refreshCloudUsage: async () => {
    try {
      const usage = await fetchReadingStatsUsage();
      if (usage) set({ cloudUsage: usage });
    } catch {
      // Ignore offline/unauthenticated errors.
    }
  },

  clearAllStats: async () => {
    const cloudUsage = await purgeCloudReadingStats();
    clearAllLocalReadingStats();
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LAST_SYNCED_KEY);
      localStorage.removeItem(DIRTY_IDS_KEY);
    }
    set({
      buckets: {},
      dirtyIds: [],
      lastSyncedAt: 0,
      cloudUsage: cloudUsage ?? { recordCount: 0, storageBytes: 0 },
      lastSyncError: null,
    });
  },

  hydrateOnKeyUnlock: async () => {
    if (!get().initialized) {
      await get().hydrate();
    }
    const merged = { ...get().buckets };
    const vaultKey = getUnlockedVaultKey();
    if (vaultKey) {
      const localVaultBuckets = await loadVaultLocalBuckets(vaultKey);
      for (const bucket of localVaultBuckets) {
        merged[bucket.id] = mergeReadingStatBuckets(merged[bucket.id], bucket);
      }
    }

    const pending = drainPendingEncryptedStats();
    const stillLocked: EncryptedReadingStatWire[] = [];
    for (const wire of pending) {
      const decrypted = await tryDecryptReadingStatRecord(wire);
      if (decrypted) {
        merged[decrypted.bucket.id] = mergeReadingStatBuckets(
          merged[decrypted.bucket.id],
          decrypted.bucket,
        );
      } else {
        stillLocked.push(wire);
      }
    }
    if (stillLocked.length > 0) {
      stashPendingEncryptedStats(stillLocked);
    }

    set({ buckets: merged });
    await persistBucketsByScope(merged);
  },

  purgeHiddenFromMemory: () => {
    const current = get().buckets;
    const filtered: Record<string, ReadingStatBucket> = {};
    for (const [id, bucket] of Object.entries(current)) {
      if (!isBookHiddenInPrivacy(bucket.bookHash)) {
        filtered[id] = bucket;
      }
    }
    set({ buckets: filtered });
  },

  clearForLogout: () => {
    clearPendingEncryptedStats();
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LAST_SYNCED_KEY);
    }
    set({
      lastSyncedAt: 0,
      cloudUsage: null,
      lastSyncError: null,
    });
  },
}));
