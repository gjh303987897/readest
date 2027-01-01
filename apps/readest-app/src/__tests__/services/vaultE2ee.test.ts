import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  decryptVaultBytes,
  decryptVaultJson,
  deriveHiddenCloudId,
  encryptVaultBytes,
  encryptVaultJson,
  formatRecoveryKey,
  generateVaultKey,
  isVaultBinary,
  parseRecoveryKey,
} from '@/services/vaultCrypto';
import {
  decryptSyncBookRecord,
  decryptSyncConfigRecord,
  decryptSyncNoteRecord,
  decryptSyncResult,
  drainPendingEncryptedBooks,
  encryptSyncBookRecord,
  encryptSyncConfigRecord,
  encryptSyncNoteRecord,
  prepareSyncPayloadForPush,
} from '@/services/vaultSync';
import { loadLibraryBooks, saveLibraryBooks } from '@/services/libraryService';
import {
  loadBookConfig,
  loadBookContent,
  loadBookNav,
  resolveNativeBookFilePath,
  saveBookConfig,
  saveBookNav,
} from '@/services/bookService';
import { VAULT_LIBRARY_FILENAME, writeEncryptedBookBytes } from '@/services/vaultLocal';
import { migrateBookFromVault, migrateBookToVault } from '@/services/vaultMigration';
import { useLibraryStore } from '@/store/libraryStore';
import { usePrivacyStore } from '@/store/privacyStore';
import type { Book, BookConfig, BookNote } from '@/types/book';
import type { DBBook } from '@/types/records';
import type { AppService, BaseDir, FileSystem } from '@/types/system';
import type { SystemSettings } from '@/types/settings';
import { getLocalBookFilename } from '@/utils/book';

const createMemoryFs = () => {
  const files = new Map<string, string | Uint8Array>();
  const key = (path: string, base: BaseDir) => `${base}:${path}`;

  const fs: FileSystem = {
    resolvePath: (fp, base) => ({ baseDir: 0, basePrefix: async () => '', fp, base }),
    getURL: (path) => `file://${path}`,
    getBlobURL: async (path) => `blob://${path}`,
    openFile: async (path, base) => {
      const value = files.get(key(path, base));
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return new File([copy as ArrayBuffer], path.split('/').pop() ?? 'file');
    },
    copyFile: async (srcPath, srcBase, dstPath, dstBase) => {
      const value = files.get(key(srcPath, srcBase));
      if (value === undefined) throw new Error(`ENOENT: ${srcPath}`);
      files.set(key(dstPath, dstBase), value);
    },
    readFile: async (path, base, mode) => {
      const value = files.get(key(path, base));
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      if (mode === 'text') {
        return typeof value === 'string' ? value : new TextDecoder().decode(value);
      }
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
    },
    writeFile: async (path, base, content) => {
      if (typeof content === 'string') {
        files.set(key(path, base), content);
      } else if ('arrayBuffer' in content && typeof content.arrayBuffer === 'function') {
        files.set(key(path, base), new Uint8Array(await content.arrayBuffer()));
      } else {
        files.set(key(path, base), new Uint8Array((content as ArrayBuffer).slice(0)));
      }
    },
    removeFile: async (path, base) => {
      files.delete(key(path, base));
    },
    readDir: async () => [],
    createDir: async () => {},
    removeDir: async (path, base) => {
      const prefix = `${base}:${path}/`;
      for (const existing of [...files.keys()]) {
        if (existing.startsWith(prefix)) files.delete(existing);
      }
    },
    exists: async (path, base) => {
      const exact = key(path, base);
      if (files.has(exact)) return true;
      const prefix = `${exact}/`;
      for (const existing of files.keys()) {
        if (existing.startsWith(prefix)) return true;
      }
      return false;
    },
    stats: async () => ({
      isFile: true,
      isDirectory: false,
      size: 0,
      mtime: null,
      atime: null,
      birthtime: null,
    }),
    getPrefix: async () => '/books',
  };

  return { fs, files };
};

beforeEach(() => {
  localStorage.clear();
  usePrivacyStore.setState(usePrivacyStore.getInitialState());
});

