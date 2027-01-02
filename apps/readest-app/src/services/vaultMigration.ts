import { EXTS } from '@/libs/document';
import { SyncClient } from '@/libs/sync';
import { getBookSearchDbPath } from '@/services/librarySearchIndex';
import {
  decryptVaultBytes,
  decryptVaultJson,
  deriveHiddenCloudId,
  encryptVaultBytes,
  encryptVaultJson,
} from '@/services/vaultCrypto';
import {
  getVaultBookDir,
  getVaultBookFilename,
  getVaultConfigFilename,
  getVaultCoverFilename,
  getVaultNavFilename,
  revokeHiddenCoverBlobUrl,
} from '@/services/vaultLocal';
import {
  drainPendingEncryptedBooks,
  getUnlockedSyncKey,
  purgeCloudBookData,
  type RawSyncBook,
  resolveCloudKeyForBook,
  stashPendingEncryptedBooks,
  tryDecryptSyncBookRecord,
} from '@/services/vaultSync';
import { useLibraryStore } from '@/store/libraryStore';
import { usePrivacyStore } from '@/store/privacyStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import type { Book, BookConfig } from '@/types/book';
import type { AppService } from '@/types/system';
import {
  getBookNavFilename,
  getConfigFilename,
  getCoverFilename,
  getDir,
  getLocalBookFilename,
} from '@/utils/book';
import { mergeBookRecords } from '@/utils/bookOrganization';
import { ClosableFile } from '@/utils/file';
import { isContentURI, isValidURL } from '@/utils/misc';
import { transformBookFromDB, transformBookmarkToBookNote } from '@/utils/transform';

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const hasFullFs = (appService: AppService | null | undefined): appService is AppService =>
  Boolean(
    appService &&
      typeof appService.exists === 'function' &&
      typeof appService.readFile === 'function' &&
      typeof appService.writeFile === 'function' &&
      typeof appService.createDir === 'function' &&
      typeof appService.deleteDir === 'function' &&
      typeof appService.openFile === 'function',
  );

const findPlainBookSource = async (
  appService: AppService,
  book: Book,
): Promise<{ path: string; base: 'Books' | 'None'; managed: boolean } | null> => {
  const managed = getLocalBookFilename(book);
  if (await appService.exists(managed, 'Books')) {
    return { path: managed, base: 'Books', managed: true };
  }
  if (book.filePath && !isValidURL(book.filePath)) {
    if (isContentURI(book.filePath) || (await appService.exists(book.filePath, 'None'))) {
      return { path: book.filePath, base: 'None', managed: false };
    }
  }
  try {
    const dir = getDir(book);
    if (await appService.exists(dir, 'Books')) {
      const files = await appService.readDirectory(dir, 'Books');
      const match = files.find((item) => item.path.endsWith(`.${EXTS[book.format]}`));
      if (match) {
        return { path: `${dir}/${match.path}`, base: 'Books', managed: true };
      }
    }
  } catch {
    // Ignore missing directory.
  }
  return null;
};

const syncMigratedBookRecord = async (
  book: Book,
  rawConfigJson: string | null,
  isLoggedIn: boolean,
): Promise<boolean> => {
  if (!isLoggedIn) return true;
  try {
    const syncClient = new SyncClient();
    const { filePath: _fp, altFilePaths: _alt, coverImageUrl: _cov, ...cleanBook } = book;
    const bookPush = await syncClient.pushChanges({ books: [cleanBook] });
    if (!bookPush) return false;

    if (rawConfigJson) {
      try {
        const parsed = JSON.parse(rawConfigJson) as Partial<BookConfig>;
        const configToPush: Partial<BookConfig> = {
          bookHash: book.hash,
          metaHash: book.metaHash,
          location: parsed.location,
          progress: parsed.progress,
          viewSettings: parsed.viewSettings,
          updatedAt: parsed.updatedAt ?? Date.now(),
        };
        const notesToPush = [
          ...(parsed.bookmarks ?? []).map((bookmark) =>
            transformBookmarkToBookNote(bookmark, book.hash, book.metaHash),
          ),
          ...(parsed.annotations ?? []).map((annotation) => ({
            ...annotation,
            bookHash: book.hash,
            metaHash: annotation.metaHash ?? book.metaHash,
            type: 'annotation' as const,
          })),
        ];
        if (configToPush.location || configToPush.progress || configToPush.viewSettings) {
          await syncClient.pushChanges({ configs: [configToPush] });
        }
        if (notesToPush.length > 0) {
          await syncClient.pushChanges({ notes: notesToPush });
        }
      } catch {
        // Ignore unparseable config during migration.
      }
    }
    return true;
  } catch (error) {
    console.warn('Failed to push migrated book sync data:', error);
    return false;
  }
};

