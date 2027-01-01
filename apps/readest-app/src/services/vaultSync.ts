import type { SyncData, SyncResult } from '@/libs/sync';
import { getStoredBackendConnection } from '@/services/backendEndpoint';
import { getAPIBaseUrl } from '@/services/environment';
import { getRuntimeConfig } from '@/services/runtimeConfig';
import { decryptVaultJson, deriveHiddenCloudId, encryptVaultJson } from '@/services/vaultCrypto';
import { getUnlockedVaultKey, isBookHiddenInPrivacy } from '@/services/vaultLocal';
import { usePrivacyStore } from '@/store/privacyStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import type { Book, BookConfig, BookDataRecord, BookNote } from '@/types/book';
import type { DBBook, DBBookConfig, DBBookNote } from '@/types/records';
import { fetchWithAuth } from '@/utils/fetch';

const PENDING_ENCRYPTED_BOOKS_KEY = 'readest-vault-pending-books-v1';

export type RawSyncBook = DBBook & { synced_at?: string };

export interface ResolvedCloudKey {
  key: string;
  cloudId: string;
  scope: 'vault' | 'sync';
}

export interface EncryptedSyncBookWire {
  bookHash: string;
  encryptedPayload: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  uploadedAt: number | null;
  readingStatusUpdatedAt?: number | null;
  coverUpdatedAt?: number | null;
  metadataUpdatedAt?: number | null;
}

export interface EncryptedSyncConfigWire {
  bookHash: string;
  encryptedPayload: string;
  updatedAt: number;
  createdAt?: number;
  deletedAt?: number;
}

export interface EncryptedSyncNoteWire {
  bookHash: string;
  id: string;
  type: 'encrypted';
  encryptedPayload: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

interface EncryptedBookInner {
  hash: string;
  metaHash?: string;
  format: Book['format'];
  title: string;
  sourceTitle?: string;
  author: string;
  groupId?: string | null;
  groupName?: string | null;
  tags?: string[];
  progress?: [number, number];
  readingStatus?: Book['readingStatus'];
  readingStatusUpdatedAt?: number | null;
  coverHash?: string | null;
  coverUpdatedAt?: number | null;
  metadataUpdatedAt?: number | null;
  metadata?: Book['metadata'];
  createdAt?: number;
  updatedAt?: number;
  deletedAt?: number | null;
  uploadedAt?: number | null;
}

interface EncryptedConfigInner {
  bookHash: string;
  metaHash?: string;
  location?: string;
  xpointer?: string;
  progress?: [number, number];
  rsvpPosition?: string;
  searchConfig?: BookConfig['searchConfig'];
  viewSettings?: BookConfig['viewSettings'];
  createdAt?: number;
  updatedAt?: number;
  deletedAt?: number | null;
}

interface EncryptedNoteInner {
  bookHash: string;
  metaHash?: string;
  id: string;
  type: BookNote['type'];
  cfi?: string;
  xpointer0?: string;
  xpointer1?: string;
  text?: string;
  style?: BookNote['style'];
  color?: BookNote['color'];
  note?: string;
  page?: number;
  global?: boolean;
  createdAt?: number;
  updatedAt?: number;
  deletedAt?: number | null;
}

const toMillis = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const parsed = new Date(value).getTime();
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const toIsoOrNull = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return null;
};

export const isServerRequiringEncryptedSync = (): boolean =>
  Boolean(
    getStoredBackendConnection()?.requireEncryptedSync ?? getRuntimeConfig()?.requireEncryptedSync,
  );

export const getUnlockedSyncKey = (): string | null => {
  const state = useSyncKeyStore.getState();
  return state.status === 'unlocked' && state.syncKey ? state.syncKey : null;
};

/**
 * True when an authenticated session is waiting for the user to set up or unlock
 * their Cloud Encryption Passphrase (or server policy requires encryption and no
 * syncKey is available yet). Plaintext pushes are blocked while this is true.
 */
