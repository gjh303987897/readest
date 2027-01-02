import { create } from 'zustand';

import {
  createPrivacyCredential,
  createUnlockedPrivacyEnvelope,
  decryptPrivacyEnvelope,
  decryptPrivacyEnvelopeWithKey,
  type EncryptedPrivacyEnvelope,
  encryptPrivacyPayload,
  isEncryptedPrivacyEnvelope,
  isPrivacyCredential,
  isValidPrivacyPin,
  type PrivacyCredential,
  unlockPrivacyEnvelope,
  verifyPrivacyPin,
} from '@/services/privacyService';
import {
  deriveHiddenCloudId,
  deriveMasterSubkey,
  generateVaultKey,
  isValidVaultKey,
  parseAnyRecoveryKey,
} from '@/services/vaultCrypto';
import { eventDispatcher } from '@/utils/event';

const STORAGE_KEY = 'readest-privacy-mode-v1';
const LOCK_SIGNAL_KEY = 'readest-privacy-lock-signal';
const BIOMETRIC_ENABLED_KEY = 'readest-privacy-biometric-enabled';
const AUTO_LOCK_MINUTES_KEY = 'readest-privacy-auto-lock-minutes';
const LOCK_ON_BACKGROUND_KEY = 'readest-privacy-lock-on-background';

export const PRIVACY_AUTO_LOCK_OPTIONS = [0, 1, 5, 15, 30, 60] as const;
export const DEFAULT_AUTO_LOCK_MINUTES = 15;
export const DEFAULT_LOCK_ON_BACKGROUND = true;

export const normalizeAutoLockMinutes = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(240, Math.max(1, Math.round(parsed)));
};

export interface PrivacyCloudRecord {
  envelope: EncryptedPrivacyEnvelope | null;
  updatedAt: number;
}

interface PersistedPrivacyState {
  syncUserId: string | null;
  credential: PrivacyCredential | null;
  hiddenBookHashes: string[];
  updatedAt: number;
  encryptedEnvelope: EncryptedPrivacyEnvelope | null;
  pendingCloudRecord: PrivacyCloudRecord | null;
  biometricEnabled: boolean;
  autoLockMinutes: number;
  lockOnBackground: boolean;
}

export interface SetPinOptions {
  vaultKey?: string | null;
  masterKey?: string | null;
  keepUnlocked?: boolean;
}

interface PrivacyState extends PersistedPrivacyState {
  isInitialized: boolean;
  hasPin: boolean;
  isUnlocked: boolean;
  isCloudUnlockRequired: boolean;
  encryptionKey: CryptoKey | null;
  vaultKey: string | null;
  masterKey: string | null;
  cloudIdByHash: Record<string, string>;
  hashByCloudId: Record<string, string>;
  setPin: (pin: string, options?: SetPinOptions) => Promise<void>;
  changePin: (currentPin: string, nextPin: string) => Promise<boolean>;
  resetPinWithRecoveryKey: (recoveryKey: string, nextPin: string) => Promise<boolean>;
  promotePendingCloudRecordWithPin: (pin: string, keepUnlocked?: boolean) => Promise<boolean>;
  removePin: (pin: string) => Promise<boolean>;
  unlock: (pin: string) => Promise<boolean>;
  unlockWithBiometric: () => Promise<boolean>;
  lock: () => void;
  hideBook: (hash: string) => Promise<void>;
  unhideBook: (hash: string) => Promise<void>;
  registerHiddenBookHash: (hash: string) => Promise<void>;
  getCloudId: (localBookHash: string) => Promise<string | null>;
  resolveLocalHash: (cloudId: string) => string | null;
  isBookHidden: (hash: string) => boolean;
  canAccessBook: (hash: string) => boolean;
  getCloudRecord: () => PrivacyCloudRecord | null;
  prepareSyncForUser: (userId: string) => void;
  applyCloudRecord: (record: PrivacyCloudRecord) => Promise<void>;
  setBiometricEnabled: (enabled: boolean) => void;
  setAutoLockMinutes: (minutes: number) => void;
  setLockOnBackground: (enabled: boolean) => void;
  hydrate: () => void;
}