export interface VaultMigrationOptions {
  appService?: AppService | null;
  isLoggedIn?: boolean;
}

/**
 * Hides a book in Privacy Mode and encrypts all of its local and cloud artifacts
 * (library entry, book binary, cover, config, nav, reading progress, bookmarks, annotations).
 */
export const migrateBookToVault = async (
  book: Book,
  options: VaultMigrationOptions = {},
): Promise<boolean> => {
  const { appService, isLoggedIn = false } = options;
  const privacy = usePrivacyStore.getState();
  await privacy.hideBook(book.hash);
  if (!usePrivacyStore.getState().isBookHidden(book.hash)) {
    return false;
  }

  await useReadingStatsStore.getState().migrateBookScope(book.hash, 'to-vault', { isLoggedIn });
  if (appService && typeof appService.deleteDatabase === 'function') {
    await appService.deleteDatabase(getBookSearchDbPath(book.hash), 'Books').catch(() => {});
  }

  const vaultKey = usePrivacyStore.getState().vaultKey;
  if (!vaultKey || !hasFullFs(appService)) {
    return true;
  }

  const cloudId = await deriveHiddenCloudId(vaultKey, book.hash);
  const wasUploaded = Boolean(book.uploadedAt);
  let rawConfigJson: string | null = null;
  let migratedBook: Book = { ...book, updatedAt: Date.now() };

  try {
    await appService.createDir(getVaultBookDir(cloudId), 'Books', true);

    const plainSource = await findPlainBookSource(appService, book);
    if (plainSource && !(await appService.exists(getVaultBookFilename(cloudId), 'Books'))) {
      const fileObj = await appService.openFile(plainSource.path, plainSource.base);
      try {
        const plainBytes = new Uint8Array(await fileObj.arrayBuffer());
        const encrypted = await encryptVaultBytes(vaultKey, cloudId, 'book', plainBytes);
        await appService.writeFile(
          getVaultBookFilename(cloudId),
          'Books',
          toArrayBuffer(encrypted),
        );
        migratedBook = {
          ...migratedBook,
          filePath: undefined,
          altFilePaths: undefined,
          downloadedAt: migratedBook.downloadedAt ?? Date.now(),
        };
      } finally {
        const closable = fileObj as ClosableFile;
        if (closable?.close) await closable.close();
      }
    }

    const plainCover = getCoverFilename(book);
    if (
      (await appService.exists(plainCover, 'Books')) &&
      !(await appService.exists(getVaultCoverFilename(cloudId), 'Books'))
    ) {
      const coverBuf = (await appService.readFile(plainCover, 'Books', 'binary')) as ArrayBuffer;
      const encryptedCover = await encryptVaultBytes(
        vaultKey,
        cloudId,
        'cover',
        new Uint8Array(coverBuf),
      );
      await appService.writeFile(
        getVaultCoverFilename(cloudId),
        'Books',
        toArrayBuffer(encryptedCover),
      );
    }

    const plainConfig = getConfigFilename(book);
    if (await appService.exists(plainConfig, 'Books')) {
      rawConfigJson = (await appService.readFile(plainConfig, 'Books', 'text')) as string;
      const encryptedConfig = await encryptVaultJson(
        vaultKey,
        cloudId,
        'local-config',
        'config',
        rawConfigJson,
      );
      await appService.writeFile(getVaultConfigFilename(cloudId), 'Books', encryptedConfig);
    }

    const plainNav = getBookNavFilename(book);
    if (await appService.exists(plainNav, 'Books')) {
      const rawNav = (await appService.readFile(plainNav, 'Books', 'text')) as string;
      try {
        const encryptedNav = await encryptVaultJson(
          vaultKey,
          cloudId,
          'local-nav',
          'nav',
          JSON.parse(rawNav),
        );
        await appService.writeFile(getVaultNavFilename(cloudId), 'Books', encryptedNav);
      } catch {
        // Ignore corrupt nav cache.
      }
    }

    // Scrub plaintext managed files and directory now that encrypted copies are safely on disk.
    const plainDir = getDir(book);
    if (plainDir !== cloudId) {
      const searchDbPath = getBookSearchDbPath(book.hash);
      const staleFiles = [
        plainSource?.managed ? plainSource.path : null,
        plainCover,
        plainConfig,
        plainNav,
        searchDbPath,
        `${searchDbPath}-wal`,
        `${searchDbPath}-shm`,
      ].filter((path): path is string => Boolean(path));
      for (const path of staleFiles) {
        if (
          typeof appService.deleteFile === 'function' &&
          (await appService.exists(path, 'Books'))
        ) {
          await appService.deleteFile(path, 'Books').catch(() => {});
        }
      }
      await appService.deleteDir(plainDir, 'Books', true).catch(() => {});
    }

    migratedBook.coverImageUrl = await appService.generateCoverImageUrl(migratedBook);

    // Update store and persist: saveLibraryBooks automatically removes hidden books
    // from plaintext library.json and stores them encrypted in vault_library.enc.
    const currentLibrary = useLibraryStore.getState().library;
    const nextLibrary = currentLibrary.map((item) =>
      item.hash === book.hash ? migratedBook : item,
    );
    useLibraryStore.getState().setLibrary(nextLibrary);
    await appService.saveLibraryBooks(nextLibrary);

    if (isLoggedIn) {
      let filesReady = true;
      if (wasUploaded && (await appService.exists(getVaultBookFilename(cloudId), 'Books'))) {
        try {
          await appService.uploadBook(migratedBook);
        } catch (error) {
          filesReady = false;
          console.warn('Failed to upload encrypted copy during hide migration:', error);
        }
      }
      const recordsSynced = await syncMigratedBookRecord(migratedBook, rawConfigJson, true);
      if (filesReady && recordsSynced) {
        // Permanently erase legacy plaintext records/files and any syncKey-encrypted copy.
        await purgeCloudBookData(book.hash);
        const syncKey = getUnlockedSyncKey();
        if (syncKey) {
          const syncCloudId = await deriveHiddenCloudId(syncKey, book.hash);
          if (syncCloudId !== cloudId) {
            await purgeCloudBookData(syncCloudId);
          }
        }
      }
    }
  } catch (error) {
    console.warn('Error during vault encryption migration:', error);
  }

  return true;
};