export const isSyncKeyPendingUnlock = (): boolean => {
  const state = useSyncKeyStore.getState();
  if (
    state.status === 'loading' ||
    state.status === 'needs_setup' ||
    state.status === 'needs_unlock' ||
    state.status === 'error'
  ) {
    return true;
  }
  return isServerRequiringEncryptedSync() && !getUnlockedSyncKey();
};

export const resolveCloudKeyForBook = async (
  localBookHash: string,
): Promise<ResolvedCloudKey | null> => {
  if (isBookHiddenInPrivacy(localBookHash)) {
    const vaultKey = getUnlockedVaultKey();
    if (!vaultKey) return null;
    const privacy = usePrivacyStore.getState();
    const cloudId =
      (typeof privacy.getCloudId === 'function' ? await privacy.getCloudId(localBookHash) : null) ??
      (await deriveHiddenCloudId(vaultKey, localBookHash));
    return { key: vaultKey, cloudId, scope: 'vault' };
  }
  const syncKey = getUnlockedSyncKey();
  if (!syncKey) return null;
  const syncState = useSyncKeyStore.getState();
  const cloudId =
    (await syncState.getSyncCloudId(localBookHash)) ??
    (await deriveHiddenCloudId(syncKey, localBookHash));
  return { key: syncKey, cloudId, scope: 'sync' };
};

const getCandidateDecryptKeys = (): Array<{ key: string; scope: 'vault' | 'sync' }> => {
  const keys: Array<{ key: string; scope: 'vault' | 'sync' }> = [];
  const vaultKey = getUnlockedVaultKey();
  if (vaultKey) keys.push({ key: vaultKey, scope: 'vault' });
  const syncKey = getUnlockedSyncKey();
  if (syncKey && syncKey !== vaultKey) keys.push({ key: syncKey, scope: 'sync' });
  return keys;
};

export const stashPendingEncryptedBooks = (records: RawSyncBook[]): void => {
  if (typeof localStorage === 'undefined' || records.length === 0) return;
  try {
    const existingRaw = localStorage.getItem(PENDING_ENCRYPTED_BOOKS_KEY);
    const existing: RawSyncBook[] = existingRaw ? JSON.parse(existingRaw) : [];
    const byCloudId = new Map<string, RawSyncBook>();
    for (const row of existing) {
      if (row?.book_hash && row?.encrypted_payload) byCloudId.set(row.book_hash, row);
    }
    for (const row of records) {
      if (!row?.book_hash || !row?.encrypted_payload) continue;
      const prev = byCloudId.get(row.book_hash);
      const prevStamp = Math.max(
        toMillis(prev?.synced_at) ?? 0,
        toMillis(prev?.updated_at) ?? 0,
        toMillis(prev?.deleted_at) ?? 0,
      );
      const nextStamp = Math.max(
        toMillis(row.synced_at) ?? 0,
        toMillis(row.updated_at) ?? 0,
        toMillis(row.deleted_at) ?? 0,
      );
      if (!prev || nextStamp >= prevStamp) {
        byCloudId.set(row.book_hash, row);
      }
    }
    localStorage.setItem(PENDING_ENCRYPTED_BOOKS_KEY, JSON.stringify([...byCloudId.values()]));
  } catch (error) {
    console.warn('Failed to stash pending encrypted sync books:', error);
  }
};

export const drainPendingEncryptedBooks = (): RawSyncBook[] => {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(PENDING_ENCRYPTED_BOOKS_KEY);
    if (!raw) return [];
    localStorage.removeItem(PENDING_ENCRYPTED_BOOKS_KEY);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RawSyncBook[]) : [];
  } catch {
    return [];
  }
};

export const clearPendingEncryptedBooks = (): void => {
  if (typeof localStorage === 'undefined') return;
  localStorage.removeItem(PENDING_ENCRYPTED_BOOKS_KEY);
};