describe('vaultCrypto', () => {
  it('round-trips recovery keys and derives deterministic anonymous cloud IDs', async () => {
    const vaultKey = generateVaultKey();
    const formatted = formatRecoveryKey(vaultKey);
    expect(formatted.split('-')).toHaveLength(8);
    expect(parseRecoveryKey(formatted)).toBe(vaultKey);
    expect(parseRecoveryKey('not-a-valid-key')).toBeNull();

    const localHash = '0123456789abcdef0123456789abcdef';
    const cloudId1 = await deriveHiddenCloudId(vaultKey, localHash);
    const cloudId2 = await deriveHiddenCloudId(vaultKey, localHash.toUpperCase());
    expect(cloudId1).toMatch(/^[0-9a-f]{32}$/);
    expect(cloudId1).toBe(cloudId2);
    expect(cloudId1).not.toBe(localHash);
  });

  it('encrypts JSON records with AAD binding that blocks cross-record tampering', async () => {
    const vaultKey = generateVaultKey();
    const cloudId = 'abcdef0123456789abcdef0123456789';
    const encrypted = await encryptVaultJson(vaultKey, cloudId, 'note', 'note-1', {
      text: 'Secret highlight',
      note: 'Private thoughts',
    });

    expect(encrypted).not.toContain('Secret highlight');
    expect(encrypted).not.toContain('Private thoughts');

    await expect(decryptVaultJson(vaultKey, cloudId, 'note', 'note-1', encrypted)).resolves.toEqual(
      {
        text: 'Secret highlight',
        note: 'Private thoughts',
      },
    );

    // Swapping record ID, record type, or cloudId must fail authentication.
    await expect(
      decryptVaultJson(vaultKey, cloudId, 'note', 'note-2', encrypted),
    ).rejects.toThrow();
    await expect(
      decryptVaultJson(vaultKey, cloudId, 'book', 'note-1', encrypted),
    ).rejects.toThrow();
    await expect(
      decryptVaultJson(vaultKey, '00000000000000000000000000000000', 'note', 'note-1', encrypted),
    ).rejects.toThrow();
  });

  it('encrypts and decrypts multi-chunk binary files and rejects truncation or tampering', async () => {
    const vaultKey = generateVaultKey();
    const cloudId = 'fedcba9876543210fedcba9876543210';
    const plain = new Uint8Array(5000);
    for (let i = 0; i < plain.length; i += 1) plain[i] = i % 251;

    // Use 1024-byte chunks to exercise multi-chunk stream authentication.
    const encrypted = await encryptVaultBytes(vaultKey, cloudId, 'book', plain, 1024);
    expect(isVaultBinary(encrypted)).toBe(true);

    const decrypted = await decryptVaultBytes(vaultKey, cloudId, 'book', encrypted);
    expect(decrypted).toEqual(plain);

    // Wrong purpose fails AAD verification.
    await expect(decryptVaultBytes(vaultKey, cloudId, 'cover', encrypted)).rejects.toThrow();

    // Flipping a byte inside ciphertext fails GCM verification.
    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 5] = (tampered[tampered.length - 5]! ^ 0xff) & 0xff;
    await expect(decryptVaultBytes(vaultKey, cloudId, 'book', tampered)).rejects.toThrow();

    // Truncating the final chunk fails final-chunk authentication.
    const truncated = encrypted.subarray(0, 24 + 4 + 1024 + 16);
    await expect(decryptVaultBytes(vaultKey, cloudId, 'book', truncated)).rejects.toThrow();
  });
});