/**
 * Unhides a book from Privacy Mode, decrypting its local artifacts and migrating
 * cloud data back from its anonymous encrypted cloudId to its standard plaintext hash.
 */
export const migrateBookFromVault = async (
  book: Book,
  options: VaultMigrationOptions = {},
): Promise<boolean> => {
  const { appService, isLoggedIn = false } = options;
  const vaultKey = usePrivacyStore.getState().vaultKey;
  const cloudId = vaultKey ? await deriveHiddenCloudId(vaultKey, book.hash) : null;
  const wasUploaded = Boolean(book.uploadedAt);
  let rawConfigJson: string | null = null;

  if (vaultKey && cloudId && hasFullFs(appService)) {
    try {
      await appService.createDir(getDir(book), 'Books', true);

      const encBook = getVaultBookFilename(cloudId);
      if (await appService.exists(encBook, 'Books')) {
        const cipherBuf = (await appService.readFile(encBook, 'Books', 'binary')) as ArrayBuffer;
        const plainBytes = await decryptVaultBytes(
          vaultKey,
          cloudId,
          'book',
          new Uint8Array(cipherBuf),
        );
        await appService.writeFile(getLocalBookFilename(book), 'Books', toArrayBuffer(plainBytes));
      }

      const encCover = getVaultCoverFilename(cloudId);
      if (await appService.exists(encCover, 'Books')) {
        const cipherBuf = (await appService.readFile(encCover, 'Books', 'binary')) as ArrayBuffer;
        const plainCover = await decryptVaultBytes(
          vaultKey,
          cloudId,
          'cover',
          new Uint8Array(cipherBuf),
        );
        await appService.writeFile(getCoverFilename(book), 'Books', toArrayBuffer(plainCover));
      }

      const encConfig = getVaultConfigFilename(cloudId);
      if (await appService.exists(encConfig, 'Books')) {
        const cipherText = (await appService.readFile(encConfig, 'Books', 'text')) as string;
        rawConfigJson = await decryptVaultJson<string>(
          vaultKey,
          cloudId,
          'local-config',
          'config',
          cipherText,
        );
        await appService.writeFile(getConfigFilename(book), 'Books', rawConfigJson);
      }

      const encNav = getVaultNavFilename(cloudId);
      if (await appService.exists(encNav, 'Books')) {
        const cipherText = (await appService.readFile(encNav, 'Books', 'text')) as string;
        const nav = await decryptVaultJson<unknown>(
          vaultKey,
          cloudId,
          'local-nav',
          'nav',
          cipherText,
        );
        await appService.writeFile(getBookNavFilename(book), 'Books', JSON.stringify(nav));
      }

      revokeHiddenCoverBlobUrl(book.hash);
      const vaultDir = getVaultBookDir(cloudId);
      if (vaultDir !== getDir(book)) {
        for (const path of [encBook, encCover, encConfig, encNav]) {
          if (
            typeof appService.deleteFile === 'function' &&
            (await appService.exists(path, 'Books'))
          ) {
            await appService.deleteFile(path, 'Books').catch(() => {});
          }
        }
        await appService.deleteDir(vaultDir, 'Books', true).catch(() => {});
      }
    } catch (error) {
      console.warn('Error decrypting local vault files during unhide:', error);
    }
  }

  await usePrivacyStore.getState().unhideBook(book.hash);
  if (usePrivacyStore.getState().isBookHidden(book.hash)) {
    return false;
  }

  await useReadingStatsStore.getState().migrateBookScope(book.hash, 'from-vault', {
    isLoggedIn,
    previousVaultKey: vaultKey,
  });

  if (hasFullFs(appService)) {
    const unhiddenBook: Book = {
      ...book,
      updatedAt: Date.now(),
      coverImageUrl: await appService.generateCoverImageUrl(book),
    };
    const currentLibrary = useLibraryStore.getState().library;
    const nextLibrary = currentLibrary.map((item) =>
      item.hash === book.hash ? unhiddenBook : item,
    );
    useLibraryStore.getState().setLibrary(nextLibrary);
    await appService.saveLibraryBooks(nextLibrary);

    if (isLoggedIn) {
      let filesReady = true;
      if (wasUploaded && (await appService.exists(getLocalBookFilename(unhiddenBook), 'Books'))) {
        try {
          await appService.uploadBook(unhiddenBook);
        } catch (error) {
          filesReady = false;
          console.warn('Failed to upload plaintext copy during unhide migration:', error);
        }
      }
      const recordsSynced = await syncMigratedBookRecord(unhiddenBook, rawConfigJson, true);
      if (filesReady && recordsSynced && cloudId) {
        await purgeCloudBookData(cloudId);
      }
    }
  }

  return true;
};