export const encryptSyncBookRecord = async (
  book: Partial<Book & BookDataRecord>,
  key: string,
): Promise<EncryptedSyncBookWire> => {
  const raw = book as Record<string, unknown>;
  const localHash = book.hash || book.book_hash;
  if (!localHash) throw new Error('Missing book hash for encrypted sync');
  const cloudId = await deriveHiddenCloudId(key, localHash);
  const inner: EncryptedBookInner = {
    hash: localHash,
    metaHash: book.metaHash,
    format: (book.format ?? 'EPUB') as Book['format'],
    title: book.title ?? '',
    sourceTitle: book.sourceTitle,
    author: book.author ?? '',
    groupId: book.groupId ?? null,
    groupName: book.groupName ?? null,
    tags: book.tags,
    progress: book.progress,
    readingStatus: book.readingStatus,
    readingStatusUpdatedAt: book.readingStatusUpdatedAt,
    coverHash: book.coverHash,
    coverUpdatedAt: book.coverUpdatedAt,
    metadataUpdatedAt: book.metadataUpdatedAt,
    metadata: book.metadata,
    createdAt: book.createdAt ?? toMillis(raw['created_at']),
    updatedAt: book.updatedAt ?? toMillis(book.updated_at),
    deletedAt: book.deletedAt ?? toMillis(book.deleted_at) ?? null,
    uploadedAt: book.uploadedAt ?? toMillis(book.uploaded_at) ?? null,
  };
  const encryptedPayload = await encryptVaultJson(key, cloudId, 'book', cloudId, inner);
  return {
    bookHash: cloudId,
    encryptedPayload,
    createdAt: inner.createdAt ?? Date.now(),
    updatedAt: inner.updatedAt ?? Date.now(),
    deletedAt: inner.deletedAt ?? null,
    uploadedAt: inner.uploadedAt ?? null,
    ...(inner.readingStatusUpdatedAt !== undefined
      ? { readingStatusUpdatedAt: inner.readingStatusUpdatedAt }
      : {}),
    ...(inner.coverUpdatedAt !== undefined ? { coverUpdatedAt: inner.coverUpdatedAt } : {}),
    ...(inner.metadataUpdatedAt !== undefined
      ? { metadataUpdatedAt: inner.metadataUpdatedAt }
      : {}),
  };
};

export const decryptSyncBookRecord = async (
  record: RawSyncBook,
  key: string,
  scope: 'vault' | 'sync' = 'vault',
): Promise<RawSyncBook | null> => {
  if (!record.encrypted_payload) return record;
  const cloudId = record.book_hash.toLowerCase();
  try {
    const inner = await decryptVaultJson<EncryptedBookInner>(
      key,
      cloudId,
      'book',
      cloudId,
      record.encrypted_payload,
    );
    if (!inner?.hash) return null;
    const expectedCloudId = await deriveHiddenCloudId(key, inner.hash);
    if (expectedCloudId !== cloudId) {
      return null;
    }
    if (scope === 'vault') {
      const privacy = usePrivacyStore.getState();
      if (
        typeof privacy.registerHiddenBookHash === 'function' &&
        !privacy.isBookHidden(inner.hash)
      ) {
        void privacy.registerHiddenBookHash(inner.hash);
      }
    }
    return {
      user_id: record.user_id,
      book_hash: inner.hash,
      meta_hash: inner.metaHash,
      format: inner.format,
      title: inner.title,
      source_title: inner.sourceTitle,
      author: inner.author,
      group: inner.groupName ?? null,
      group_id: inner.groupId ?? null,
      group_name: inner.groupName ?? null,
      tags: inner.tags ?? null,
      progress: inner.progress,
      reading_status: inner.readingStatus ?? null,
      reading_status_updated_at:
        record.reading_status_updated_at ?? toIsoOrNull(inner.readingStatusUpdatedAt),
      cover_hash: inner.coverHash ?? null,
      cover_updated_at: record.cover_updated_at ?? toIsoOrNull(inner.coverUpdatedAt),
      metadata_updated_at: record.metadata_updated_at ?? toIsoOrNull(inner.metadataUpdatedAt),
      metadata: inner.metadata ? JSON.stringify(inner.metadata) : null,
      created_at: record.created_at ?? toIsoOrNull(inner.createdAt) ?? undefined,
      updated_at: record.updated_at ?? toIsoOrNull(inner.updatedAt) ?? undefined,
      deleted_at: record.deleted_at ?? toIsoOrNull(inner.deletedAt),
      uploaded_at: record.uploaded_at ?? toIsoOrNull(inner.uploadedAt),
      synced_at: record.synced_at,
    };
  } catch {
    return null;
  }
};