describe('dual-layer vault key lifecycle', () => {
  it('preserves vaultKey across PIN changes and recovers access via Recovery Key', async () => {
    await usePrivacyStore.getState().setPin('12345678');
    const originalKey = usePrivacyStore.getState().vaultKey!;
    expect(originalKey).toBeTruthy();

    await usePrivacyStore.getState().hideBook('0123456789abcdef0123456789abcdef');
    // Plaintext localStorage must not expose vaultKey or hidden hashes.
    const rawStorage = localStorage.getItem('readest-privacy-mode-v1') ?? '';
    expect(rawStorage).not.toContain(originalKey);
    expect(rawStorage).not.toContain('0123456789abcdef0123456789abcdef');

    await expect(usePrivacyStore.getState().changePin('12345678', '56781234')).resolves.toBe(true);
    expect(usePrivacyStore.getState().vaultKey).toBe(originalKey);

    usePrivacyStore.getState().lock();
    expect(usePrivacyStore.getState().vaultKey).toBeNull();

    const recovery = formatRecoveryKey(originalKey);
    await expect(
      usePrivacyStore.getState().resetPinWithRecoveryKey(recovery, '90123456'),
    ).resolves.toBe(true);
    expect(usePrivacyStore.getState().vaultKey).toBe(originalKey);
    expect(usePrivacyStore.getState().isUnlocked).toBe(true);
  });
});

