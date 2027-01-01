import { EXTS } from '@/libs/document';
import type { BookNav } from '@/services/nav';
import {
  decryptVaultBytes,
  decryptVaultJson,
  deriveHiddenCloudId,
  encryptVaultBytes,
  encryptVaultJson,
} from '@/services/vaultCrypto';
import { usePrivacyStore } from '@/store/privacyStore';
import type { Book } from '@/types/book';
import type { FileSystem } from '@/types/system';
import { makeSafeFilename } from '@/utils/misc';

export const VAULT_LIBRARY_FILENAME = 'vault_library.enc';

export const getVaultBookDir = (cloudId: string) => cloudId;
export const getVaultBookFilename = (cloudId: string) => `${cloudId}/book.enc`;
export const getVaultCoverFilename = (cloudId: string) => `${cloudId}/cover.enc`;
export const getVaultConfigFilename = (cloudId: string) => `${cloudId}/config.enc`;
export const getVaultNavFilename = (cloudId: string) => `${cloudId}/nav.enc`;

const hiddenCoverBlobUrls = new Map<string, string>();

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

export const registerHiddenCoverBlobUrl = (bookHash: string, url: string): string => {
  const previous = hiddenCoverBlobUrls.get(bookHash);
  if (previous && previous !== url && typeof URL !== 'undefined' && URL.revokeObjectURL) {
    URL.revokeObjectURL(previous);
  }
  hiddenCoverBlobUrls.set(bookHash, url);
  return url;
};

export const revokeHiddenCoverBlobUrl = (bookHash: string): void => {
  const previous = hiddenCoverBlobUrls.get(bookHash);
  if (previous && typeof URL !== 'undefined' && URL.revokeObjectURL) {
    URL.revokeObjectURL(previous);
  }
  hiddenCoverBlobUrls.delete(bookHash);
};

export const revokeAllHiddenCoverBlobUrls = (): void => {
  if (typeof URL !== 'undefined' && URL.revokeObjectURL) {
    for (const url of hiddenCoverBlobUrls.values()) {
      URL.revokeObjectURL(url);
    }
  }
  hiddenCoverBlobUrls.clear();
};

export const isBookHiddenInPrivacy = (bookHash: string): boolean => {
  if (!bookHash) return false;
  const state = usePrivacyStore.getState();
  if (!Array.isArray(state?.hiddenBookHashes) || state.hiddenBookHashes.length === 0) {
    return false;
  }
  const target = bookHash.toLowerCase();
  return state.hiddenBookHashes.some((hash) => hash.toLowerCase() === target);
};

export const getUnlockedVaultKey = (): string | null => {
  const state = usePrivacyStore.getState();
  return state?.isUnlocked && typeof state.vaultKey === 'string' ? state.vaultKey : null;
};

export const getActiveVaultContext = async (
  localBookHash: string,
): Promise<{ vaultKey: string; cloudId: string } | null> => {
  if (!isBookHiddenInPrivacy(localBookHash)) return null;
  const vaultKey = getUnlockedVaultKey();
  if (!vaultKey) return null;
  const state = usePrivacyStore.getState();
  const cloudId =
    (typeof state.getCloudId === 'function' ? await state.getCloudId(localBookHash) : null) ??
    (await deriveHiddenCloudId(vaultKey, localBookHash));
  return { vaultKey, cloudId };
};

export const loadVaultLibraryBooks = async (fs: FileSystem): Promise<Book[]> => {
  const vaultKey = getUnlockedVaultKey();
  if (!vaultKey) return [];
  try {
    if (!(await fs.exists(VAULT_LIBRARY_FILENAME, 'Books'))) return [];
    const raw = (await fs.readFile(VAULT_LIBRARY_FILENAME, 'Books', 'text')) as string;
    if (!raw) return [];
    const books = await decryptVaultJson<Book[]>(
      vaultKey,
      'library',
      'local-library',
      'library',
      raw,
    );
    return Array.isArray(books) ? books : [];
  } catch (error) {
    console.warn('Failed to decrypt vault library:', error);
    return [];
  }
};

export const saveVaultLibraryBooks = async (
  fs: FileSystem,
  hiddenBooks: Book[],
  options?: { replace?: boolean },
): Promise<void> => {
  const vaultKey = getUnlockedVaultKey();
  if (!vaultKey) return;

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const sanitized = hiddenBooks.map(({ coverImageUrl, ...rest }) => rest);
  let toPersist = sanitized;
  if (!options?.replace) {
    const existing = await loadVaultLibraryBooks(fs);
    const hiddenSet = new Set(usePrivacyStore.getState().hiddenBookHashes ?? []);
    const merged = new Map<string, Book>();
    for (const book of existing) {
      if (hiddenSet.has(book.hash)) merged.set(book.hash, book);
    }
    for (const book of sanitized) {
      const current = merged.get(book.hash);
      if (
        !current ||
        Math.max(current.updatedAt ?? current.lastUpdated ?? 0, current.deletedAt ?? 0) <=
          Math.max(book.updatedAt ?? 0, book.deletedAt ?? 0)
      ) {
        merged.set(book.hash, book);
      }
    }
    toPersist = Array.from(merged.values());
  }

  if (toPersist.length === 0) {
    if (await fs.exists(VAULT_LIBRARY_FILENAME, 'Books')) {
      await fs.removeFile(VAULT_LIBRARY_FILENAME, 'Books');
    }
    return;
  }

  const encrypted = await encryptVaultJson(
    vaultKey,
    'library',
    'local-library',
    'library',
    toPersist,
  );
  await fs.writeFile(VAULT_LIBRARY_FILENAME, 'Books', encrypted);
};