const emptyPersistedState = (): PersistedPrivacyState => ({
  syncUserId: null,
  credential: null,
  hiddenBookHashes: [],
  updatedAt: 0,
  encryptedEnvelope: null,
  pendingCloudRecord: null,
  biometricEnabled: false,
  autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES,
  lockOnBackground: DEFAULT_LOCK_ON_BACKGROUND,
});

const isPrivacyCloudRecord = (value: unknown): value is PrivacyCloudRecord => {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<PrivacyCloudRecord>;
  return (
    typeof record.updatedAt === 'number' &&
    Number.isFinite(record.updatedAt) &&
    record.updatedAt > 0 &&
    (record.envelope === null || isEncryptedPrivacyEnvelope(record.envelope))
  );
};

const readPersistedState = (): PersistedPrivacyState => {
  if (typeof localStorage === 'undefined') return emptyPersistedState();
  try {
    const parsed = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? '',
    ) as Partial<PersistedPrivacyState>;
    const credential = isPrivacyCredential(parsed.credential) ? parsed.credential : null;
    const biometricEnabledRaw = localStorage.getItem(BIOMETRIC_ENABLED_KEY);
    const biometricEnabled = biometricEnabledRaw === 'true';
    const storedAutoLockRaw = localStorage.getItem(AUTO_LOCK_MINUTES_KEY);
    const autoLockMinutes =
      storedAutoLockRaw !== null
        ? normalizeAutoLockMinutes(storedAutoLockRaw)
        : parsed.autoLockMinutes !== undefined
          ? normalizeAutoLockMinutes(parsed.autoLockMinutes)
          : DEFAULT_AUTO_LOCK_MINUTES;
    const storedLockOnBgRaw = localStorage.getItem(LOCK_ON_BACKGROUND_KEY);
    const lockOnBackground =
      storedLockOnBgRaw !== null
        ? storedLockOnBgRaw === 'true'
        : typeof parsed.lockOnBackground === 'boolean'
          ? parsed.lockOnBackground
          : DEFAULT_LOCK_ON_BACKGROUND;
    return {
      syncUserId: typeof parsed.syncUserId === 'string' ? parsed.syncUserId : null,
      credential,
      hiddenBookHashes:
        credential && Array.isArray(parsed.hiddenBookHashes)
          ? [
              ...new Set(
                parsed.hiddenBookHashes.filter(
                  (hash): hash is string => typeof hash === 'string' && hash.length > 0,
                ),
              ),
            ]
          : [],
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
      encryptedEnvelope: isEncryptedPrivacyEnvelope(parsed.encryptedEnvelope)
        ? parsed.encryptedEnvelope
        : null,
      pendingCloudRecord: isPrivacyCloudRecord(parsed.pendingCloudRecord)
        ? parsed.pendingCloudRecord
        : null,
      biometricEnabled,
      autoLockMinutes,
      lockOnBackground,
    };
  } catch {
    return emptyPersistedState();
  }
};

const persistedFields = (state: PrivacyState): PersistedPrivacyState => ({
  syncUserId: state.syncUserId,
  credential: state.credential,
  hiddenBookHashes: state.hiddenBookHashes,
  updatedAt: state.updatedAt,
  encryptedEnvelope: state.encryptedEnvelope,
  pendingCloudRecord: state.pendingCloudRecord,
  biometricEnabled: Boolean(state.biometricEnabled),
  autoLockMinutes: normalizeAutoLockMinutes(state.autoLockMinutes ?? DEFAULT_AUTO_LOCK_MINUTES),
  lockOnBackground: state.lockOnBackground ?? DEFAULT_LOCK_ON_BACKGROUND,
});

const persist = (state: PersistedPrivacyState) => {
  if (typeof localStorage === 'undefined') return;
  // Never persist hiddenBookHashes in plaintext localStorage when an encrypted
  // envelope holds them; hidden books also live exclusively in vault_library.enc.
  const sanitized: PersistedPrivacyState = state.encryptedEnvelope
    ? { ...state, hiddenBookHashes: [] }
    : state;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitized));
  localStorage.setItem(BIOMETRIC_ENABLED_KEY, Boolean(state.biometricEnabled).toString());
  localStorage.setItem(
    AUTO_LOCK_MINUTES_KEY,
    String(normalizeAutoLockMinutes(state.autoLockMinutes ?? DEFAULT_AUTO_LOCK_MINUTES)),
  );
  localStorage.setItem(
    LOCK_ON_BACKGROUND_KEY,
    Boolean(state.lockOnBackground ?? DEFAULT_LOCK_ON_BACKGROUND).toString(),
  );
};