export const tryDecryptSyncBookRecord = async (
  record: RawSyncBook,
): Promise<{ record: RawSyncBook; scope: 'vault' | 'sync' } | null> => {
  for (const candidate of getCandidateDecryptKeys()) {
    const decrypted = await decryptSyncBookRecord(record, candidate.key, candidate.scope);
    if (decrypted) return { record: decrypted, scope: candidate.scope };
  }
  return null;
};

export const encryptSyncConfigRecord = async (
  config: Partial<BookConfig & BookDataRecord>,
  key: string,
): Promise<EncryptedSyncConfigWire> => {
  const raw = config as Record<string, unknown>;
  const localHash = config.bookHash || config.book_hash;
  if (!localHash) throw new Error('Missing bookHash for encrypted config sync');
  const cloudId = await deriveHiddenCloudId(key, localHash);
  const inner: EncryptedConfigInner = {
    bookHash: localHash,
    metaHash: config.metaHash,
    location: config.location,
    xpointer: typeof raw['xpointer'] === 'string' ? raw['xpointer'] : undefined,
    progress: config.progress,
    rsvpPosition: typeof raw['rsvpPosition'] === 'string' ? raw['rsvpPosition'] : undefined,
    searchConfig: config.searchConfig,
    viewSettings: config.viewSettings,
    createdAt: toMillis(raw['created_at']),
    updatedAt: config.updatedAt ?? toMillis(config.updated_at),
    deletedAt: toMillis(config.deleted_at) ?? null,
  };
  const encryptedPayload = await encryptVaultJson(key, cloudId, 'config', cloudId, inner);
  return {
    bookHash: cloudId,
    encryptedPayload,
    updatedAt: inner.updatedAt ?? Date.now(),
    ...(inner.createdAt ? { createdAt: inner.createdAt } : {}),
    ...(inner.deletedAt ? { deletedAt: inner.deletedAt } : {}),
  };
};

export const decryptSyncConfigRecord = async (
  record: DBBookConfig,
  key: string,
): Promise<DBBookConfig | null> => {
  if (!record.encrypted_payload) return record;
  const cloudId = record.book_hash.toLowerCase();
  try {
    const inner = await decryptVaultJson<EncryptedConfigInner>(
      key,
      cloudId,
      'config',
      cloudId,
      record.encrypted_payload,
    );
    if (!inner?.bookHash) return null;
    const expectedCloudId = await deriveHiddenCloudId(key, inner.bookHash);
    if (expectedCloudId !== cloudId) return null;
    return {
      user_id: record.user_id,
      book_hash: inner.bookHash,
      meta_hash: inner.metaHash,
      location: inner.location,
      progress: inner.progress ? JSON.stringify(inner.progress) : undefined,
      view_settings:
        inner.viewSettings !== undefined ? JSON.stringify(inner.viewSettings) : undefined,
      created_at: record.created_at ?? toIsoOrNull(inner.createdAt) ?? undefined,
      updated_at: record.updated_at ?? toIsoOrNull(inner.updatedAt) ?? undefined,
      deleted_at: record.deleted_at ?? toIsoOrNull(inner.deletedAt),
    };
  } catch {
    return null;
  }
};