export const readEncryptedBookFile = async (
  fs: FileSystem,
  book: Book,
  vaultKey: string,
  cloudId: string,
): Promise<File> => {
  const path = getVaultBookFilename(cloudId);
  const raw = (await fs.readFile(path, 'Books', 'binary')) as ArrayBuffer;
  const plainBytes = await decryptVaultBytes(vaultKey, cloudId, 'book', new Uint8Array(raw));
  const filename = `${makeSafeFilename(book.sourceTitle || book.title)}.${EXTS[book.format]}`;
  return new File([toArrayBuffer(plainBytes)], filename, { type: 'application/octet-stream' });
};

export const writeEncryptedBookBytes = async (
  fs: FileSystem,
  cloudId: string,
  vaultKey: string,
  plainBytes: Uint8Array,
): Promise<void> => {
  await fs.createDir(getVaultBookDir(cloudId), 'Books', true);
  const encrypted = await encryptVaultBytes(vaultKey, cloudId, 'book', plainBytes);
  await fs.writeFile(getVaultBookFilename(cloudId), 'Books', toArrayBuffer(encrypted));
};

export const writeEncryptedCoverBytes = async (
  fs: FileSystem,
  cloudId: string,
  vaultKey: string,
  plainBytes: Uint8Array,
): Promise<void> => {
  await fs.createDir(getVaultBookDir(cloudId), 'Books', true);
  const encrypted = await encryptVaultBytes(vaultKey, cloudId, 'cover', plainBytes);
  await fs.writeFile(getVaultCoverFilename(cloudId), 'Books', toArrayBuffer(encrypted));
};

export const generateEncryptedCoverUrl = async (
  fs: FileSystem,
  book: Book,
  vaultKey: string,
  cloudId: string,
): Promise<string> => {
  const path = getVaultCoverFilename(cloudId);
  if (!(await fs.exists(path, 'Books'))) return '';
  try {
    const raw = (await fs.readFile(path, 'Books', 'binary')) as ArrayBuffer;
    const plainBytes = await decryptVaultBytes(vaultKey, cloudId, 'cover', new Uint8Array(raw));
    const blob = new Blob([toArrayBuffer(plainBytes)], { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    return registerHiddenCoverBlobUrl(book.hash, url);
  } catch (error) {
    console.warn('Failed to decrypt hidden book cover:', error);
    return '';
  }
};

export const readEncryptedConfigText = async (
  fs: FileSystem,
  vaultKey: string,
  cloudId: string,
): Promise<string | null> => {
  const path = getVaultConfigFilename(cloudId);
  if (!(await fs.exists(path, 'Books'))) return null;
  try {
    const raw = (await fs.readFile(path, 'Books', 'text')) as string;
    return await decryptVaultJson<string>(vaultKey, cloudId, 'local-config', 'config', raw);
  } catch {
    return null;
  }
};

export const writeEncryptedConfigText = async (
  fs: FileSystem,
  vaultKey: string,
  cloudId: string,
  serializedConfig: string,
): Promise<void> => {
  await fs.createDir(getVaultBookDir(cloudId), 'Books', true);
  const encrypted = await encryptVaultJson(
    vaultKey,
    cloudId,
    'local-config',
    'config',
    serializedConfig,
  );
  await fs.writeFile(getVaultConfigFilename(cloudId), 'Books', encrypted);
};

export const readEncryptedNav = async (
  fs: FileSystem,
  vaultKey: string,
  cloudId: string,
): Promise<BookNav | null> => {
  const path = getVaultNavFilename(cloudId);
  if (!(await fs.exists(path, 'Books'))) return null;
  try {
    const raw = (await fs.readFile(path, 'Books', 'text')) as string;
    const parsed = await decryptVaultJson<BookNav>(vaultKey, cloudId, 'local-nav', 'nav', raw);
    return parsed && typeof parsed.version === 'number' ? parsed : null;
  } catch {
    return null;
  }
};

export const writeEncryptedNav = async (
  fs: FileSystem,
  vaultKey: string,
  cloudId: string,
  nav: BookNav,
): Promise<void> => {
  await fs.createDir(getVaultBookDir(cloudId), 'Books', true);
  const encrypted = await encryptVaultJson(vaultKey, cloudId, 'local-nav', 'nav', nav);
  await fs.writeFile(getVaultNavFilename(cloudId), 'Books', encrypted);
};
