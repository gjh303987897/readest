import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  remoteSyncKey: null as { envelope: unknown; updatedAt: number } | null,
  uploadedObjects: new Map<string, Uint8Array>(),
  deletedObjects: [] as string[],
}));

vi.mock('@/libs/syncKeySync', () => ({
  pullSyncKey: vi.fn(async () => mocks.remoteSyncKey),
  pushSyncKey: vi.fn(async (record: { envelope: unknown; updatedAt: number }) => {
    mocks.remoteSyncKey = record;
    return record;
  }),
}));

vi.mock('@/libs/privacySync', () => ({
  pullPrivacySettings: vi.fn(async () => null),
  pushPrivacySettings: vi.fn(async () => null),
}));

vi.mock('@/libs/storage', () => ({
  createProgressHandler: () => () => {},
  uploadFile: vi.fn(async (file: File) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    mocks.uploadedObjects.set(file.name, bytes);
  }),
  downloadFile: vi.fn(
    async ({
      appService,
      cfp,
      dst,
    }: {
      appService: { writeFile: (p: string, b: string, c: ArrayBuffer) => Promise<void> };
      cfp: string;
      dst: string;
    }) => {
      const bytes = mocks.uploadedObjects.get(cfp);
      if (!bytes) throw new Error(`404: ${cfp}`);
      const rel = dst.replace(/^\/books\//, '');
      await appService.writeFile(
        rel,
        'Books',
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      );
    },
  ),
  batchGetDownloadUrls: vi.fn(async (paths: Array<{ lfp: string; cfp: string }>) =>
    paths.map((item) => ({
      ...item,
      downloadUrl: mocks.uploadedObjects.has(item.cfp) ? `https://mock/${item.cfp}` : '',
    })),
  ),
  deleteFile: vi.fn(async (cfp: string) => {
    mocks.deletedObjects.push(cfp);
    mocks.uploadedObjects.delete(cfp);
  }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: null }),
}));

vi.mock('@/utils/access', () => ({
  getAccessToken: async () => 'mock-access-token',
}));

import CloudEncryptionDialog from '@/components/CloudEncryptionDialog';
import { deleteBook, downloadBook, uploadBook } from '@/services/cloudService';
import {
  createWrappedSyncKey,
  isValidSyncPassphrase,
  rewrapSyncKeyWithRecoveryKey,
  unwrapSyncKey,
} from '@/services/syncKeyService';
import {
  changeUnifiedPin,
  recoverUnifiedPin,
  setupUnifiedPin,
  unlockUnifiedPinForCloud,
} from '@/services/unifiedPinService';
import { formatMasterRecoveryKey, isVaultBinary } from '@/services/vaultCrypto';
import {
  flushPendingEncryptedLibraryPush,
  hydrateVaultOnUnlock,
  migrateAllPublicBooksToEncryptedSync,
  type PublicMigrationProgress,
} from '@/services/vaultMigration';
import {
  decryptSyncResult,
  drainPendingEncryptedBooks,
  prepareSyncPayloadForPush,
} from '@/services/vaultSync';
import { useLibraryStore } from '@/store/libraryStore';
import { usePrivacyStore } from '@/store/privacyStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import type { Book, BookConfig, BookNote } from '@/types/book';
import type { DBBook } from '@/types/records';
import type { AppService, BaseDir, FileSystem } from '@/types/system';
import { getCoverFilename, getLocalBookFilename } from '@/utils/book';