describe('encrypted local storage and sync transport', () => {
  it('keeps hidden books out of library.json and encrypts local content, config, and nav', async () => {
    const { fs, files } = createMemoryFs();
    await usePrivacyStore.getState().setPin('12345678');
    const hiddenHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const publicHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await usePrivacyStore.getState().hideBook(hiddenHash);

    const publicBook: Book = {
      hash: publicHash,
      format: 'EPUB',
      title: 'Public Novel',
      author: 'Public Author',
      createdAt: 100,
      updatedAt: 100,
    };
    const hiddenBook: Book = {
      hash: hiddenHash,
      format: 'EPUB',
      title: 'Top Secret Diary',
      author: 'Hidden Author',
      tags: ['private'],
      createdAt: 200,
      updatedAt: 200,
    };

    await saveLibraryBooks(fs, [publicBook, hiddenBook]);

    const plainLibrary = files.get('Books:library.json') as string;
    const vaultLibrary = files.get(`Books:${VAULT_LIBRARY_FILENAME}`) as string;
    expect(plainLibrary).toContain('Public Novel');
    expect(plainLibrary).not.toContain('Top Secret Diary');
    expect(plainLibrary).not.toContain(hiddenHash);
    expect(vaultLibrary).toBeTruthy();
    expect(vaultLibrary).not.toContain('Top Secret Diary');
    expect(vaultLibrary).not.toContain(hiddenHash);

    const loadedUnlocked = await loadLibraryBooks(fs, async () => '');
    expect(loadedUnlocked.map((b) => b.hash).sort()).toEqual([hiddenHash, publicHash]);

    // Encrypted local book binary, config, and nav round-trip while native path stays null.
    const vaultKey = usePrivacyStore.getState().vaultKey!;
    const cloudId = (await usePrivacyStore.getState().getCloudId(hiddenHash))!;
    const sampleBytes = new TextEncoder().encode('EPUB-SECRET-BYTES');
    await writeEncryptedBookBytes(fs, cloudId, vaultKey, sampleBytes);

    expect(await resolveNativeBookFilePath(fs, async (p) => p, hiddenBook)).toBeNull();
    const loadedContent = await loadBookContent(fs, hiddenBook);
    expect(new TextDecoder().decode(await loadedContent.file.arrayBuffer())).toBe(
      'EPUB-SECRET-BYTES',
    );

    const settings = { globalViewSettings: {} } as unknown as SystemSettings;
    const config: BookConfig = {
      bookHash: hiddenHash,
      location: 'epubcfi(/6/8!/4/2)',
      progress: [3, 10],
      updatedAt: 300,
    };
    await saveBookConfig(fs, hiddenBook, config, settings);
    const encConfig = files.get(`Books:${cloudId}/config.enc`) as string;
    expect(encConfig).not.toContain('epubcfi(/6/8!/4/2)');
    expect(files.has(`Books:${hiddenHash}/config.json`)).toBe(false);
    const loadedConfig = await loadBookConfig(fs, hiddenBook, settings);
    expect(loadedConfig.location).toBe('epubcfi(/6/8!/4/2)');

    await saveBookNav(fs, hiddenBook, {
      version: 1,
      toc: [{ label: 'Secret Chapter', href: 'c1' }],
    } as never);
    const encNav = files.get(`Books:${cloudId}/nav.enc`) as string;
    expect(encNav).not.toContain('Secret Chapter');
    const loadedNav = await loadBookNav(fs, hiddenBook);
    expect(loadedNav?.version).toBe(1);

    // When locked, loadLibraryBooks exposes only public books.
    usePrivacyStore.getState().lock();
    const loadedLocked = await loadLibraryBooks(fs, async () => '');
    expect(loadedLocked.map((b) => b.hash)).toEqual([publicHash]);
  });

  it('encrypts hidden sync records under anonymous cloudId and stashes encrypted rows while locked', async () => {
    await usePrivacyStore.getState().setPin('12345678');
    const vaultKey = usePrivacyStore.getState().vaultKey!;
    const hiddenHash = 'cccccccccccccccccccccccccccccccc';
    await usePrivacyStore.getState().hideBook(hiddenHash);
    const cloudId = (await usePrivacyStore.getState().getCloudId(hiddenHash))!;

    const hiddenBook: Book = {
      hash: hiddenHash,
      format: 'EPUB',
      title: 'Confidential Title',
      author: 'Confidential Author',
      groupName: 'Vault Shelf',
      tags: ['secret-tag'],
      readingStatus: 'reading',
      createdAt: 1000,
      updatedAt: 2000,
      uploadedAt: 2000,
    };
    const hiddenConfig: BookConfig = {
      bookHash: hiddenHash,
      location: 'epubcfi(/6/12)',
      progress: [5, 20],
      updatedAt: 2500,
    };
    const hiddenNote: BookNote = {
      id: 'note-uuid-1',
      bookHash: hiddenHash,
      type: 'annotation',
      cfi: 'epubcfi(/6/12!/4)',
      text: 'Highlighted secret text',
      note: 'My confidential comment',
      color: 'yellow',
      style: 'highlight',
      createdAt: 2600,
      updatedAt: 2600,
    };

    const pushed = await prepareSyncPayloadForPush({
      books: [hiddenBook],
      configs: [hiddenConfig],
      notes: [hiddenNote],
    });
    const wireJson = JSON.stringify(pushed);
    expect(wireJson).toContain(cloudId);
    expect(wireJson).not.toContain(hiddenHash);
    expect(wireJson).not.toContain('Confidential Title');
    expect(wireJson).not.toContain('Vault Shelf');
    expect(wireJson).not.toContain('epubcfi(/6/12)');
    expect(wireJson).not.toContain('Highlighted secret text');
    expect(wireJson).not.toContain('My confidential comment');

    const encBook = await encryptSyncBookRecord(hiddenBook, vaultKey);
    const encCfg = await encryptSyncConfigRecord(hiddenConfig, vaultKey);
    const encNote = await encryptSyncNoteRecord(hiddenNote, vaultKey);

    const dbBook: DBBook & { synced_at: string } = {
      user_id: 'u1',
      book_hash: encBook.bookHash as string,
      format: '',
      title: '',
      author: '',
      encrypted_payload: encBook.encryptedPayload as string,
      created_at: new Date(1000).toISOString(),
      updated_at: new Date(2000).toISOString(),
      uploaded_at: new Date(2000).toISOString(),
      synced_at: new Date(2000).toISOString(),
    };

    const decBook = await decryptSyncBookRecord(dbBook, vaultKey);
    expect(decBook?.book_hash).toBe(hiddenHash);
    expect(decBook?.title).toBe('Confidential Title');
    expect(decBook?.group_name).toBe('Vault Shelf');
    expect(decBook?.tags).toEqual(['secret-tag']);

    const decCfg = await decryptSyncConfigRecord(
      {
        user_id: 'u1',
        book_hash: encCfg.bookHash as string,
        encrypted_payload: encCfg.encryptedPayload as string,
        updated_at: new Date(2500).toISOString(),
      },
      vaultKey,
    );
    expect(decCfg?.book_hash).toBe(hiddenHash);
    expect(decCfg?.location).toBe('epubcfi(/6/12)');

    const decNote = await decryptSyncNoteRecord(
      {
        user_id: 'u1',
        book_hash: encNote.bookHash as string,
        id: 'note-uuid-1',
        type: 'encrypted',
        encrypted_payload: encNote.encryptedPayload as string,
        updated_at: new Date(2600).toISOString(),
      },
      vaultKey,
    );
    expect(decNote?.book_hash).toBe(hiddenHash);
    expect(decNote?.type).toBe('annotation');
    expect(decNote?.text).toBe('Highlighted secret text');
    expect(decNote?.note).toBe('My confidential comment');

    // While locked, encrypted books pulled from server are stashed without exposing plaintext.
    usePrivacyStore.getState().lock();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await decryptSyncResult({
      books: [dbBook as never],
      configs: [],
      notes: [],
    });
    const stashed = drainPendingEncryptedBooks();
    expect(stashed).toHaveLength(1);
    expect(stashed[0]?.book_hash).toBe(cloudId);
    expect(stashed[0]?.encrypted_payload).toBe(encBook.encryptedPayload);
  });

  it('migrates a book bidirectionally between plaintext and encrypted vault storage', async () => {
    const { fs, files } = createMemoryFs();
    await usePrivacyStore.getState().setPin('12345678');
    const hash = 'dddddddddddddddddddddddddddddddd';
    const book: Book = {
      hash,
      format: 'EPUB',
      title: 'My Private Book',
      sourceTitle: 'My Private Book',
      author: 'Author Name',
      createdAt: 1000,
      updatedAt: 1000,
    };

    const localBookPath = getLocalBookFilename(book);
    // Seed plaintext book, cover, config, and library entry.
    await fs.writeFile(
      localBookPath,
      'Books',
      new TextEncoder().encode('PLAINTEXT-EPUB-DATA').buffer,
    );
    await fs.writeFile(`${hash}/cover.png`, 'Books', new Uint8Array([137, 80, 78, 71]).buffer);
    await fs.writeFile(
      `${hash}/config.json`,
      'Books',
      JSON.stringify({ location: 'epubcfi(/6/2)', progress: [2, 8], updatedAt: 1100 }),
    );
    useLibraryStore.getState().setLibrary([book]);
    await saveLibraryBooks(fs, [book]);

    const appService = {
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      createDir: fs.createDir,
      deleteDir: fs.removeDir,
      deleteFile: fs.removeFile,
      openFile: fs.openFile,
      readDirectory: fs.readDir,
      generateCoverImageUrl: async () => 'blob:mock',
      saveLibraryBooks: (books: Book[]) => saveLibraryBooks(fs, books),
      loadLibraryBooks: () => loadLibraryBooks(fs, async () => ''),
    } as unknown as AppService;

    // Migrate to encrypted vault.
    await expect(migrateBookToVault(book, { appService, isLoggedIn: false })).resolves.toBe(true);
    const cloudId = (await usePrivacyStore.getState().getCloudId(hash))!;
    expect(files.has(`Books:${localBookPath}`)).toBe(false);
    expect(files.has(`Books:${hash}/cover.png`)).toBe(false);
    expect(files.has(`Books:${hash}/config.json`)).toBe(false);
    expect(files.has(`Books:${cloudId}/book.enc`)).toBe(true);
    expect(files.has(`Books:${cloudId}/cover.enc`)).toBe(true);
    expect(files.has(`Books:${cloudId}/config.enc`)).toBe(true);
    expect((files.get('Books:library.json') as string) ?? '').not.toContain('My Private Book');
    expect(isVaultBinary(files.get(`Books:${cloudId}/book.enc`) as Uint8Array)).toBe(true);

    // Migrate back out of encrypted vault.
    await expect(migrateBookFromVault(book, { appService, isLoggedIn: false })).resolves.toBe(true);
    expect(usePrivacyStore.getState().isBookHidden(hash)).toBe(false);
    expect(files.has(`Books:${cloudId}/book.enc`)).toBe(false);
    expect(files.has(`Books:${localBookPath}`)).toBe(true);
    expect(files.has(`Books:${hash}/cover.png`)).toBe(true);
    expect(files.has(`Books:${hash}/config.json`)).toBe(true);
    expect(new TextDecoder().decode(files.get(`Books:${localBookPath}`) as Uint8Array)).toBe(
      'PLAINTEXT-EPUB-DATA',
    );
    expect(files.get('Books:library.json') as string).toContain('My Private Book');
  });
});
