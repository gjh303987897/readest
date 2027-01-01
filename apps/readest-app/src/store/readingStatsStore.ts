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
  clearPendingStatTombstones,
  DEFAULT_DAILY_GOAL_MINUTES,
  drainPendingEncryptedStats,
  encryptReadingStatBucket,
  encryptReadingStatBucketWithKey,
  encryptScrubbedReadingStatTombstone,
  formatLocalDateKey,
  getOrCreateStatsDeviceId,
  loadPublicLocalBuckets,
  loadVaultLocalBuckets,
  makeReadingStatBucketId,
  mergeReadingStatBuckets,
  normalizeDailyGoalMinutes,
  peekPendingStatTombstones,
  readStatsDeviceId,
  removePendingStatTombstones,
  savePublicLocalBuckets,
  saveVaultLocalBuckets,
  stashPendingEncryptedStats,
  stashPendingStatTombstones,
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
  vaultBucketIds: string[];
  dirtyIds: string[];
  lastSyncedAt: number;
  dailyGoalMinutes: number;
  cloudUsage: ReadingStatsUsage | null;
  syncing: boolean;
  lastSyncError: string | null;
  hydrate: () => Promise<void>;
  setDailyGoalMinutes: (minutes: number) => void;
  recordReadingDelta: (input: RecordReadingDeltaInput) => Promise<void>;
  migrateBookScope: (
    bookHash: string,
    direction: 'to-vault' | 'from-vault',
    options?: { isLoggedIn?: boolean; previousVaultKey?: string | null },
  ) => Promise<number>;
  syncWithCloud: (forceFullPull?: boolean) => Promise<void>;
  refreshCloudUsage: () => Promise<void>;
  clearAllStats: () => Promise<void>;
  hydrateOnKeyUnlock: () => Promise<void>;
  purgeHiddenFromMemory: (extraHiddenHashes?: Iterable<string>) => void;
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
  vaultBucketIds: [],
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
    const vaultIds = new Set<string>();
    for (const bucket of publicBuckets) {
      merged[bucket.id] = mergeReadingStatBuckets(merged[bucket.id], bucket);
      if (isBookHiddenInPrivacy(bucket.bookHash)) {
        vaultIds.add(bucket.id);
      }
    }
    for (const bucket of vaultBuckets) {
      merged[bucket.id] = mergeReadingStatBuckets(merged[bucket.id], bucket);
      vaultIds.add(bucket.id);
    }
    set({
      initialized: true,
      deviceId,
      buckets: merged,
      vaultBucketIds: [...vaultIds],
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
    const nextVaultIds = isBookHiddenInPrivacy(bookHash)
      ? get().vaultBucketIds.includes(id)
        ? get().vaultBucketIds
        : [...get().vaultBucketIds, id]
      : get().vaultBucketIds;
    set({ buckets: nextBuckets, dirtyIds: nextDirty, vaultBucketIds: nextVaultIds });
    persistMeta(get().lastSyncedAt, nextDirty);
    await persistBucketsByScope(nextBuckets);
  },

  migrateBookScope: async (bookHash, direction, options = {}) => {
    const normalizedHash = bookHash.toLowerCase();
    if (!normalizedHash) return 0;
    if (!get().initialized) {
      await get().hydrate();
    }

    const state = get();
    const matching = Object.values(state.buckets).filter(
      (b) => !b.deletedAt && b.durationSeconds > 0 && b.bookHash.toLowerCase() === normalizedHash,
    );

    if (matching.length === 0) {
      await persistBucketsByScope(state.buckets);
      return 0;
    }

    const syncKey = getUnlockedSyncKey();
    const vaultKey = options.previousVaultKey ?? getUnlockedVaultKey();
    const newKey = direction === 'to-vault' ? vaultKey : syncKey;
    const oldKey = direction === 'to-vault' ? syncKey : vaultKey;

    const nextBuckets = { ...state.buckets };
    const dirtySet = new Set(state.dirtyIds);
    const vaultIdSet = new Set(state.vaultBucketIds);
    const migratedBucketIds: string[] = [];
    const newScopeWires: EncryptedReadingStatWire[] = [];
    const tombstoneWires: EncryptedReadingStatWire[] = [];

    for (const bucket of matching) {
      const tombstoneAt = Math.max(Date.now(), bucket.updatedAt + 1);
      const migratedAt = tombstoneAt + 1;
      const migratedBucket: ReadingStatBucket = {
        ...bucket,
        updatedAt: migratedAt,
        deletedAt: null,
      };
      nextBuckets[bucket.id] = migratedBucket;
      dirtySet.add(bucket.id);
      migratedBucketIds.push(bucket.id);
      if (direction === 'to-vault') {
        vaultIdSet.add(bucket.id);
      } else {
        vaultIdSet.delete(bucket.id);
      }

      if (newKey) {
        newScopeWires.push(await encryptReadingStatBucketWithKey(migratedBucket, newKey));
        if (oldKey && oldKey !== newKey) {
          tombstoneWires.push(
            await encryptScrubbedReadingStatTombstone(bucket, oldKey, tombstoneAt),
          );
        }
      }
    }

    if (tombstoneWires.length > 0) {
      stashPendingStatTombstones(tombstoneWires);
    }

    const initialDirty = [...dirtySet];
    set({
      buckets: nextBuckets,
      dirtyIds: initialDirty,
      vaultBucketIds: [...vaultIdSet],
    });
    persistMeta(state.lastSyncedAt, initialDirty);
    await persistBucketsByScope(nextBuckets);

    if (options.isLoggedIn && newScopeWires.length > 0) {
      try {
        const pushBatch = [...newScopeWires, ...tombstoneWires];
        const pushResult = await pushReadingStats(pushBatch);
        if (pushResult) {
          const latestDirty = new Set(get().dirtyIds);
          for (const id of migratedBucketIds) latestDirty.delete(id);
          if (tombstoneWires.length > 0) {
            removePendingStatTombstones(tombstoneWires.map((w) => w.id));
          }
          const finalDirty = [...latestDirty];
          set({ dirtyIds: finalDirty, cloudUsage: pushResult.usage });
          persistMeta(get().lastSyncedAt, finalDirty);
        }
      } catch (error) {
        console.warn('Failed to push migrated reading stats; queued for next sync:', error);
      }
    }

    return matching.length;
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
        if (bucket.deletedAt) continue;
        const encrypted = await encryptReadingStatBucket(bucket);
        if (encrypted) {
          encryptedPayloadBatch.push(encrypted);
          pushedSourceIds.push(bucket.id);
        }
      }

      const pendingTombstones = peekPendingStatTombstones();
      const pushedTombstoneIds: string[] = [];
      if (pendingTombstones.length > 0) {
        const seenWireIds = new Set(encryptedPayloadBatch.map((w) => w.id.toLowerCase()));
        for (const wire of pendingTombstones) {
          if (!seenWireIds.has(wire.id.toLowerCase())) {
            encryptedPayloadBatch.push(wire);
            pushedTombstoneIds.push(wire.id);
          }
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
        if (pushedTombstoneIds.length > 0) {
          removePendingStatTombstones(pushedTombstoneIds);
        }
      }

      let cursor = forceFullPull ? 0 : state.lastSyncedAt;
      let maxSyncedMs = cursor;
      const mergedBuckets = { ...get().buckets };
      const vaultIdSet = new Set(get().vaultBucketIds);
      const undecrypted: EncryptedReadingStatWire[] = [];
      const legacyHiddenSyncBuckets: ReadingStatBucket[] = [];
      const vaultUnlocked = Boolean(getUnlockedVaultKey());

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
            const hidden = isBookHiddenInPrivacy(decrypted.bucket.bookHash);
            if (decrypted.scope === 'sync' && hidden && !decrypted.bucket.deletedAt) {
              if (!vaultUnlocked) {
                // Never expose pre-hide syncKey stats while Privacy Mode is locked;
                // hold encrypted until unlocked so it can be migrated to vaultKey.
                undecrypted.push(wire);
                continue;
              }
              legacyHiddenSyncBuckets.push(decrypted.bucket);
            }
            mergedBuckets[decrypted.bucket.id] = mergeReadingStatBuckets(
              mergedBuckets[decrypted.bucket.id],
              decrypted.bucket,
            );
            if (decrypted.scope === 'vault' || hidden) {
              vaultIdSet.add(decrypted.bucket.id);
            }
          } else {
            undecrypted.push(wire);
          }
        }
        if (pageMax > maxSyncedMs) maxSyncedMs = pageMax;
        if (pulled.records.length < 500 || pageMax <= cursor) break;
        cursor = pageMax;
      }

      // Self-heal any legacy syncKey-encrypted stats discovered for hidden books while unlocked.
      if (legacyHiddenSyncBuckets.length > 0 && vaultUnlocked) {
        const activeVaultKey = getUnlockedVaultKey();
        const activeSyncKey = getUnlockedSyncKey();
        if (activeVaultKey && activeSyncKey && activeSyncKey !== activeVaultKey) {
          const healWires: EncryptedReadingStatWire[] = [];
          const healTombstones: EncryptedReadingStatWire[] = [];
          for (const legacy of legacyHiddenSyncBuckets) {
            const current = mergedBuckets[legacy.id];
            if (!current || current.deletedAt) continue;
            const tombstoneAt = Math.max(Date.now(), current.updatedAt + 1);
            const migratedAt = tombstoneAt + 1;
            const migrated: ReadingStatBucket = {
              ...current,
              updatedAt: migratedAt,
              deletedAt: null,
            };
            mergedBuckets[legacy.id] = migrated;
            vaultIdSet.add(legacy.id);
            healWires.push(await encryptReadingStatBucketWithKey(migrated, activeVaultKey));
            healTombstones.push(
              await encryptScrubbedReadingStatTombstone(legacy, activeSyncKey, tombstoneAt),
            );
          }
          if (healWires.length > 0) {
            stashPendingStatTombstones(healTombstones);
            try {
              const healRes = await pushReadingStats([...healWires, ...healTombstones]);
              if (healRes) {
                latestUsage = healRes.usage;
                removePendingStatTombstones(healTombstones.map((w) => w.id));
              }
            } catch {
              for (const legacy of legacyHiddenSyncBuckets) dirtySet.add(legacy.id);
            }
          }
        }
      }

      // Drop tombstoned entries from in-memory map now that merges are complete.
      for (const [id, bucket] of Object.entries(mergedBuckets)) {
        if (bucket.deletedAt) {
          delete mergedBuckets[id];
          vaultIdSet.delete(id);
        }
      }

      if (undecrypted.length > 0) {
        stashPendingEncryptedStats(undecrypted);
      }

      const nextDirty = [...dirtySet];
      set({
        buckets: mergedBuckets,
        vaultBucketIds: [...vaultIdSet],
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
      vaultBucketIds: [],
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
    const vaultIdSet = new Set(get().vaultBucketIds);
    const vaultKey = getUnlockedVaultKey();
    if (vaultKey) {
      const localVaultBuckets = await loadVaultLocalBuckets(vaultKey);
      for (const bucket of localVaultBuckets) {
        merged[bucket.id] = mergeReadingStatBuckets(merged[bucket.id], bucket);
        vaultIdSet.add(bucket.id);
      }
    }

    const pending = drainPendingEncryptedStats();
    const stillLocked: EncryptedReadingStatWire[] = [];
    for (const wire of pending) {
      const decrypted = await tryDecryptReadingStatRecord(wire);
      if (decrypted) {
        const hidden = isBookHiddenInPrivacy(decrypted.bucket.bookHash);
        if (decrypted.scope === 'sync' && hidden && !decrypted.bucket.deletedAt && !vaultKey) {
          stillLocked.push(wire);
          continue;
        }
        merged[decrypted.bucket.id] = mergeReadingStatBuckets(
          merged[decrypted.bucket.id],
          decrypted.bucket,
        );
        if (decrypted.scope === 'vault' || hidden) {
          vaultIdSet.add(decrypted.bucket.id);
        }
      } else {
        stillLocked.push(wire);
      }
    }
    if (stillLocked.length > 0) {
      stashPendingEncryptedStats(stillLocked);
    }

    for (const [id, bucket] of Object.entries(merged)) {
      if (bucket.deletedAt) {
        delete merged[id];
        vaultIdSet.delete(id);
      }
    }

    set({ buckets: merged, vaultBucketIds: [...vaultIdSet] });
    await persistBucketsByScope(merged);
  },

  purgeHiddenFromMemory: (extraHiddenHashes) => {
    const current = get().buckets;
    const vaultIdSet = new Set(get().vaultBucketIds);
    const extraSet = new Set(
      extraHiddenHashes ? [...extraHiddenHashes].map((h) => h.toLowerCase()) : [],
    );
    const filtered: Record<string, ReadingStatBucket> = {};
    for (const [id, bucket] of Object.entries(current)) {
      const hashLower = bucket.bookHash.toLowerCase();
      if (
        !vaultIdSet.has(id) &&
        !extraSet.has(hashLower) &&
        !isBookHiddenInPrivacy(bucket.bookHash)
      ) {
        filtered[id] = bucket;
      }
    }
    set({ buckets: filtered, vaultBucketIds: [] });
  },

  clearForLogout: () => {
    clearPendingEncryptedStats();
    clearPendingStatTombstones();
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
