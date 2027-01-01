import { AppService, FileSystem, BaseDir, DeleteAction } from '@/types/system';
import { Book } from '@/types/book';
import {
  getDir,
  getLocalBookFilename,
  getRemoteBookFilename,
  getCoverFilename,
} from '@/utils/book';
import {
  downloadFile,
  uploadFile,
  deleteFile as deleteCloudFile,
  createProgressHandler,
  batchGetDownloadUrls,
} from '@/libs/storage';
import { ClosableFile } from '@/utils/file';
import { ProgressHandler } from '@/utils/transfer';
import { CLOUD_BOOKS_SUBDIR } from './constants';
import { isBookFileContentSource, resolveBookContentSource } from './bookContent';
import { decryptVaultBytes, encryptVaultBytes } from './vaultCrypto';
import {
  getActiveVaultContext,
  getVaultBookDir,
  getVaultBookFilename,
  getVaultCoverFilename,
  isBookHiddenInPrivacy,
  revokeHiddenCoverBlobUrl,
  writeEncryptedBookBytes,
  writeEncryptedCoverBytes,
} from './vaultLocal';
import {
  isServerRequiringEncryptedSync,
  isSyncKeyPendingUnlock,
  resolveCloudKeyForBook,
} from './vaultSync';

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

export async function deleteBook(
  fs: FileSystem,
  book: Book,
  deleteAction: DeleteAction,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const isHidden = isBookHiddenInPrivacy(book.hash);
  const vault = isHidden ? await getActiveVaultContext(book.hash) : null;
  if (deleteAction === 'local' || deleteAction === 'both' || deleteAction === 'purge') {
    if (vault) {
      revokeHiddenCoverBlobUrl(book.hash);
      const encBook = getVaultBookFilename(vault.cloudId);
      const encCover = getVaultCoverFilename(vault.cloudId);
      if (deleteAction === 'purge') {
        const dir = getVaultBookDir(vault.cloudId);
        if (await fs.exists(dir, 'Books')) {
          await fs.removeDir(dir, 'Books', true);
        }
      } else {
        if (await fs.exists(encBook, 'Books')) {
          await fs.removeFile(encBook, 'Books');
        }
        if (deleteAction === 'both' && (await fs.exists(encCover, 'Books'))) {
          await fs.removeFile(encCover, 'Books');
        }
      }
    }
    const source = await resolveBookContentSource(fs, book);
    // Only remove files Readest itself created. A 'managed' source lives under
    // our Books/<hash>/ dir (a copy we made on import), so it is ours to delete.
    // An 'external' source is the user's own file at a user-controlled location
    // (book.filePath, base 'None') — e.g. a "Read books in place" import or a
    // transiently-opened file. Deleting a book from Readest must NEVER remove
    // that source file; doing so silently destroyed users' originals.
    if (source.kind === 'managed' && deleteAction !== 'purge') {
      // Purge wipes the whole directory below, so skip the per-file removal.
      if (await fs.exists(source.path, source.base)) {
        await fs.removeFile(source.path, source.base);
      }
    }

    // Purge erases the entire app-generated Books/<hash>/ directory, including
    // the managed book, cover, reading progress and navigation cache.
    // In-place books keep their external
    // source file untouched; this only clears Readest's own sidecar dir.
    if (deleteAction === 'purge') {
      const dir = getDir(book);
      if (await fs.exists(dir, 'Books')) {
        await fs.removeDir(dir, 'Books', true);
      }
    }

    if (deleteAction === 'both' && (await fs.exists(getCoverFilename(book), 'Books'))) {
      await fs.removeFile(getCoverFilename(book), 'Books');
    }
    if (deleteAction === 'local' || deleteAction === 'purge') {
      // Mirror 'local': mark not-downloaded but leave the tombstone (deletedAt)
      // to the caller. The page's handleBookDelete sets deletedAt and queues the
      // cloud deletion for purge, exactly as it does for the 'both' action.
      book.downloadedAt = null;
    } else {
      book.deletedAt = Date.now();
      book.downloadedAt = null;
      book.coverDownloadedAt = null;
    }
  }
  if ((deleteAction === 'cloud' || deleteAction === 'both') && book.uploadedAt) {
    const cloudKey = vault
      ? { key: vault.vaultKey, cloudId: vault.cloudId, scope: 'vault' as const }
      : await resolveCloudKeyForBook(book.hash);
    const fps = cloudKey
      ? [getVaultBookFilename(cloudKey.cloudId), getVaultCoverFilename(cloudKey.cloudId)]
      : [getRemoteBookFilename(book), getCoverFilename(book)];
    if (cloudKey && cloudKey.scope === 'sync') {
      // Also clean up any legacy plaintext cloud copies best-effort.
      fps.push(getRemoteBookFilename(book), getCoverFilename(book));
    }
    for (const fp of fps) {
      if (!fp) continue;
      const cfp = `${CLOUD_BOOKS_SUBDIR}/${fp}`;
      try {
        await deleteCloudFile(cfp, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        console.log('Failed to delete uploaded file:', error);
      }
    }
    signal?.throwIfAborted();
    book.uploadedAt = null;
  }
}

export async function uploadFileToCloud(
  fs: FileSystem,
  resolveFilePath: (path: string, base: BaseDir) => Promise<string>,
  lfp: string,
  cfp: string,
  base: BaseDir,
  handleProgress: ProgressHandler,
  hash: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  console.log('Uploading file:', lfp, 'to', cfp);
  const file = await fs.openFile(lfp, base, cfp);
  try {
    const localFullpath = await resolveFilePath(lfp, base);
    await uploadFile(file, localFullpath, handleProgress, hash, signal);
  } finally {
    const f = file as ClosableFile;
    if (f && f.close) await f.close();
  }
}

export async function uploadBook(
  fs: FileSystem,
  resolveFilePath: (path: string, base: BaseDir) => Promise<string>,
  book: Book,
  onProgress?: ProgressHandler,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const completedFiles = { count: 0 };

  if (isBookHiddenInPrivacy(book.hash)) {
    const vault = await getActiveVaultContext(book.hash);
    if (!vault) {
      throw new Error('Unlock Privacy Mode to upload hidden books');
    }
    const encCoverPath = getVaultCoverFilename(vault.cloudId);
    const encBookPath = getVaultBookFilename(vault.cloudId);

    if (
      !(await fs.exists(encCoverPath, 'Books')) &&
      (await fs.exists(getCoverFilename(book), 'Books'))
    ) {
      const coverBuf = (await fs.readFile(
        getCoverFilename(book),
        'Books',
        'binary',
      )) as ArrayBuffer;
      await writeEncryptedCoverBytes(fs, vault.cloudId, vault.vaultKey, new Uint8Array(coverBuf));
    }
    if (!(await fs.exists(encBookPath, 'Books'))) {
      const plainSource = await resolveBookContentSource(fs, book);
      if (!isBookFileContentSource(plainSource)) {
        throw new Error('Book file not uploaded');
      }
      const fileobj = await fs.openFile(plainSource.path, plainSource.base);
      try {
        await writeEncryptedBookBytes(
          fs,
          vault.cloudId,
          vault.vaultKey,
          new Uint8Array(await fileobj.arrayBuffer()),
        );
      } finally {
        const f = fileobj as ClosableFile;
        if (f && f.close) await f.close();
      }
    }

    const coverExist = await fs.exists(encCoverPath, 'Books');
    const handleProgress = createProgressHandler(coverExist ? 2 : 1, completedFiles, onProgress);

    if (coverExist) {
      await uploadFileToCloud(
        fs,
        resolveFilePath,
        encCoverPath,
        `${CLOUD_BOOKS_SUBDIR}/${encCoverPath}`,
        'Books',
        handleProgress,
        vault.cloudId,
        signal,
      );
      completedFiles.count++;
    }

    await uploadFileToCloud(
      fs,
      resolveFilePath,
      encBookPath,
      `${CLOUD_BOOKS_SUBDIR}/${encBookPath}`,
      'Books',
      handleProgress,
      vault.cloudId,
      signal,
    );
    completedFiles.count++;

    signal?.throwIfAborted();
    book.deletedAt = null;
    book.updatedAt = Date.now();
    book.uploadedAt = Date.now();
    book.downloadedAt = Date.now();
    book.coverDownloadedAt = Date.now();
    return;
  }

  if (isSyncKeyPendingUnlock()) {
    throw new Error('Unlock cloud encryption before uploading books');
  }

  const syncCloudKey = await resolveCloudKeyForBook(book.hash);
  if (syncCloudKey && syncCloudKey.scope === 'sync') {
    let bookSource = await resolveBookContentSource(fs, book);
    if (bookSource.kind === 'url') {
      const fileobj = await fs.openFile(bookSource.path, bookSource.base);
      await fs.writeFile(getLocalBookFilename(book), 'Books', await fileobj.arrayBuffer());
      const f = fileobj as ClosableFile;
      if (f && f.close) await f.close();
      bookSource = { kind: 'managed', path: getLocalBookFilename(book), base: 'Books' };
    }
    if (!isBookFileContentSource(bookSource)) {
      throw new Error('Book file not uploaded');
    }

    const coverExist = await fs.exists(getCoverFilename(book), 'Books');
    const handleProgress = createProgressHandler(coverExist ? 2 : 1, completedFiles, onProgress);
    const tempCoverPath = `sync-upload-${syncCloudKey.cloudId}-cover.enc`;
    const tempBookPath = `sync-upload-${syncCloudKey.cloudId}-book.enc`;

    try {
      if (coverExist) {
        const coverBuf = (await fs.readFile(
          getCoverFilename(book),
          'Books',
          'binary',
        )) as ArrayBuffer;
        const encryptedCover = await encryptVaultBytes(
          syncCloudKey.key,
          syncCloudKey.cloudId,
          'cover',
          new Uint8Array(coverBuf),
        );
        await fs.writeFile(tempCoverPath, 'Temp', toArrayBuffer(encryptedCover));
        await uploadFileToCloud(
          fs,
          resolveFilePath,
          tempCoverPath,
          `${CLOUD_BOOKS_SUBDIR}/${getVaultCoverFilename(syncCloudKey.cloudId)}`,
          'Temp',
          handleProgress,
          syncCloudKey.cloudId,
          signal,
        );
        completedFiles.count++;
      }

      const plainFile = await fs.openFile(bookSource.path, bookSource.base);
      let plainBytes: Uint8Array;
      try {
        plainBytes = new Uint8Array(await plainFile.arrayBuffer());
      } finally {
        const closable = plainFile as ClosableFile;
        if (closable?.close) await closable.close();
      }
      const encryptedBook = await encryptVaultBytes(
        syncCloudKey.key,
        syncCloudKey.cloudId,
        'book',
        plainBytes,
      );
      await fs.writeFile(tempBookPath, 'Temp', toArrayBuffer(encryptedBook));
      await uploadFileToCloud(
        fs,
        resolveFilePath,
        tempBookPath,
        `${CLOUD_BOOKS_SUBDIR}/${getVaultBookFilename(syncCloudKey.cloudId)}`,
        'Temp',
        handleProgress,
        syncCloudKey.cloudId,
        signal,
      );
      completedFiles.count++;
    } finally {
      await fs.removeFile(tempCoverPath, 'Temp').catch(() => {});
      await fs.removeFile(tempBookPath, 'Temp').catch(() => {});
    }

    signal?.throwIfAborted();
    book.deletedAt = null;
    book.updatedAt = Date.now();
    book.uploadedAt = Date.now();
    book.downloadedAt = Date.now();
    book.coverDownloadedAt = Date.now();
    return;
  }

  const coverExist = await fs.exists(getCoverFilename(book), 'Books');

  let bookSource = await resolveBookContentSource(fs, book);
  if (bookSource.kind === 'url') {
    const fileobj = await fs.openFile(bookSource.path, bookSource.base);
    await fs.writeFile(getLocalBookFilename(book), 'Books', await fileobj.arrayBuffer());
    const f = fileobj as ClosableFile;
    if (f && f.close) {
      await f.close();
    }
    bookSource = { kind: 'managed', path: getLocalBookFilename(book), base: 'Books' };
  }

  if (!isBookFileContentSource(bookSource)) {
    throw new Error('Book file not uploaded');
  }

  const toUploadFpCount = coverExist ? 2 : 1;
  const handleProgress = createProgressHandler(toUploadFpCount, completedFiles, onProgress);

  if (coverExist) {
    const lfp = getCoverFilename(book);
    const cfp = `${CLOUD_BOOKS_SUBDIR}/${getCoverFilename(book)}`;
    await uploadFileToCloud(
      fs,
      resolveFilePath,
      lfp,
      cfp,
      'Books',
      handleProgress,
      book.hash,
      signal,
    );
    completedFiles.count++;
  }

  const cfp = `${CLOUD_BOOKS_SUBDIR}/${getRemoteBookFilename(book)}`;
  await uploadFileToCloud(
    fs,
    resolveFilePath,
    bookSource.path,
    cfp,
    bookSource.base,
    handleProgress,
    book.hash,
    signal,
  );
  completedFiles.count++;

  signal?.throwIfAborted();
  book.deletedAt = null;
  book.updatedAt = Date.now();
  book.uploadedAt = Date.now();
  book.downloadedAt = Date.now();
  book.coverDownloadedAt = Date.now();
}

export async function downloadCloudFile(
  appService: AppService,
  localBooksDir: string,
  lfp: string,
  cfp: string,
  onProgress: ProgressHandler,
  signal?: AbortSignal,
): Promise<void> {
  console.log('Downloading file:', cfp, 'to', lfp);
  const dstPath = `${localBooksDir}/${lfp}`;
  await downloadFile({ appService, cfp, dst: dstPath, onProgress, signal });
}

export async function downloadBookCovers(
  appService: AppService,
  fs: FileSystem,
  localBooksDir: string,
  books: Book[],
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  type CoverEntry = {
    book: Book;
    dir: string;
    lfp: string;
    cfp: string;
    decrypt?: { key: string; cloudId: string; targetLfp: string };
  };
  const entries = (
    await Promise.all(
      books.map(async (book): Promise<CoverEntry | null> => {
        if (isBookHiddenInPrivacy(book.hash)) {
          const vault = await getActiveVaultContext(book.hash);
          if (!vault) return null;
          const lfp = getVaultCoverFilename(vault.cloudId);
          return {
            book,
            dir: getVaultBookDir(vault.cloudId),
            lfp,
            cfp: `${CLOUD_BOOKS_SUBDIR}/${lfp}`,
          };
        }
        const syncCloudKey = await resolveCloudKeyForBook(book.hash);
        if (syncCloudKey && syncCloudKey.scope === 'sync') {
          const encTmpLfp = `${getDir(book)}/.cover.enc.tmp`;
          return {
            book,
            dir: getDir(book),
            lfp: encTmpLfp,
            cfp: `${CLOUD_BOOKS_SUBDIR}/${getVaultCoverFilename(syncCloudKey.cloudId)}`,
            decrypt: {
              key: syncCloudKey.key,
              cloudId: syncCloudKey.cloudId,
              targetLfp: getCoverFilename(book),
            },
          };
        }
        if (isSyncKeyPendingUnlock()) return null;
        const lfp = getCoverFilename(book);
        return {
          book,
          dir: getDir(book),
          lfp,
          cfp: `${CLOUD_BOOKS_SUBDIR}/${lfp}`,
        };
      }),
    )
  ).filter((entry): entry is CoverEntry => entry !== null);

  if (entries.length === 0) return;

  const entriesByLfp = new Map(entries.map((entry) => [entry.lfp, entry]));
  const filePaths = entries.map((entry) => ({ lfp: entry.lfp, cfp: entry.cfp }));
  const downloadUrls = await batchGetDownloadUrls(filePaths, signal);
  signal?.throwIfAborted();
  await Promise.all(
    entries.map(async (entry) => {
      signal?.throwIfAborted();
      if (!(await fs.exists(entry.dir, 'Books'))) {
        await fs.createDir(entry.dir, 'Books');
      }
    }),
  );

  const legacyFallbackBooks: Book[] = [];
  await Promise.all(
    downloadUrls.map(async (file) => {
      const entry = entriesByLfp.get(file.lfp);
      if (!entry) return;
      try {
        if (!file.downloadUrl) {
          if (entry.decrypt && !isServerRequiringEncryptedSync()) {
            legacyFallbackBooks.push(entry.book);
          }
          return;
        }
        const dst = `${localBooksDir}/${file.lfp}`;
        await downloadFile({ appService, dst, cfp: file.cfp, url: file.downloadUrl, signal });
        signal?.throwIfAborted();
        if (entry.decrypt) {
          try {
            const cipherBuf = (await fs.readFile(file.lfp, 'Books', 'binary')) as ArrayBuffer;
            const plainBytes = await decryptVaultBytes(
              entry.decrypt.key,
              entry.decrypt.cloudId,
              'cover',
              new Uint8Array(cipherBuf),
            );
            await fs.writeFile(entry.decrypt.targetLfp, 'Books', toArrayBuffer(plainBytes));
          } finally {
            await fs.removeFile(file.lfp, 'Books').catch(() => {});
          }
        }
        if (!entry.book.coverDownloadedAt) {
          entry.book.coverDownloadedAt = Date.now();
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        console.log(`Failed to download cover file for book: '${file.lfp}'`, error);
      }
    }),
  );

  if (legacyFallbackBooks.length > 0) {
    const legacyPaths = legacyFallbackBooks.map((book) => ({
      lfp: getCoverFilename(book),
      cfp: `${CLOUD_BOOKS_SUBDIR}/${getCoverFilename(book)}`,
    }));
    const legacyByLfp = new Map(legacyFallbackBooks.map((book) => [getCoverFilename(book), book]));
    const legacyUrls = await batchGetDownloadUrls(legacyPaths, signal);
    await Promise.all(
      legacyUrls.map(async (file) => {
        if (!file.downloadUrl) return;
        try {
          const dst = `${localBooksDir}/${file.lfp}`;
          await downloadFile({ appService, dst, cfp: file.cfp, url: file.downloadUrl, signal });
          const book = legacyByLfp.get(file.lfp);
          if (book && !book.coverDownloadedAt) book.coverDownloadedAt = Date.now();
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }),
    );
  }
}

export async function downloadBook(
  appService: AppService,
  fs: FileSystem,
  localBooksDir: string,
  book: Book,
  onlyCover: boolean = false,
  redownload: boolean = false,
  onProgress?: ProgressHandler,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let bookDownloaded = false;
  let bookCoverDownloaded = false;
  const completedFiles = { count: 0 };
  let toDownloadFpCount = 0;

  const isHidden = isBookHiddenInPrivacy(book.hash);
  const vault = isHidden ? await getActiveVaultContext(book.hash) : null;
  if (isHidden && !vault) {
    throw new Error('Unlock Privacy Mode to download hidden books');
  }
  const syncCloudKey = !isHidden ? await resolveCloudKeyForBook(book.hash) : null;
  if (!isHidden && !syncCloudKey && isSyncKeyPendingUnlock()) {
    throw new Error('Unlock cloud encryption to download books');
  }

  const targetDir = vault ? getVaultBookDir(vault.cloudId) : getDir(book);
  const coverLfp = vault ? getVaultCoverFilename(vault.cloudId) : getCoverFilename(book);
  const bookLfp = vault ? getVaultBookFilename(vault.cloudId) : getLocalBookFilename(book);

  const needDownCover = !(await fs.exists(coverLfp, 'Books')) || redownload;
  const needDownBook = (!onlyCover && !(await fs.exists(bookLfp, 'Books'))) || redownload;
  if (needDownCover) {
    toDownloadFpCount++;
  }
  if (needDownBook) {
    toDownloadFpCount++;
  }

  const handleProgress = createProgressHandler(toDownloadFpCount, completedFiles, onProgress);

  if (!(await fs.exists(targetDir, 'Books'))) {
    await fs.createDir(targetDir, 'Books');
  }

  try {
    if (needDownCover) {
      if (vault) {
        const coverCfp = `${CLOUD_BOOKS_SUBDIR}/${coverLfp}`;
        await downloadCloudFile(
          appService,
          localBooksDir,
          coverLfp,
          coverCfp,
          handleProgress,
          signal,
        );
        bookCoverDownloaded = true;
      } else if (syncCloudKey && syncCloudKey.scope === 'sync') {
        const tmpCover = `${targetDir}/.cover.enc.tmp`;
        const encCfp = `${CLOUD_BOOKS_SUBDIR}/${getVaultCoverFilename(syncCloudKey.cloudId)}`;
        try {
          await downloadCloudFile(
            appService,
            localBooksDir,
            tmpCover,
            encCfp,
            handleProgress,
            signal,
          );
          const cipherBuf = (await fs.readFile(tmpCover, 'Books', 'binary')) as ArrayBuffer;
          const plainCover = await decryptVaultBytes(
            syncCloudKey.key,
            syncCloudKey.cloudId,
            'cover',
            new Uint8Array(cipherBuf),
          );
          await fs.writeFile(coverLfp, 'Books', toArrayBuffer(plainCover));
          bookCoverDownloaded = true;
        } catch (encError) {
          if (signal?.aborted) throw encError;
          if (!isServerRequiringEncryptedSync()) {
            const legacyCfp = `${CLOUD_BOOKS_SUBDIR}/${coverLfp}`;
            await downloadCloudFile(
              appService,
              localBooksDir,
              coverLfp,
              legacyCfp,
              handleProgress,
              signal,
            );
            bookCoverDownloaded = true;
          } else {
            throw encError;
          }
        } finally {
          await fs.removeFile(tmpCover, 'Books').catch(() => {});
        }
      } else {
        const coverCfp = `${CLOUD_BOOKS_SUBDIR}/${coverLfp}`;
        await downloadCloudFile(
          appService,
          localBooksDir,
          coverLfp,
          coverCfp,
          handleProgress,
          signal,
        );
        bookCoverDownloaded = true;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    // don't throw error here since some books may not have cover images at all
    console.log(`Failed to download cover file for book: '${book.title}'`, error);
  } finally {
    if (needDownCover) {
      completedFiles.count++;
    }
  }

  if (needDownBook) {
    if (vault) {
      const bookCfp = `${CLOUD_BOOKS_SUBDIR}/${getVaultBookFilename(vault.cloudId)}`;
      await downloadCloudFile(appService, localBooksDir, bookLfp, bookCfp, handleProgress, signal);
      const localFullpath = `${localBooksDir}/${bookLfp}`;
      bookDownloaded = await fs.exists(localFullpath, 'None');
    } else if (syncCloudKey && syncCloudKey.scope === 'sync') {
      const tmpBook = `${targetDir}/.book.enc.tmp`;
      const encCfp = `${CLOUD_BOOKS_SUBDIR}/${getVaultBookFilename(syncCloudKey.cloudId)}`;
      try {
        await downloadCloudFile(appService, localBooksDir, tmpBook, encCfp, handleProgress, signal);
        const cipherBuf = (await fs.readFile(tmpBook, 'Books', 'binary')) as ArrayBuffer;
        const plainBook = await decryptVaultBytes(
          syncCloudKey.key,
          syncCloudKey.cloudId,
          'book',
          new Uint8Array(cipherBuf),
        );
        await fs.writeFile(bookLfp, 'Books', toArrayBuffer(plainBook));
        bookDownloaded = await fs.exists(bookLfp, 'Books');
      } catch (encError) {
        if (signal?.aborted) throw encError;
        if (!isServerRequiringEncryptedSync()) {
          const legacyCfp = `${CLOUD_BOOKS_SUBDIR}/${getRemoteBookFilename(book)}`;
          await downloadCloudFile(
            appService,
            localBooksDir,
            bookLfp,
            legacyCfp,
            handleProgress,
            signal,
          );
          const localFullpath = `${localBooksDir}/${bookLfp}`;
          bookDownloaded = await fs.exists(localFullpath, 'None');
        } else {
          throw encError;
        }
      } finally {
        await fs.removeFile(tmpBook, 'Books').catch(() => {});
      }
    } else {
      const bookCfp = `${CLOUD_BOOKS_SUBDIR}/${getRemoteBookFilename(book)}`;
      await downloadCloudFile(appService, localBooksDir, bookLfp, bookCfp, handleProgress, signal);
      const localFullpath = `${localBooksDir}/${bookLfp}`;
      bookDownloaded = await fs.exists(localFullpath, 'None');
    }
    completedFiles.count++;
  }
  signal?.throwIfAborted();
  // some books may not have cover image, so we need to check if the book is downloaded
  if (bookDownloaded || (!onlyCover && !needDownBook)) {
    book.downloadedAt = Date.now();
  }
  if ((bookCoverDownloaded || !needDownCover) && !book.coverDownloadedAt) {
    book.coverDownloadedAt = Date.now();
  }
}
