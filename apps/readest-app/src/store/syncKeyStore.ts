import { create } from 'zustand';

import { pullSyncKey, pushSyncKey } from '@/libs/syncKeySync';
import {
  createWrappedSyncKey,
  type ExistingSyncKeyMaterial,
  isValidSyncPassphrase,
  rewrapSyncKeyWithRecoveryKey,
  type SyncKeyCloudRecord,
  unwrapSyncKey,
} from '@/services/syncKeyService';
import {
  deriveHiddenCloudId,
  formatMasterRecoveryKey,
  formatRecoveryKey,
  isValidVaultKey,
} from '@/services/vaultCrypto';

const STORAGE_KEY = 'readest-sync-key-v1';

export type SyncKeyStatus =
  | 'idle'
  | 'loading'
  | 'needs_setup'
  | 'needs_unlock'
  | 'unlocked'
  | 'error';

interface PersistedSyncKey {
  userId: string;
  syncKey: string;
  updatedAt: number;
}

interface SyncKeyState {
  userId: string | null;
  status: SyncKeyStatus;
  syncKey: string | null;
  // Memory-only root secret; NEVER persisted in localStorage so cached syncKey
  // cannot derive vaultKey or reveal the master recovery key without the PIN.
  masterKey: string | null;
  remoteRecord: SyncKeyCloudRecord | null;
  updatedAt: number;
  promptOpen: boolean;
  error: string | null;
  cloudIdByHash: Record<string, string>;
  hashByCloudId: Record<string, string>;
  initForUser: (userId: string) => Promise<void>;
  setupPassphrase: (
    passphrase: string,
    existing?: ExistingSyncKeyMaterial,
  ) => Promise<{ syncKey: string; masterKey?: string; vaultKey?: string; recoveryKey: string }>;
  unlockWithPassphrase: (passphrase: string) => Promise<boolean>;
  changePassphrase: (currentPassphrase: string, nextPassphrase: string) => Promise<boolean>;
  recoverWithRecoveryKey: (recoveryKey: string, nextPassphrase: string) => Promise<boolean>;
  revealRecoveryKeyWithPin: (pin: string) => Promise<string | null>;
  getSyncCloudId: (localBookHash: string) => Promise<string | null>;
  setPromptOpen: (open: boolean) => void;
  clearMemorySecrets: () => void;
  clearForLogout: () => void;
}