export const encryptSyncNoteRecord = async (
  note: Partial<BookNote & BookDataRecord>,
  key: string,
): Promise<EncryptedSyncNoteWire> => {
  const raw = note as Record<string, unknown>;
  const localHash = note.bookHash || note.book_hash;
  if (!localHash || !note.id) throw new Error('Missing bookHash or note id for encrypted sync');
  const cloudId = await deriveHiddenCloudId(key, localHash);
  const inner: EncryptedNoteInner = {
    bookHash: localHash,
    metaHash: note.metaHash,
    id: note.id,
    type: note.type ?? 'annotation',
    cfi: note.cfi,
    xpointer0: note.xpointer0,
    xpointer1: note.xpointer1,
    text: note.text,
    style: note.style,
    color: note.color,
    note: note.note,
    page: note.page,
    global: note.global,
    createdAt: note.createdAt ?? toMillis(raw['created_at']),
    updatedAt: note.updatedAt ?? toMillis(note.updated_at),
    deletedAt: note.deletedAt ?? toMillis(note.deleted_at) ?? null,
  };
  const encryptedPayload = await encryptVaultJson(key, cloudId, 'note', note.id, inner);
  return {
    bookHash: cloudId,
    id: note.id,
    type: 'encrypted',
    encryptedPayload,
    createdAt: inner.createdAt ?? Date.now(),
    updatedAt: inner.updatedAt ?? Date.now(),
    deletedAt: inner.deletedAt ?? null,
  };
};

export const decryptSyncNoteRecord = async (
  record: DBBookNote,
  key: string,
): Promise<DBBookNote | null> => {
  if (!record.encrypted_payload) return record;
  const cloudId = record.book_hash.toLowerCase();
  try {
    const inner = await decryptVaultJson<EncryptedNoteInner>(
      key,
      cloudId,
      'note',
      record.id,
      record.encrypted_payload,
    );
    if (!inner?.bookHash || !inner.id) return null;
    const expectedCloudId = await deriveHiddenCloudId(key, inner.bookHash);
    if (expectedCloudId !== cloudId) return null;
    return {
      user_id: record.user_id,
      book_hash: inner.bookHash,
      meta_hash: inner.metaHash,
      id: record.id,
      type: inner.type,
      cfi: inner.cfi,
      xpointer0: inner.xpointer0,
      xpointer1: inner.xpointer1,
      text: inner.text,
      style: inner.style,
      color: inner.color,
      note: inner.note,
      page: inner.page,
      global: inner.global,
      created_at: record.created_at ?? toIsoOrNull(inner.createdAt) ?? undefined,
      updated_at: record.updated_at ?? toIsoOrNull(inner.updatedAt) ?? undefined,
      deleted_at: record.deleted_at ?? toIsoOrNull(inner.deletedAt),
    };
  } catch {
    return null;
  }
};

export const prepareSyncPayloadForPush = async (payload: SyncData): Promise<SyncData> => {
  const vaultKey = getUnlockedVaultKey();
  const syncKey = getUnlockedSyncKey();
  const blockPlaintext = isSyncKeyPendingUnlock();
  const next: SyncData = {};

  if (payload.books) {
    const outBooks: SyncData['books'] = [];
    for (const book of payload.books) {
      const localHash = book.hash || book.book_hash;
      if (!localHash) {
        if (!syncKey && !blockPlaintext) outBooks.push(book);
        continue;
      }
      if (isBookHiddenInPrivacy(localHash)) {
        if (!vaultKey) continue;
        outBooks.push(
          (await encryptSyncBookRecord(book, vaultKey)) as NonNullable<SyncData['books']>[number],
        );
      } else if (syncKey) {
        outBooks.push(
          (await encryptSyncBookRecord(book, syncKey)) as NonNullable<SyncData['books']>[number],
        );
      } else if (!blockPlaintext) {
        outBooks.push(book);
      }
    }
    next.books = outBooks;
  }

  if (payload.configs) {
    const outConfigs: SyncData['configs'] = [];
    for (const config of payload.configs) {
      const localHash = config.bookHash || config.book_hash;
      if (!localHash) {
        if (!syncKey && !blockPlaintext) outConfigs.push(config);
        continue;
      }
      if (isBookHiddenInPrivacy(localHash)) {
        if (!vaultKey) continue;
        outConfigs.push(
          (await encryptSyncConfigRecord(config, vaultKey)) as NonNullable<
            SyncData['configs']
          >[number],
        );
      } else if (syncKey) {
        outConfigs.push(
          (await encryptSyncConfigRecord(config, syncKey)) as NonNullable<
            SyncData['configs']
          >[number],
        );
      } else if (!blockPlaintext) {
        outConfigs.push(config);
      }
    }
    next.configs = outConfigs;
  }

  if (payload.notes) {
    const outNotes: SyncData['notes'] = [];
    for (const note of payload.notes) {
      const localHash = note.bookHash || note.book_hash;
      if (!localHash) {
        if (!syncKey && !blockPlaintext) outNotes.push(note);
        continue;
      }
      if (isBookHiddenInPrivacy(localHash)) {
        if (!vaultKey) continue;
        outNotes.push(
          (await encryptSyncNoteRecord(note, vaultKey)) as unknown as NonNullable<
            SyncData['notes']
          >[number],
        );
      } else if (syncKey) {
        outNotes.push(
          (await encryptSyncNoteRecord(note, syncKey)) as unknown as NonNullable<
            SyncData['notes']
          >[number],
        );
      } else if (!blockPlaintext) {
        outNotes.push(note);
      }
    }
    next.notes = outNotes;
  }

  return next;
};