/**
 * Decrypts and restores every currently hidden book back to normal storage
 * before disabling Privacy Mode so no encrypted files are orphaned.
 */
export const migrateAllBooksFromVault = async (
  options: VaultMigrationOptions = {},
): Promise<void> => {
  const { appService, isLoggedIn = false } = options;
  const hiddenHashes = [...(usePrivacyStore.getState().hiddenBookHashes ?? [])];
  if (hiddenHashes.length === 0) return;

  if (appService && hasFullFs(appService)) {
    await hydrateVaultOnUnlock(appService, isLoggedIn);
  }
  const libraryByHash = new Map(
    useLibraryStore.getState().library.map((item) => [item.hash, item]),
  );
  for (const hash of hiddenHashes) {
    const book = libraryByHash.get(hash);
    if (book) {
      await migrateBookFromVault(book, { appService, isLoggedIn });
    }
  }
};

export interface PublicMigrationProgress {
  completed: number;
  total: number;
  migrated: number;
  failed: number;
  currentTitle?: string;
}

export interface PublicMigrationOptions {
  signal?: AbortSignal;
  onProgress?: (progress: PublicMigrationProgress) => void;
}

/**
 * Migrates all existing non-hidden local/cloud books to syncKey-encrypted cloud
 * records and .enc files, then purges their legacy plaintext server copies.
 * Supports cancellation and per-book progress reporting.
 */