const buildCloudIdMaps = async (
  vaultKey: string | null,
  hashes: string[],
): Promise<{ cloudIdByHash: Record<string, string>; hashByCloudId: Record<string, string> }> => {
  if (!vaultKey || hashes.length === 0) {
    return { cloudIdByHash: {}, hashByCloudId: {} };
  }
  const cloudIdByHash: Record<string, string> = {};
  const hashByCloudId: Record<string, string> = {};
  await Promise.all(
    hashes.map(async (hash) => {
      const cloudId = await deriveHiddenCloudId(vaultKey, hash);
      cloudIdByHash[hash] = cloudId;
      hashByCloudId[cloudId] = hash;
    }),
  );
  return { cloudIdByHash, hashByCloudId };
};

const nextUpdatedAt = (previous: number) => Math.max(Date.now(), previous + 1);

const notifyPrivacyLock = (
  state: PrivacyState,
  hiddenBookHashes = state.hiddenBookHashes,
  blockAll = false,
) => {
  if (blockAll || (state.hasPin && state.isUnlocked)) {
    eventDispatcher.dispatchSync('privacy-lock-reader', { hiddenBookHashes, blockAll });
  }
};

const lockCurrentWindow = () => {
  const state = usePrivacyStore.getState();
  notifyPrivacyLock(state);
  usePrivacyStore.setState({
    isUnlocked: false,
    encryptionKey: null,
    vaultKey: null,
    masterKey: null,
    cloudIdByHash: {},
    hashByCloudId: {},
  });
};

const promoteCloudRecord = async (
  record: PrivacyCloudRecord,
  key: CryptoKey,
  keepUnlocked: boolean,
) => {
  if (!record.envelope) return;
  const payload = await decryptPrivacyEnvelopeWithKey(record.envelope, key);
  const state = usePrivacyStore.getState();
  const masterKey = payload.masterKey ?? state.masterKey ?? null;
  const vaultKey = payload.vaultKey ?? state.vaultKey ?? null;
  const maps = keepUnlocked
    ? await buildCloudIdMaps(vaultKey, payload.hiddenBookHashes)
    : { cloudIdByHash: {}, hashByCloudId: {} };
  const next: PersistedPrivacyState = {
    ...persistedFields(state),
    credential: payload.credential,
    hiddenBookHashes: payload.hiddenBookHashes,
    updatedAt: record.updatedAt,
    encryptedEnvelope: record.envelope,
    pendingCloudRecord: null,
  };
  persist(next);
  usePrivacyStore.setState({
    ...next,
    hasPin: true,
    isUnlocked: keepUnlocked,
    isCloudUnlockRequired: false,
    encryptionKey: keepUnlocked ? key : null,
    vaultKey: keepUnlocked ? vaultKey : null,
    masterKey: keepUnlocked ? masterKey : null,
    ...maps,
  });
};