export const decryptSyncResult = async (result: SyncResult): Promise<SyncResult> => {
  const candidates = getCandidateDecryptKeys();
  const undecryptedBooks: RawSyncBook[] = [];

  const books = result.books
    ? (
        await Promise.all(
          result.books.map(async (raw) => {
            const dbBook = raw as unknown as RawSyncBook;
            if (!dbBook.encrypted_payload) return raw;
            const decrypted = await tryDecryptSyncBookRecord(dbBook);
            if (!decrypted) {
              undecryptedBooks.push(dbBook);
              // Keep the opaque encrypted row so pullBooksPaged preserves page size and
              // cursor progress; useSync skips undecrypted rows when building syncedBooks.
              return raw;
            }
            return decrypted.record as unknown as NonNullable<SyncResult['books']>[number];
          }),
        )
      ).filter((item): item is NonNullable<SyncResult['books']>[number] => item !== null)
    : result.books;

  if (undecryptedBooks.length > 0) {
    stashPendingEncryptedBooks(undecryptedBooks);
  }

  const configs = result.configs
    ? (
        await Promise.all(
          result.configs.map(async (raw) => {
            const dbConfig = raw as unknown as DBBookConfig;
            if (!dbConfig.encrypted_payload) return raw;
            for (const candidate of candidates) {
              const decrypted = await decryptSyncConfigRecord(dbConfig, candidate.key);
              if (decrypted) {
                return decrypted as unknown as NonNullable<SyncResult['configs']>[number];
              }
            }
            return null;
          }),
        )
      ).filter((item): item is NonNullable<SyncResult['configs']>[number] => item !== null)
    : result.configs;

  const notes = result.notes
    ? (
        await Promise.all(
          result.notes.map(async (raw) => {
            const dbNote = raw as unknown as DBBookNote;
            if (!dbNote.encrypted_payload) return raw;
            for (const candidate of candidates) {
              const decrypted = await decryptSyncNoteRecord(dbNote, candidate.key);
              if (decrypted) {
                return decrypted as unknown as NonNullable<SyncResult['notes']>[number];
              }
            }
            return null;
          }),
        )
      ).filter((item): item is NonNullable<SyncResult['notes']>[number] => item !== null)
    : result.notes;

  return { books, configs, notes };
};

export const purgeCloudBookData = async (
  bookHash: string,
  signal?: AbortSignal,
): Promise<boolean> => {
  try {
    const response = await fetchWithAuth(
      `${getAPIBaseUrl()}/sync/book/${encodeURIComponent(bookHash.toLowerCase())}`,
      {
        method: 'DELETE',
        signal,
      },
    );
    return response.ok;
  } catch (error) {
    if (signal?.aborted) throw error;
    console.warn('Failed to purge cloud book data:', error);
    return false;
  }
};