export const migrateAllPublicBooksToEncryptedSync = async (
  appService: AppService | null | undefined,
  options: PublicMigrationOptions = {},
): Promise<{ migrated: number; failed: number; total: number; cancelled: boolean }> => {
  const { signal, onProgress } = options;
  const syncKey = getUnlockedSyncKey();
  if (!syncKey || !hasFullFs(appService)) {
    return { migrated: 0, failed: 0, total: 0, cancelled: false };
  }

  const hiddenHashes = new Set(usePrivacyStore.getState().hiddenBookHashes ?? []);
  const books = useLibraryStore
    .getState()
    .library.filter((book) => !book.deletedAt && !book.cacheOnly && !hiddenHashes.has(book.hash));

  const total = books.length;
  let completed = 0;
  let migrated = 0;
  let failed = 0;

  onProgress?.({ completed: 0, total, migrated: 0, failed: 0 });

  for (const book of books) {
    if (signal?.aborted) {
      return { migrated, failed, total, cancelled: true };
    }
    onProgress?.({ completed, total, migrated, failed, currentTitle: book.title });
    try {
      let rawConfigJson: string | null = null;
      const cfgPath = getConfigFilename(book);
      if (await appService.exists(cfgPath, 'Books')) {
        rawConfigJson = (await appService.readFile(cfgPath, 'Books', 'text')) as string;
      }

      if (book.uploadedAt) {
        const plainSource = await findPlainBookSource(appService, book);
        if (!plainSource) {
          await appService.downloadBook(book, false, false, undefined, signal);
        }
        if (signal?.aborted) {
          return { migrated, failed, total, cancelled: true };
        }
        await appService.uploadBook(book, undefined, signal);
      }

      if (signal?.aborted) {
        return { migrated, failed, total, cancelled: true };
      }

      const recordsSynced = await syncMigratedBookRecord(book, rawConfigJson, true);
      if (recordsSynced) {
        await purgeCloudBookData(book.hash, signal);
        migrated += 1;
      } else {
        failed += 1;
      }
    } catch (error) {
      if (signal?.aborted) {
        return { migrated, failed, total, cancelled: true };
      }
      failed += 1;
      console.warn('Failed to migrate book to encrypted sync:', book.hash, error);
    }
    completed += 1;
    onProgress?.({ completed, total, migrated, failed, currentTitle: book.title });
  }
  return { migrated, failed, total, cancelled: Boolean(signal?.aborted) };
};

/**
 * Flushes local library changes that accumulated while the Security PIN was
 * locked or offline, pushing them encrypted once syncKey/vaultKey unlocks.
 */