export const usePrivacyStore = create<PrivacyState>((set, get) => ({
  ...emptyPersistedState(),
  isInitialized: false,
  hasPin: false,
  isUnlocked: false,
  isCloudUnlockRequired: false,
  encryptionKey: null,
  vaultKey: null,
  masterKey: null,
  cloudIdByHash: {},
  hashByCloudId: {},
  setPin: async (pin, options) => {
    const state = get();
    const credential = await createPrivacyCredential(pin);
    const hiddenBookHashes = state.hiddenBookHashes;
    const keepUnlocked = options?.keepUnlocked ?? true;
    let masterKey: string | null =
      options?.masterKey && isValidVaultKey(options.masterKey)
        ? options.masterKey
        : (state.masterKey ?? null);
    let vaultKey: string | null =
      options?.vaultKey && isValidVaultKey(options.vaultKey)
        ? options.vaultKey
        : (state.vaultKey ?? null);
    if (!masterKey && !vaultKey) {
      masterKey = generateVaultKey();
    }
    if (!vaultKey && masterKey) {
      vaultKey = await deriveMasterSubkey(masterKey, 'vault');
    }
    vaultKey ??= generateVaultKey();
    const { envelope, key } = await createUnlockedPrivacyEnvelope(pin, {
      credential,
      hiddenBookHashes,
      vaultKey,
      ...(masterKey ? { masterKey } : {}),
    });
    const maps = keepUnlocked
      ? await buildCloudIdMaps(vaultKey, hiddenBookHashes)
      : { cloudIdByHash: {}, hashByCloudId: {} };
    const next: PersistedPrivacyState = {
      ...persistedFields(state),
      credential,
      hiddenBookHashes,
      updatedAt: nextUpdatedAt(state.updatedAt),
      encryptedEnvelope: envelope,
      pendingCloudRecord: null,
    };
    persist(next);
    set({
      ...next,
      hasPin: true,
      isUnlocked: keepUnlocked,
      isCloudUnlockRequired: false,
      encryptionKey: keepUnlocked ? key : null,
      vaultKey: keepUnlocked ? vaultKey : null,
      masterKey: keepUnlocked ? masterKey : null,
      ...maps,
    });
  },
  changePin: async (currentPin, nextPin) => {
    const state = get();
    if (!state.credential || !(await verifyPrivacyPin(currentPin, state.credential))) return false;
    let vaultKey = state.vaultKey;
    let masterKey = state.masterKey;
    if ((!vaultKey || !masterKey) && state.encryptedEnvelope) {
      try {
        const existing = await decryptPrivacyEnvelope(currentPin, state.encryptedEnvelope);
        vaultKey ??= existing.vaultKey ?? null;
        masterKey ??= existing.masterKey ?? null;
      } catch {
        return false;
      }
    }
    if (!vaultKey && masterKey) {
      vaultKey = await deriveMasterSubkey(masterKey, 'vault');
    }
    vaultKey ??= generateVaultKey();
    const credential = await createPrivacyCredential(nextPin);
    const { envelope, key } = await createUnlockedPrivacyEnvelope(nextPin, {
      credential,
      hiddenBookHashes: state.hiddenBookHashes,
      vaultKey,
      ...(masterKey ? { masterKey } : {}),
    });
    const maps = await buildCloudIdMaps(vaultKey, state.hiddenBookHashes);
    const next: PersistedPrivacyState = {
      ...persistedFields(state),
      credential,
      hiddenBookHashes: state.hiddenBookHashes,
      updatedAt: nextUpdatedAt(state.updatedAt),
      encryptedEnvelope: envelope,
      pendingCloudRecord: null,
    };
    persist(next);
    set({
      ...next,
      hasPin: true,
      isUnlocked: true,
      isCloudUnlockRequired: false,
      encryptionKey: key,
      vaultKey,
      masterKey,
      ...maps,
    });
    return true;
  },
  resetPinWithRecoveryKey: async (recoveryKey, nextPin) => {
    const parsed = parseAnyRecoveryKey(recoveryKey);
    if (!parsed || !isValidPrivacyPin(nextPin)) return false;
    const masterKey = parsed.kind === 'master' ? parsed.key : null;
    const vaultKey =
      parsed.kind === 'master' ? await deriveMasterSubkey(parsed.key, 'vault') : parsed.key;
    const state = get();
    const credential = await createPrivacyCredential(nextPin);
    const { envelope, key } = await createUnlockedPrivacyEnvelope(nextPin, {
      credential,
      hiddenBookHashes: state.hiddenBookHashes,
      vaultKey,
      ...(masterKey ? { masterKey } : {}),
    });
    const maps = await buildCloudIdMaps(vaultKey, state.hiddenBookHashes);
    const next: PersistedPrivacyState = {
      ...persistedFields(state),
      credential,
      hiddenBookHashes: state.hiddenBookHashes,
      updatedAt: nextUpdatedAt(Math.max(state.updatedAt, state.pendingCloudRecord?.updatedAt ?? 0)),
      encryptedEnvelope: envelope,
      pendingCloudRecord: null,
    };
    persist(next);
    set({
      ...next,
      hasPin: true,
      isUnlocked: true,
      isCloudUnlockRequired: false,
      encryptionKey: key,
      vaultKey,
      masterKey,
      ...maps,
    });
    return true;
  },
  promotePendingCloudRecordWithPin: async (pin, keepUnlocked = false) => {
    const state = get();
    const pending = state.pendingCloudRecord;
    if (!pending?.envelope) return false;
    try {
      const { key } = await unlockPrivacyEnvelope(pin, pending.envelope);
      await promoteCloudRecord(pending, key, keepUnlocked);
      return true;
    } catch {
      return false;
    }
  },
  removePin: async (pin) => {
    const state = get();
    if (!state.credential || !(await verifyPrivacyPin(pin, state.credential))) return false;
    const next: PersistedPrivacyState = {
      ...emptyPersistedState(),
      syncUserId: state.syncUserId,
      updatedAt: nextUpdatedAt(state.updatedAt),
    };
    persist(next);
    set({
      ...next,
      hasPin: false,
      isUnlocked: false,
      isCloudUnlockRequired: false,
      encryptionKey: null,
      vaultKey: null,
      masterKey: null,
      cloudIdByHash: {},
      hashByCloudId: {},
    });
    return true;
  },
  unlock: async (pin) => {
    const state = get();
    try {
      if (state.pendingCloudRecord?.envelope) {
        const { payload, key } = await unlockPrivacyEnvelope(
          pin,
          state.pendingCloudRecord.envelope,
        );
        const masterKey = payload.masterKey ?? null;
        let vaultKey = payload.vaultKey;
        let envelope = state.pendingCloudRecord.envelope;
        let updatedAt = state.pendingCloudRecord.updatedAt;
        if (!vaultKey) {
          vaultKey = masterKey ? await deriveMasterSubkey(masterKey, 'vault') : generateVaultKey();
          envelope = await encryptPrivacyPayload(
            {
              credential: payload.credential,
              hiddenBookHashes: payload.hiddenBookHashes,
              vaultKey,
              ...(masterKey ? { masterKey } : {}),
            },
            key,
            envelope.kdf,
          );
          updatedAt = nextUpdatedAt(updatedAt);
        }
        const maps = await buildCloudIdMaps(vaultKey, payload.hiddenBookHashes);
        const next: PersistedPrivacyState = {
          ...persistedFields(state),
          credential: payload.credential,
          hiddenBookHashes: payload.hiddenBookHashes,
          updatedAt,
          encryptedEnvelope: envelope,
          pendingCloudRecord: null,
        };
        persist(next);
        set({
          ...next,
          hasPin: true,
          isUnlocked: true,
          isCloudUnlockRequired: false,
          encryptionKey: key,
          vaultKey,
          masterKey,
          ...maps,
        });
        return true;
      }

      if (!state.credential || !(await verifyPrivacyPin(pin, state.credential))) return false;
      if (state.encryptedEnvelope) {
        const { payload, key } = await unlockPrivacyEnvelope(pin, state.encryptedEnvelope);
        const masterKey = payload.masterKey ?? null;
        let vaultKey = payload.vaultKey;
        let envelope = state.encryptedEnvelope;
        let updatedAt = state.updatedAt;
        if (!vaultKey) {
          vaultKey = masterKey ? await deriveMasterSubkey(masterKey, 'vault') : generateVaultKey();
          envelope = await encryptPrivacyPayload(
            {
              credential: payload.credential,
              hiddenBookHashes: payload.hiddenBookHashes,
              vaultKey,
              ...(masterKey ? { masterKey } : {}),
            },
            key,
            envelope.kdf,
          );
          updatedAt = nextUpdatedAt(updatedAt);
        }
        const maps = await buildCloudIdMaps(vaultKey, payload.hiddenBookHashes);
        const next: PersistedPrivacyState = {
          ...persistedFields(state),
          hiddenBookHashes: payload.hiddenBookHashes,
          updatedAt,
          encryptedEnvelope: envelope,
        };
        persist(next);
        set({
          ...next,
          isUnlocked: true,
          encryptionKey: key,
          vaultKey,
          masterKey,
          ...maps,
        });
        return true;
      }

      const masterKey = generateVaultKey();
      const vaultKey = await deriveMasterSubkey(masterKey, 'vault');
      const { envelope, key } = await createUnlockedPrivacyEnvelope(pin, {
        credential: state.credential,
        hiddenBookHashes: state.hiddenBookHashes,
        vaultKey,
        masterKey,
      });
      const maps = await buildCloudIdMaps(vaultKey, state.hiddenBookHashes);
      const next = {
        ...persistedFields(state),
        updatedAt: nextUpdatedAt(state.updatedAt),
        encryptedEnvelope: envelope,
      };
      persist(next);
      set({ ...next, isUnlocked: true, encryptionKey: key, vaultKey, masterKey, ...maps });
      return true;
    } catch {
      return false;
    }
  },
  unlockWithBiometric: async () => {
    const state = get();
    if (!state.biometricEnabled || !state.hasPin) return false;

    try {
      const { biometricService } = await import('@/services/biometricService');
      const authenticated = await biometricService.authenticate({
        promptTitle: 'Unlock Privacy Mode',
        promptDescription: 'Authenticate to unlock privacy mode',
        allowDeviceCredential: true,
      });

      if (!authenticated) return false;

      // Biometric success - unlock the store
      // Note: For full security, we should store the encryption key in secure storage
      // For now, we just mark as unlocked which allows access to hidden books
      set({ isUnlocked: true });
      return true;
    } catch (error) {
      console.error('Biometric unlock failed:', error);
      return false;
    }
  },
  lock: () => {
    lockCurrentWindow();
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCK_SIGNAL_KEY, `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    }
  },
  hideBook: async (hash) => {
    const state = get();
    if (
      !state.hasPin ||
      !state.isUnlocked ||
      !state.credential ||
      !state.encryptionKey ||
      !state.encryptedEnvelope ||
      state.hiddenBookHashes.includes(hash)
    ) {
      return;
    }
    const vaultKey = state.vaultKey ?? generateVaultKey();
    const hiddenBookHashes = [...state.hiddenBookHashes, hash];
    const envelope = await encryptPrivacyPayload(
      {
        credential: state.credential,
        hiddenBookHashes,
        vaultKey,
        ...(state.masterKey ? { masterKey: state.masterKey } : {}),
      },
      state.encryptionKey,
      state.encryptedEnvelope.kdf,
    );
    const cloudId = await deriveHiddenCloudId(vaultKey, hash);
    const next = {
      ...persistedFields(state),
      hiddenBookHashes,
      updatedAt: nextUpdatedAt(state.updatedAt),
      encryptedEnvelope: envelope,
    };
    persist(next);
    set({
      ...next,
      vaultKey,
      cloudIdByHash: { ...state.cloudIdByHash, [hash]: cloudId },
      hashByCloudId: { ...state.hashByCloudId, [cloudId]: hash },
    });
  },
  unhideBook: async (hash) => {
    const state = get();
    if (
      !state.isUnlocked ||
      !state.credential ||
      !state.encryptionKey ||
      !state.encryptedEnvelope
    ) {
      return;
    }
    const hiddenBookHashes = state.hiddenBookHashes.filter((item) => item !== hash);
    if (hiddenBookHashes.length === state.hiddenBookHashes.length) return;
    const envelope = await encryptPrivacyPayload(
      {
        credential: state.credential,
        hiddenBookHashes,
        ...(state.vaultKey ? { vaultKey: state.vaultKey } : {}),
        ...(state.masterKey ? { masterKey: state.masterKey } : {}),
      },
      state.encryptionKey,
      state.encryptedEnvelope.kdf,
    );
    const nextCloudIdByHash = { ...state.cloudIdByHash };
    const removedCloudId = nextCloudIdByHash[hash];
    delete nextCloudIdByHash[hash];
    const nextHashByCloudId = { ...state.hashByCloudId };
    if (removedCloudId) delete nextHashByCloudId[removedCloudId];
    const next = {
      ...persistedFields(state),
      hiddenBookHashes,
      updatedAt: nextUpdatedAt(state.updatedAt),
      encryptedEnvelope: envelope,
    };
    persist(next);
    set({
      ...next,
      cloudIdByHash: nextCloudIdByHash,
      hashByCloudId: nextHashByCloudId,
    });
  },
  registerHiddenBookHash: async (hash) => {
    const state = get();
    if (!hash || state.hiddenBookHashes.includes(hash) || !state.vaultKey) return;
    if (state.isUnlocked && state.credential && state.encryptionKey && state.encryptedEnvelope) {
      await get().hideBook(hash);
      return;
    }
    const cloudId = await deriveHiddenCloudId(state.vaultKey, hash);
    set({
      hiddenBookHashes: [...state.hiddenBookHashes, hash],
      cloudIdByHash: { ...state.cloudIdByHash, [hash]: cloudId },
      hashByCloudId: { ...state.hashByCloudId, [cloudId]: hash },
    });
  },
  getCloudId: async (localBookHash) => {
    const state = get();
    if (!localBookHash || !state.vaultKey) return null;
    const cached = state.cloudIdByHash[localBookHash];
    if (cached) return cached;
    const cloudId = await deriveHiddenCloudId(state.vaultKey, localBookHash);
    set({
      cloudIdByHash: { ...get().cloudIdByHash, [localBookHash]: cloudId },
      hashByCloudId: { ...get().hashByCloudId, [cloudId]: localBookHash },
    });
    return cloudId;
  },
  resolveLocalHash: (cloudId) => get().hashByCloudId[cloudId.toLowerCase()] ?? null,
  isBookHidden: (hash) => get().hiddenBookHashes.includes(hash),
  canAccessBook: (hash) =>
    !get().isCloudUnlockRequired && (get().isUnlocked || !get().hiddenBookHashes.includes(hash)),
  getCloudRecord: () => {
    const state = get();
    if (state.pendingCloudRecord || state.updatedAt <= 0) return null;
    if (state.credential && !state.encryptedEnvelope) return null;
    return { envelope: state.encryptedEnvelope, updatedAt: state.updatedAt };
  },
  prepareSyncForUser: (userId) => {
    const state = get();
    if (!userId || state.syncUserId === userId) return;
    if (!state.syncUserId) {
      const next = { ...persistedFields(state), syncUserId: userId };
      persist(next);
      set({ syncUserId: userId });
      return;
    }

    notifyPrivacyLock(state, state.hiddenBookHashes, true);
    const next: PersistedPrivacyState = { ...emptyPersistedState(), syncUserId: userId };
    persist(next);
    set({
      ...next,
      hasPin: false,
      isUnlocked: false,
      isCloudUnlockRequired: false,
      encryptionKey: null,
      vaultKey: null,
      masterKey: null,
      cloudIdByHash: {},
      hashByCloudId: {},
    });
  },
  applyCloudRecord: async (record) => {
    if (!isPrivacyCloudRecord(record)) return;
    const state = get();
    const currentUpdatedAt = Math.max(state.updatedAt, state.pendingCloudRecord?.updatedAt ?? 0);
    if (record.updatedAt <= currentUpdatedAt) return;

    if (!record.envelope) {
      notifyPrivacyLock(state);
      const next: PersistedPrivacyState = {
        ...emptyPersistedState(),
        syncUserId: state.syncUserId,
        updatedAt: record.updatedAt,
      };
      persist(next);
      set({
        ...next,
        hasPin: false,
        isUnlocked: false,
        isCloudUnlockRequired: false,
        encryptionKey: null,
        vaultKey: null,
        masterKey: null,
        cloudIdByHash: {},
        hashByCloudId: {},
      });
      return;
    }

    if (state.isUnlocked && state.encryptionKey) {
      try {
        await promoteCloudRecord(record, state.encryptionKey, true);
        return;
      } catch {
        // A PIN change creates a new encryption key and requires explicit unlock.
      }
    }

    notifyPrivacyLock(state, state.hiddenBookHashes, true);
    const pendingState = { ...persistedFields(state), pendingCloudRecord: record };
    persist(pendingState);
    set({
      pendingCloudRecord: record,
      isUnlocked: false,
      isCloudUnlockRequired: true,
      hasPin: true,
      encryptionKey: null,
      vaultKey: null,
      masterKey: null,
      cloudIdByHash: {},
      hashByCloudId: {},
    });
  },
  setBiometricEnabled: (enabled) => {
    const state = get();
    const next = { ...persistedFields(state), biometricEnabled: enabled };
    persist(next);
    set({ biometricEnabled: enabled });
  },
  setAutoLockMinutes: (minutes) => {
    const normalized = normalizeAutoLockMinutes(minutes);
    const state = get();
    const next = { ...persistedFields(state), autoLockMinutes: normalized };
    persist(next);
    set({ autoLockMinutes: normalized });
  },
  setLockOnBackground: (enabled) => {
    const normalized = Boolean(enabled);
    const state = get();
    const next = { ...persistedFields(state), lockOnBackground: normalized };
    persist(next);
    set({ lockOnBackground: normalized });
  },
  hydrate: () => {
    const persisted = readPersistedState();
    notifyPrivacyLock(get(), persisted.hiddenBookHashes);
    set({
      ...persisted,
      isInitialized: true,
      hasPin: !!persisted.credential || !!persisted.pendingCloudRecord?.envelope,
      isUnlocked: false,
      isCloudUnlockRequired: !!persisted.pendingCloudRecord?.envelope,
      encryptionKey: null,
      vaultKey: null,
      masterKey: null,
      cloudIdByHash: {},
      hashByCloudId: {},
    });
  },
}));

export const initializePrivacyStore = () => {
  usePrivacyStore.getState().hydrate();
  if (typeof window === 'undefined') return () => {};
  const handleStorage = (event: StorageEvent) => {
    if (event.key === LOCK_SIGNAL_KEY) {
      lockCurrentWindow();
    } else if (event.key === STORAGE_KEY || event.key === null) {
      usePrivacyStore.getState().hydrate();
    }
  };
  const handleVisibility = () => {
    if (document.visibilityState === 'hidden') {
      const current = usePrivacyStore.getState();
      if (current.hasPin && current.isUnlocked && current.lockOnBackground) {
        current.lock();
      }
    }
  };

  let lastActivityAt = Date.now();
  let lastMoveTrackedAt = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleIdleCheck = () => {
    clearIdleTimer();
    const current = usePrivacyStore.getState();
    if (!current.hasPin || !current.isUnlocked || current.autoLockMinutes <= 0) {
      return;
    }
    const timeoutMs = current.autoLockMinutes * 60_000;
    const elapsedMs = Math.max(0, Date.now() - lastActivityAt);
    const remainingMs = timeoutMs - elapsedMs;
    if (remainingMs <= 0) {
      current.lock();
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      const latest = usePrivacyStore.getState();
      if (!latest.hasPin || !latest.isUnlocked || latest.autoLockMinutes <= 0) return;
      const latestTimeoutMs = latest.autoLockMinutes * 60_000;
      if (Date.now() - lastActivityAt >= latestTimeoutMs) {
        latest.lock();
      } else {
        scheduleIdleCheck();
      }
    }, remainingMs);
  };

  const recordActivity = () => {
    lastActivityAt = Date.now();
    if (idleTimer === null) {
      const current = usePrivacyStore.getState();
      if (current.hasPin && current.isUnlocked && current.autoLockMinutes > 0) {
        scheduleIdleCheck();
      }
    }
  };

  const handlePointerMove = () => {
    const now = Date.now();
    if (now - lastMoveTrackedAt >= 5_000) {
      lastMoveTrackedAt = now;
      recordActivity();
    }
  };

  const unsubscribeAutoLock = usePrivacyStore.subscribe((state, prev) => {
    if (
      state.isUnlocked !== prev.isUnlocked ||
      state.hasPin !== prev.hasPin ||
      state.autoLockMinutes !== prev.autoLockMinutes
    ) {
      if (state.isUnlocked && !prev.isUnlocked) {
        lastActivityAt = Date.now();
      }
      scheduleIdleCheck();
    }
  });
  scheduleIdleCheck();

  window.addEventListener('storage', handleStorage);
  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('pointerdown', recordActivity, { passive: true });
  window.addEventListener('keydown', recordActivity, { passive: true });
  window.addEventListener('wheel', recordActivity, { passive: true });
  window.addEventListener('touchstart', recordActivity, { passive: true });
  window.addEventListener('pointermove', handlePointerMove, { passive: true });
  window.addEventListener('focus', recordActivity);
  return () => {
    clearIdleTimer();
    unsubscribeAutoLock();
    window.removeEventListener('storage', handleStorage);
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('pointerdown', recordActivity);
    window.removeEventListener('keydown', recordActivity);
    window.removeEventListener('wheel', recordActivity);
    window.removeEventListener('touchstart', recordActivity);
    window.removeEventListener('pointermove', handlePointerMove);
    window.removeEventListener('focus', recordActivity);
  };
};