const createMemoryFs = () => {
  const files = new Map<string, string | Uint8Array>();
  const key = (path: string, base: BaseDir) => `${base}:${path}`;

  const fs: FileSystem = {
    resolvePath: (fp, base) => ({ baseDir: 0, basePrefix: async () => '', fp, base }),
    getURL: (path) => `file://${path}`,
    getBlobURL: async (path) => `blob://${path}`,
    openFile: async (path, base, filename) => {
      const value = files.get(key(path, base));
      if (value === undefined) throw new Error(`ENOENT: ${base}:${path}`);
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return new File([copy as ArrayBuffer], filename ?? path.split('/').pop() ?? 'file');
    },
    copyFile: async (srcPath, srcBase, dstPath, dstBase) => {
      const value = files.get(key(srcPath, srcBase));
      if (value === undefined) throw new Error(`ENOENT: ${srcPath}`);
      files.set(key(dstPath, dstBase), value);
    },
    readFile: async (path, base, mode) => {
      const value = files.get(key(path, base));
      if (value === undefined) throw new Error(`ENOENT: ${base}:${path}`);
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
  mocks.remoteSyncKey = null;
  mocks.uploadedObjects.clear();
  mocks.deletedObjects.length = 0;
  useSyncKeyStore.setState(useSyncKeyStore.getInitialState());
  usePrivacyStore.setState(usePrivacyStore.getInitialState());
  useLibraryStore.setState({ library: [] });
});

afterEach(() => {
  cleanup();
});

describe('syncKeyService', () => {
  it('validates passphrases, wraps/unwraps syncKey, and recovers via recovery key', async () => {
    expect(isValidSyncPassphrase('short7')).toBe(false);
    expect(isValidSyncPassphrase('valid-pass-8')).toBe(true);

    const { envelope, syncKey, masterKey, vaultKey } =
      await createWrappedSyncKey('initial-passphrase');
    expect(masterKey).toBeTruthy();
    expect(vaultKey).toBeTruthy();
    expect(vaultKey).not.toBe(syncKey);
    const recoveryKey = formatMasterRecoveryKey(masterKey!);
    expect(recoveryKey.startsWith('RMK1-')).toBe(true);
    expect(JSON.stringify(envelope)).not.toContain(syncKey);
    expect(JSON.stringify(envelope)).not.toContain(masterKey!);

    await expect(unwrapSyncKey('wrong-passphrase', envelope)).rejects.toThrow();
    await expect(unwrapSyncKey('initial-passphrase', envelope)).resolves.toMatchObject({
      syncKey,
      masterKey,
      vaultKey,
    });

    const recovered = await rewrapSyncKeyWithRecoveryKey(recoveryKey, 'brand-new-passphrase');
    expect(recovered.syncKey).toBe(syncKey);
    expect(recovered.vaultKey).toBe(vaultKey);
    expect(recovered.masterKey).toBe(masterKey);
    await expect(unwrapSyncKey('brand-new-passphrase', recovered.envelope)).resolves.toMatchObject({
      syncKey,
      vaultKey,
      masterKey,
    });
  });
});

describe('useSyncKeyStore lifecycle', () => {
  it('handles first-time setup, device cache persistence, passphrase rotation, logout, and recovery', async () => {
    await useSyncKeyStore.getState().initForUser('user-1');
    expect(useSyncKeyStore.getState().status).toBe('needs_setup');
    expect(useSyncKeyStore.getState().promptOpen).toBe(true);

    const { syncKey, recoveryKey } = await useSyncKeyStore
      .getState()
      .setupPassphrase('cloud-pass-1234');
    expect(useSyncKeyStore.getState().status).toBe('unlocked');
    expect(mocks.remoteSyncKey?.envelope).toBeTruthy();

    // Simulate app reload on same device: cached local key unlocks immediately without prompt.
    useSyncKeyStore.setState(useSyncKeyStore.getInitialState());
    await useSyncKeyStore.getState().initForUser('user-1');
    expect(useSyncKeyStore.getState().status).toBe('unlocked');
    expect(useSyncKeyStore.getState().syncKey).toBe(syncKey);
    expect(useSyncKeyStore.getState().promptOpen).toBe(false);

    // Passphrase rotation preserves syncKey and rejects wrong current passphrase.
    await expect(
      useSyncKeyStore.getState().changePassphrase('wrong-current', 'rotated-pass-5678'),
    ).resolves.toBe(false);
    await expect(
      useSyncKeyStore.getState().changePassphrase('cloud-pass-1234', 'rotated-pass-5678'),
    ).resolves.toBe(true);
    expect(useSyncKeyStore.getState().syncKey).toBe(syncKey);

    // Logout clears cached device key; new device sees needs_unlock.
    useSyncKeyStore.getState().clearForLogout();
    expect(localStorage.getItem('readest-sync-key-v1')).toBeNull();
    await useSyncKeyStore.getState().initForUser('user-1');
    expect(useSyncKeyStore.getState().status).toBe('needs_unlock');
    expect(useSyncKeyStore.getState().promptOpen).toBe(true);

    await expect(useSyncKeyStore.getState().unlockWithPassphrase('cloud-pass-1234')).resolves.toBe(
      false,
    );
    await expect(
      useSyncKeyStore.getState().unlockWithPassphrase('rotated-pass-5678'),
    ).resolves.toBe(true);
    expect(useSyncKeyStore.getState().syncKey).toBe(syncKey);

    // Simulate forgotten passphrase on another device -> recover via Recovery Key.
    useSyncKeyStore.getState().clearForLogout();
    await useSyncKeyStore.getState().initForUser('user-1');
    await expect(
      useSyncKeyStore.getState().recoverWithRecoveryKey(recoveryKey, 'recovered-pass-9999'),
    ).resolves.toBe(true);
    expect(useSyncKeyStore.getState().syncKey).toBe(syncKey);
    expect(useSyncKeyStore.getState().status).toBe('unlocked');
  });
});

describe('dual-key E2EE sync transport and selective unlock hydration', () => {
  it('blocks plaintext pushes while locked, encrypts public & hidden books under separate keys, and hydrates selectively', async () => {
    const publicHash = '11111111111111111111111111111111';
    const hiddenHash = '22222222222222222222222222222222';

    const publicBook: Book = {
      hash: publicHash,
      format: 'EPUB',
      title: 'Public Cloud Book',
      author: 'Public Author',
      groupName: 'Favorites',
      tags: ['sci-fi'],
      readingStatus: 'reading',
      createdAt: 1000,
      updatedAt: 2000,
      uploadedAt: 2000,
    };
    const hiddenBook: Book = {
      hash: hiddenHash,
      format: 'EPUB',
      title: 'Hidden Vault Book',
      author: 'Vault Author',
      tags: ['secret'],
      createdAt: 1000,
      updatedAt: 2000,
      uploadedAt: 2000,
    };
    const publicConfig: BookConfig = {
      bookHash: publicHash,
      location: 'epubcfi(/6/4!/4/2)',
      progress: [3, 12],
      updatedAt: 2500,
    };
    const publicNote: BookNote = {
      id: 'note-pub-1',
      bookHash: publicHash,
      type: 'annotation',
      cfi: 'epubcfi(/6/4!/4/6)',
      text: 'Normal highlight text',
      note: 'Normal study note',
      createdAt: 2600,
      updatedAt: 2600,
    };

    // While syncKey is needs_setup, plaintext push is blocked completely.
    await useSyncKeyStore.getState().initForUser('u1');
    const blocked = await prepareSyncPayloadForPush({
      books: [publicBook],
      configs: [publicConfig],
      notes: [publicNote],
    });
    expect(blocked.books).toEqual([]);
    expect(blocked.configs).toEqual([]);
    expect(blocked.notes).toEqual([]);

    // Set up both syncKey and Privacy PIN vaultKey.
    await useSyncKeyStore.getState().setupPassphrase('sync-secret-pass');
    await usePrivacyStore.getState().setPin('12345678');
    await usePrivacyStore.getState().hideBook(hiddenHash);

    const syncCloudId = (await useSyncKeyStore.getState().getSyncCloudId(publicHash))!;
    const vaultCloudId = (await usePrivacyStore.getState().getCloudId(hiddenHash))!;
    expect(syncCloudId).not.toBe(publicHash);
    expect(vaultCloudId).not.toBe(hiddenHash);
    expect(syncCloudId).not.toBe(vaultCloudId);

    const pushed = await prepareSyncPayloadForPush({
      books: [publicBook, hiddenBook],
      configs: [publicConfig],
      notes: [publicNote],
    });
    const wire = JSON.stringify(pushed);
    expect(wire).toContain(syncCloudId);
    expect(wire).toContain(vaultCloudId);
    expect(wire).not.toContain(publicHash);
    expect(wire).not.toContain(hiddenHash);
    expect(wire).not.toContain('Public Cloud Book');
    expect(wire).not.toContain('Hidden Vault Book');
    expect(wire).not.toContain('Normal highlight text');
    expect(wire).not.toContain('Normal study note');
    expect(wire).not.toContain('epubcfi(/6/4!/4/2)');

    // Build wire DB rows as returned by backend.
    const dbBooks: Array<DBBook & { synced_at: string }> = (pushed.books ?? []).map((item) => {
      const rec = item as unknown as {
        bookHash: string;
        encryptedPayload: string;
        updatedAt: number;
      };
      return {
        user_id: 'u1',
        book_hash: rec.bookHash,
        format: '',
        title: '',
        author: '',
        encrypted_payload: rec.encryptedPayload,
        created_at: new Date(1000).toISOString(),
        updated_at: new Date(rec.updatedAt).toISOString(),
        uploaded_at: new Date(2000).toISOString(),
        synced_at: new Date(2000).toISOString(),
      };
    });

    // Lock BOTH keys -> pulling stashes both opaque encrypted books.
    useSyncKeyStore.getState().clearForLogout();
    await useSyncKeyStore.getState().initForUser('u1');
    usePrivacyStore.getState().lock();

    await decryptSyncResult({ books: dbBooks as never, configs: [], notes: [] });
    // Now unlock ONLY syncKey (keep Privacy Mode locked).
    await expect(useSyncKeyStore.getState().unlockWithPassphrase('sync-secret-pass')).resolves.toBe(
      true,
    );

    const mockAppService = {
      loadLibraryBooks: vi.fn(async () => []),
      saveLibraryBooks: vi.fn(async () => {}),
      downloadBookCovers: vi.fn(async () => {}),
      generateCoverImageUrl: vi.fn(async () => ''),
    } as unknown as AppService;

    await hydrateVaultOnUnlock(mockAppService, true);
    // Public book decrypted into libraryStore, NOT marked hidden; hidden book remains stashed.
    expect(useLibraryStore.getState().library.map((b) => b.hash)).toEqual([publicHash]);
    expect(usePrivacyStore.getState().isBookHidden(publicHash)).toBe(false);

    // Unlock Privacy Mode PIN -> hidden book hydrates from re-stashed pending records!
    await expect(usePrivacyStore.getState().unlock('12345678')).resolves.toBe(true);
    await hydrateVaultOnUnlock(mockAppService, true);
    expect(
      useLibraryStore
        .getState()
        .library.map((b) => b.hash)
        .sort(),
    ).toEqual([publicHash, hiddenHash]);
    expect(drainPendingEncryptedBooks()).toEqual([]);
  });
});

describe('cloudService full-library binary encryption', () => {
  it('uploads and downloads normal book binaries and covers as syncKey-encrypted .enc objects', async () => {
    const { fs, files } = createMemoryFs();
    const book: Book = {
      hash: '33333333333333333333333333333333',
      format: 'EPUB',
      title: 'Encrypted Sync Novel',
      sourceTitle: 'Encrypted Sync Novel',
      author: 'Author',
      createdAt: 1000,
      updatedAt: 1000,
    };

    const localBookPath = getLocalBookFilename(book);
    const localCoverPath = getCoverFilename(book);
    await fs.writeFile(
      localBookPath,
      'Books',
      new TextEncoder().encode('NORMAL-BOOK-BINARY-CONTENT').buffer,
    );
    await fs.writeFile(localCoverPath, 'Books', new Uint8Array([137, 80, 78, 71, 13, 10]).buffer);

    // Pending unlock blocks upload to prevent accidental plaintext leak.
    await useSyncKeyStore.getState().initForUser('u2');
    await expect(uploadBook(fs, async (p) => p, book)).rejects.toThrow(
      'Unlock cloud encryption before uploading books',
    );

    // Unlock syncKey and upload -> cloud receives only .enc blobs under syncCloudId.
    await useSyncKeyStore.getState().setupPassphrase('device-sync-pass');
    const syncCloudId = (await useSyncKeyStore.getState().getSyncCloudId(book.hash))!;

    await uploadBook(fs, async (p) => p, book);
    const uploadedBookCfp = `Readest/Books/${syncCloudId}/book.enc`;
    const uploadedCoverCfp = `Readest/Books/${syncCloudId}/cover.enc`;
    const bookCipher = mocks.uploadedObjects.get(uploadedBookCfp);
    const coverCipher = mocks.uploadedObjects.get(uploadedCoverCfp);
    expect(bookCipher).toBeTruthy();
    expect(coverCipher).toBeTruthy();
    expect(isVaultBinary(bookCipher!)).toBe(true);
    expect(isVaultBinary(coverCipher!)).toBe(true);
    expect(new TextDecoder().decode(bookCipher)).not.toContain('NORMAL-BOOK-BINARY-CONTENT');

    // Temp upload files must be cleaned up.
    expect([...files.keys()].some((k) => k.startsWith('Temp:'))).toBe(false);

    // Remove local files and re-download -> decrypted back to local plaintext paths.
    await fs.removeFile(localBookPath, 'Books');
    await fs.removeFile(localCoverPath, 'Books');

    const mockAppService = { writeFile: fs.writeFile } as unknown as AppService;
    await downloadBook(mockAppService, fs, '/books', book, false, false);

    expect(new TextDecoder().decode(files.get(`Books:${localBookPath}`) as Uint8Array)).toBe(
      'NORMAL-BOOK-BINARY-CONTENT',
    );
    expect(Array.from(files.get(`Books:${localCoverPath}`) as Uint8Array)).toEqual([
      137, 80, 78, 71, 13, 10,
    ]);
    // Temporary .enc.tmp files must be removed after decryption.
    expect(files.has(`Books:${book.hash}/.book.enc.tmp`)).toBe(false);
    expect(files.has(`Books:${book.hash}/.cover.enc.tmp`)).toBe(false);

    // Cloud deletion removes encrypted .enc objects.
    await deleteBook(fs, book, 'cloud');
    expect(mocks.deletedObjects).toContain(uploadedBookCfp);
    expect(mocks.deletedObjects).toContain(uploadedCoverCfp);
  });
});

describe('unified single PIN across cloud sync and privacy mode', () => {
  it('uses one >=8-char arbitrary PIN and one RMK1 recovery key while keeping vaultKey off localStorage', async () => {
    await useSyncKeyStore.getState().initForUser('u-unified');
    const { recoveryKey } = await setupUnifiedPin('My@SecretPIN2026');
    expect(recoveryKey.startsWith('RMK1-')).toBe(true);

    const originalSyncKey = useSyncKeyStore.getState().syncKey!;
    const originalMasterKey = useSyncKeyStore.getState().masterKey!;
    expect(originalSyncKey).toBeTruthy();
    expect(originalMasterKey).toBeTruthy();

    // Privacy Mode is ready with the same PIN, locked by default, and masterKey/vaultKey are NOT persisted in localStorage.
    expect(usePrivacyStore.getState().hasPin).toBe(true);
    expect(usePrivacyStore.getState().isUnlocked).toBe(false);
    expect(usePrivacyStore.getState().vaultKey).toBeNull();
    const cachedSyncRaw = localStorage.getItem('readest-sync-key-v1') ?? '';
    expect(cachedSyncRaw).toContain(originalSyncKey);
    expect(cachedSyncRaw).not.toContain(originalMasterKey);

    // Unlocking Privacy Mode with the exact same PIN yields the derived vaultKey (distinct from syncKey).
    await expect(usePrivacyStore.getState().unlock('My@SecretPIN2026')).resolves.toBe(true);
    const originalVaultKey = usePrivacyStore.getState().vaultKey!;
    expect(originalVaultKey).toBeTruthy();
    expect(originalVaultKey).not.toBe(originalSyncKey);
    expect(cachedSyncRaw).not.toContain(originalVaultKey);

    // Changing the unified PIN (with Unicode characters) rotates BOTH stores while preserving both keys.
    await expect(changeUnifiedPin('My@SecretPIN2026', '新安全PIN!2027')).resolves.toBe(true);
    expect(useSyncKeyStore.getState().syncKey).toBe(originalSyncKey);
    expect(usePrivacyStore.getState().vaultKey).toBe(originalVaultKey);

    // Save privacy cloud record, then simulate a brand-new device.
    const privacyCloudRecord = usePrivacyStore.getState().getCloudRecord()!;
    localStorage.clear();
    useSyncKeyStore.setState(useSyncKeyStore.getInitialState());
    usePrivacyStore.setState(usePrivacyStore.getInitialState());

    await useSyncKeyStore.getState().initForUser('u-unified');
    await usePrivacyStore.getState().applyCloudRecord(privacyCloudRecord);
    expect(useSyncKeyStore.getState().status).toBe('needs_unlock');
    expect(usePrivacyStore.getState().isCloudUnlockRequired).toBe(true);

    // Entering the unified PIN ONCE unlocks cloud sync AND unblocks normal library without unlocking hidden books.
    await expect(unlockUnifiedPinForCloud('新安全PIN!2027')).resolves.toBe(true);
    expect(useSyncKeyStore.getState().status).toBe('unlocked');
    expect(useSyncKeyStore.getState().syncKey).toBe(originalSyncKey);
    expect(usePrivacyStore.getState().isCloudUnlockRequired).toBe(false);
    expect(usePrivacyStore.getState().isUnlocked).toBe(false);
    expect(usePrivacyStore.getState().vaultKey).toBeNull();

    // Entering the SAME PIN in Privacy Mode unlocks the exact same vaultKey.
    await expect(usePrivacyStore.getState().unlock('新安全PIN!2027')).resolves.toBe(true);
    expect(usePrivacyStore.getState().vaultKey).toBe(originalVaultKey);

    // One RMK1 recovery key recovers BOTH syncKey and vaultKey under a brand-new PIN.
    useSyncKeyStore.getState().clearForLogout();
    await useSyncKeyStore.getState().initForUser('u-unified');
    usePrivacyStore.getState().lock();
    await expect(recoverUnifiedPin(recoveryKey, 'Recovered#999')).resolves.toBe(true);
    expect(useSyncKeyStore.getState().syncKey).toBe(originalSyncKey);
    expect(usePrivacyStore.getState().vaultKey).toBe(originalVaultKey);
  });
});

describe('CloudEncryptionDialog UI', () => {
  it('sets up unified Security PIN and displays the single RMK1 recovery key', async () => {
    await useSyncKeyStore.getState().initForUser('u-dialog');
    render(<CloudEncryptionDialog />);

    expect(screen.getByText('Set Security PIN')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('New PIN'), {
      target: { value: 'dialog-PIN@123' },
    });
    fireEvent.change(screen.getByLabelText('Confirm PIN'), {
      target: { value: 'dialog-PIN@123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enable Encryption' }));

    await waitFor(() => expect(screen.getByText('Save Recovery Key')).toBeTruthy());
    expect(screen.getByText(/^RMK1-/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(useSyncKeyStore.getState().promptOpen).toBe(false);
  });
});

describe('P0 encryption migration progress, cancellation, and unlock auto-push', () => {
  it('reports per-book migration progress and stops immediately when aborted', async () => {
    const { fs } = createMemoryFs();
    await useSyncKeyStore.getState().initForUser('u-mig');
    await useSyncKeyStore.getState().setupPassphrase('MigPin@2027');

    const books: Book[] = [
      {
        hash: 'aaaa1111aaaa1111aaaa1111aaaa1111',
        format: 'EPUB',
        title: 'First Book',
        author: 'Author 1',
        createdAt: 100,
        updatedAt: 100,
      },
      {
        hash: 'bbbb2222bbbb2222bbbb2222bbbb2222',
        format: 'EPUB',
        title: 'Second Book',
        author: 'Author 2',
        createdAt: 200,
        updatedAt: 200,
      },
    ];
    useLibraryStore.getState().setLibrary(books);

    const controller = new AbortController();
    const progressLog: PublicMigrationProgress[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ books: body.books ?? [], configs: [], notes: [] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    localStorage.setItem('token', 'mock-token');

    const mockAppService = {
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      createDir: fs.createDir,
      deleteDir: fs.removeDir,
      openFile: fs.openFile,
      saveLibraryBooks: vi.fn(async () => {}),
    } as unknown as AppService;

    try {
      const result = await migrateAllPublicBooksToEncryptedSync(mockAppService, {
        signal: controller.signal,
        onProgress: (p) => {
          progressLog.push(p);
          if (p.completed === 1) controller.abort();
        },
      });
      expect(result.cancelled).toBe(true);
      expect(result.total).toBe(2);
      expect(result.migrated).toBe(1);
      expect(progressLog[0]?.total).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('flushes unsynced offline library edits encrypted immediately on unlock', async () => {
    await useSyncKeyStore.getState().initForUser('u-flush');
    await useSyncKeyStore.getState().setupPassphrase('FlushPin@2027');

    const bookHash = 'cccc3333cccc3333cccc3333cccc3333';
    useLibraryStore.getState().setLibrary([
      {
        hash: bookHash,
        format: 'EPUB',
        title: 'Offline Book',
        author: 'Offline Author',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ]);

    const pushedPayloads: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') {
        pushedPayloads.push(String(init.body));
        const parsed = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ books: parsed.books ?? [], configs: [], notes: [] }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 200 });
    });
    localStorage.setItem('token', 'mock-token');

    const saveLibraryBooks = vi.fn(async () => {});
    try {
      const count = await flushPendingEncryptedLibraryPush({
        saveLibraryBooks,
      } as unknown as AppService);
      expect(count).toBe(1);
      expect(pushedPayloads).toHaveLength(1);
      expect(pushedPayloads[0]).not.toContain('Offline Book');
      expect(pushedPayloads[0]).not.toContain(bookHash);
      expect(useLibraryStore.getState().library[0]?.syncedAt).toBeTruthy();
      expect(saveLibraryBooks).toHaveBeenCalledOnce();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