export const flushPendingEncryptedLibraryPush = async (
  appService: AppService | null | undefined,
): Promise<number> => {
  const library = useLibraryStore.getState().library;
  if (library.length === 0) return 0;

  const lastSyncedAtBooks = useSettingsStore.getState().settings.lastSyncedAtBooks ?? 0;
  const candidates: Book[] = [];

  for (const book of library) {
    if (book.cacheOnly) continue;
    const bookSyncedAt = book.syncedAt ?? 0;
    const latestChange = Math.max(
      book.updatedAt ?? 0,
      book.deletedAt ?? 0,
      book.readingStatusUpdatedAt ?? 0,
      book.metadataUpdatedAt ?? 0,
    );
    const needsPush =
      !book.syncedAt || latestChange > bookSyncedAt || latestChange > lastSyncedAtBooks;
    if (!needsPush) continue;
    const resolved = await resolveCloudKeyForBook(book.hash);
    if (!resolved) continue;
    candidates.push(book);
  }

  if (candidates.length === 0) return 0;

  try {
    const syncClient = new SyncClient();
    const payloadBooks = candidates.map(
      ({ filePath: _fp, altFilePaths: _alt, coverImageUrl: _cov, ...rest }) => rest,
    );
    const result = await syncClient.pushChanges({ books: payloadBooks });
    if (!result?.books) return 0;

    const pushedHashes = new Set(candidates.map((b) => b.hash));
    const now = Date.now();
    const latestLibrary = useLibraryStore.getState().library;
    const updatedLibrary = latestLibrary.map((book) =>
      pushedHashes.has(book.hash) ? { ...book, syncedAt: now } : book,
    );
    useLibraryStore.getState().setLibrary(updatedLibrary);
    if (appService && typeof appService.saveLibraryBooks === 'function') {
      await appService.saveLibraryBooks(updatedLibrary);
    }
    return candidates.length;
  } catch (error) {
    console.warn('Failed to flush pending encrypted library changes on unlock:', error);
    return 0;
  }
};

/**
 * Rehydrates encrypted local vault books and any encrypted cloud book records
 * that arrived while either syncKey or vaultKey was locked, merging decrypted
 * entries into libraryStore and re-stashing records whose key is still locked.
 */
export const hydrateVaultOnUnlock = async (
  appService: AppService | null | undefined,
  isLoggedIn: boolean,
): Promise<void> => {
  const vaultKey = usePrivacyStore.getState().vaultKey;
  const syncKey =
    useSyncKeyStore.getState().status === 'unlocked' ? useSyncKeyStore.getState().syncKey : null;
  if ((!vaultKey && !syncKey) || !appService || typeof appService.loadLibraryBooks !== 'function') {
    return;
  }

  try {
    const diskBooks = vaultKey ? await appService.loadLibraryBooks() : [];
    const pendingEncrypted = drainPendingEncryptedBooks();
    const decryptedCloudBooks: Book[] = [];
    const stillLocked: RawSyncBook[] = [];

    for (const raw of pendingEncrypted) {
      const result = await tryDecryptSyncBookRecord(raw);
      if (result) {
        decryptedCloudBooks.push(transformBookFromDB(result.record));
      } else {
        stillLocked.push(raw);
      }
    }

    if (stillLocked.length > 0) {
      stashPendingEncryptedBooks(stillLocked);
    }

    if (
      isLoggedIn &&
      decryptedCloudBooks.length > 0 &&
      typeof appService.downloadBookCovers === 'function'
    ) {
      const toDownload = decryptedCloudBooks.filter((book) => !book.deletedAt && book.uploadedAt);
      if (toDownload.length > 0) {
        await appService.downloadBookCovers(toDownload, false);
      }
      for (const book of decryptedCloudBooks) {
        if (typeof appService.generateCoverImageUrl === 'function') {
          book.coverImageUrl = await appService.generateCoverImageUrl(book);
        }
      }
    }

    const current = useLibraryStore.getState().library;
    const byHash = new Map<string, Book>();
    for (const book of current) byHash.set(book.hash, book);
    for (const book of diskBooks) {
      const existing = byHash.get(book.hash);
      byHash.set(book.hash, existing ? mergeBookRecords(existing, book) : book);
    }
    for (const book of decryptedCloudBooks) {
      const existing = byHash.get(book.hash);
      byHash.set(
        book.hash,
        existing ? mergeBookRecords(existing, book) : { ...book, syncedAt: Date.now() },
      );
    }

    const merged = Array.from(byHash.values());
    useLibraryStore.getState().setLibrary(merged);
    if (decryptedCloudBooks.length > 0 && typeof appService.saveLibraryBooks === 'function') {
      await appService.saveLibraryBooks(merged);
    }
  } catch (error) {
    console.warn('Failed to rehydrate encrypted cloud books on unlock:', error);
  }
};