const readPersistedSyncKey = (expectedUserId: string): PersistedSyncKey | null => {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSyncKey>;
    if (
      parsed.userId !== expectedUserId ||
      !isValidVaultKey(parsed.syncKey) ||
      typeof parsed.updatedAt !== 'number'
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      syncKey: parsed.syncKey,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
};

const persistSyncKey = (data: PersistedSyncKey | null) => {
  if (typeof localStorage === 'undefined') return;
  if (!data) {
    localStorage.removeItem(STORAGE_KEY);
    return;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
};

const nextUpdatedAt = (previous: number) => Math.max(Date.now(), previous + 1);

const formatBestRecoveryKey = (masterKey?: string | null, syncKey?: string | null): string => {
  if (masterKey && isValidVaultKey(masterKey)) return formatMasterRecoveryKey(masterKey);
  if (syncKey && isValidVaultKey(syncKey)) return formatRecoveryKey(syncKey);
  return '';
};

export const useSyncKeyStore = create<SyncKeyState>((set, get) => ({
  userId: null,
  status: 'idle',
  syncKey: null,
  masterKey: null,
  remoteRecord: null,
  updatedAt: 0,
  promptOpen: false,
  error: null,
  cloudIdByHash: {},
  hashByCloudId: {},

  initForUser: async (userId: string) => {
    if (!userId) return;
    const current = get();
    if (current.userId === userId && current.status === 'loading') return;

    const cached = readPersistedSyncKey(userId);
    if (cached) {
      set({
        userId,
        syncKey: cached.syncKey,
        updatedAt: cached.updatedAt,
        status: 'unlocked',
        promptOpen: false,
        error: null,
      });
    } else {
      persistSyncKey(null);
      set({
        userId,
        syncKey: null,
        masterKey: null,
        updatedAt: 0,
        remoteRecord: null,
        status: 'loading',
        error: null,
        cloudIdByHash: {},
        hashByCloudId: {},
      });
    }

    try {
      const remote = await pullSyncKey();
      if (get().userId !== userId) return;

      if (remote?.envelope) {
        const latestCached = readPersistedSyncKey(userId);
        if (latestCached) {
          set({
            remoteRecord: remote,
            syncKey: latestCached.syncKey,
            updatedAt: Math.max(latestCached.updatedAt, remote.updatedAt),
            status: 'unlocked',
            promptOpen: false,
            error: null,
          });
        } else {
          set({
            remoteRecord: remote,
            syncKey: null,
            masterKey: null,
            updatedAt: remote.updatedAt,
            status: 'needs_unlock',
            promptOpen: true,
            error: null,
          });
        }
        return;
      }

      const latestCached = readPersistedSyncKey(userId);
      if (latestCached) {
        set({
          remoteRecord: remote,
          syncKey: latestCached.syncKey,
          updatedAt: latestCached.updatedAt,
          status: 'unlocked',
          promptOpen: false,
          error: null,
        });
      } else {
        set({
          remoteRecord: null,
          syncKey: null,
          masterKey: null,
          updatedAt: 0,
          status: 'needs_setup',
          promptOpen: true,
          error: null,
        });
      }
    } catch (error) {
      if (get().userId !== userId) return;
      const latestCached = readPersistedSyncKey(userId);
      if (latestCached) {
        set({
          syncKey: latestCached.syncKey,
          status: 'unlocked',
          error: null,
        });
      } else {
        set({
          status: 'error',
          error: error instanceof Error ? error.message : 'Unable to load cloud encryption key',
        });
      }
    }
  },

  setupPassphrase: async (passphrase: string, existing?: ExistingSyncKeyMaterial) => {
    const state = get();
    if (!state.userId) throw new Error('Not authenticated');
    if (!isValidSyncPassphrase(passphrase)) {
      throw new Error('PIN must be at least 8 characters');
    }
    const { envelope, syncKey, masterKey, vaultKey } = await createWrappedSyncKey(passphrase, {
      masterKey: existing?.masterKey ?? state.masterKey,
      syncKey: existing?.syncKey ?? state.syncKey,
      vaultKey: existing?.vaultKey,
    });
    const updatedAt = nextUpdatedAt(Math.max(state.updatedAt, state.remoteRecord?.updatedAt ?? 0));
    const authoritative = await pushSyncKey({ envelope, updatedAt });
    const effectiveRecord = authoritative ?? { envelope, updatedAt };
    persistSyncKey({ userId: state.userId, syncKey, updatedAt: effectiveRecord.updatedAt });
    set({
      syncKey,
      masterKey: masterKey ?? null,
      remoteRecord: effectiveRecord,
      updatedAt: effectiveRecord.updatedAt,
      status: 'unlocked',
      error: null,
    });
    return {
      syncKey,
      masterKey,
      vaultKey,
      recoveryKey: formatBestRecoveryKey(masterKey, syncKey),
    };
  },

  unlockWithPassphrase: async (passphrase: string) => {
    const state = get();
    if (!state.userId || !state.remoteRecord?.envelope) return false;
    try {
      const { syncKey, masterKey } = await unwrapSyncKey(passphrase, state.remoteRecord.envelope);
      persistSyncKey({
        userId: state.userId,
        syncKey,
        updatedAt: state.remoteRecord.updatedAt,
      });
      set({
        syncKey,
        masterKey: masterKey ?? null,
        updatedAt: state.remoteRecord.updatedAt,
        status: 'unlocked',
        promptOpen: false,
        error: null,
      });
      return true;
    } catch {
      return false;
    }
  },

  changePassphrase: async (currentPassphrase: string, nextPassphrase: string) => {
    const state = get();
    if (!state.userId || !isValidSyncPassphrase(nextPassphrase)) return false;
    let activeSyncKey = state.syncKey;
    let activeMasterKey = state.masterKey;
    let activeVaultKey: string | undefined;
    if (state.remoteRecord?.envelope) {
      try {
        const unwrapped = await unwrapSyncKey(currentPassphrase, state.remoteRecord.envelope);
        activeSyncKey = unwrapped.syncKey;
        activeMasterKey = unwrapped.masterKey ?? activeMasterKey;
        activeVaultKey = unwrapped.vaultKey;
      } catch {
        return false;
      }
    }
    if (!activeSyncKey && !activeMasterKey) return false;
    const { envelope, syncKey, masterKey } = await createWrappedSyncKey(nextPassphrase, {
      masterKey: activeMasterKey,
      syncKey: activeSyncKey,
      vaultKey: activeVaultKey,
    });
    const updatedAt = nextUpdatedAt(Math.max(state.updatedAt, state.remoteRecord?.updatedAt ?? 0));
    const authoritative = await pushSyncKey({ envelope, updatedAt });
    const effectiveRecord = authoritative ?? { envelope, updatedAt };
    persistSyncKey({ userId: state.userId, syncKey, updatedAt: effectiveRecord.updatedAt });
    set({
      syncKey,
      masterKey: masterKey ?? null,
      remoteRecord: effectiveRecord,
      updatedAt: effectiveRecord.updatedAt,
      status: 'unlocked',
      error: null,
    });
    return true;
  },

  recoverWithRecoveryKey: async (recoveryKey: string, nextPassphrase: string) => {
    const state = get();
    if (!state.userId || !isValidSyncPassphrase(nextPassphrase)) return false;
    try {
      const { envelope, syncKey, masterKey } = await rewrapSyncKeyWithRecoveryKey(
        recoveryKey,
        nextPassphrase,
      );
      const updatedAt = nextUpdatedAt(
        Math.max(state.updatedAt, state.remoteRecord?.updatedAt ?? 0),
      );
      const authoritative = await pushSyncKey({ envelope, updatedAt });
      const effectiveRecord = authoritative ?? { envelope, updatedAt };
      persistSyncKey({ userId: state.userId, syncKey, updatedAt: effectiveRecord.updatedAt });
      set({
        syncKey,
        masterKey: masterKey ?? null,
        remoteRecord: effectiveRecord,
        updatedAt: effectiveRecord.updatedAt,
        status: 'unlocked',
        promptOpen: false,
        error: null,
      });
      return true;
    } catch {
      return false;
    }
  },

  revealRecoveryKeyWithPin: async (pin: string) => {
    const state = get();
    if (!state.remoteRecord?.envelope) {
      return formatBestRecoveryKey(state.masterKey, state.syncKey) || null;
    }
    try {
      const { syncKey, masterKey } = await unwrapSyncKey(pin, state.remoteRecord.envelope);
      if (masterKey) set({ masterKey });
      return formatBestRecoveryKey(masterKey, syncKey) || null;
    } catch {
      return null;
    }
  },

  getSyncCloudId: async (localBookHash: string) => {
    const state = get();
    if (!localBookHash || !state.syncKey) return null;
    const cached = state.cloudIdByHash[localBookHash];
    if (cached) return cached;
    const cloudId = await deriveHiddenCloudId(state.syncKey, localBookHash);
    set({
      cloudIdByHash: { ...get().cloudIdByHash, [localBookHash]: cloudId },
      hashByCloudId: { ...get().hashByCloudId, [cloudId]: localBookHash },
    });
    return cloudId;
  },

  setPromptOpen: (open: boolean) => set({ promptOpen: open }),

  clearMemorySecrets: () => set({ masterKey: null }),

  clearForLogout: () => {
    persistSyncKey(null);
    set({
      userId: null,
      status: 'idle',
      syncKey: null,
      masterKey: null,
      remoteRecord: null,
      updatedAt: 0,
      promptOpen: false,
      error: null,
      cloudIdByHash: {},
      hashByCloudId: {},
    });
  },
}));
