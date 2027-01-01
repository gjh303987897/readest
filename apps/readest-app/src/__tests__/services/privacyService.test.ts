import { describe, expect, it } from 'vitest';

import {
  createEncryptedPrivacyEnvelope,
  createPrivacyCredential,
  decryptPrivacyEnvelope,
  filterAccessibleBooks,
  verifyPrivacyPin,
} from '@/services/privacyService';
import type { Book } from '@/types/book';

const makeBook = (hash: string): Book => ({
  hash,
  format: 'EPUB',
  title: hash,
  author: 'Author',
  createdAt: 1,
  updatedAt: 1,
});

describe('privacyService', () => {
  it('stores a salted verifier instead of the PIN and verifies it', async () => {
    const credential = await createPrivacyCredential('12345678');

    expect(JSON.stringify(credential)).not.toContain('12345678');
    await expect(verifyPrivacyPin('12345678', credential)).resolves.toBe(true);
    await expect(verifyPrivacyPin('87654321', credential)).resolves.toBe(false);
    await expect(createPrivacyCredential('1234567')).rejects.toThrow(
      'PIN must be at least 8 characters',
    );

    const mixedCredential = await createPrivacyCredential('MyPin@2026!');
    await expect(verifyPrivacyPin('MyPin@2026!', mixedCredential)).resolves.toBe(true);
    await expect(verifyPrivacyPin('MyPin@2026', mixedCredential)).resolves.toBe(false);
  });

  it('rejects corrupted credentials without throwing', async () => {
    const credential = await createPrivacyCredential('12345678');

    await expect(
      verifyPrivacyPin('12345678', { ...credential, verifier: 'not-base64' }),
    ).resolves.toBe(false);
  });

  it('filters hidden books while privacy mode is locked', () => {
    const books = [makeBook('public'), makeBook('private')];

    expect(filterAccessibleBooks(books, ['private'], false).map((book) => book.hash)).toEqual([
      'public',
    ]);
    expect(filterAccessibleBooks(books, ['private'], true).map((book) => book.hash)).toEqual([
      'public',
      'private',
    ]);
  });

  it('encrypts synced privacy data without exposing the PIN or hidden hashes', async () => {
    const credential = await createPrivacyCredential('12345678');
    const envelope = await createEncryptedPrivacyEnvelope('12345678', {
      credential,
      hiddenBookHashes: ['private-book-hash'],
    });

    expect(JSON.stringify(envelope)).not.toContain('12345678');
    expect(JSON.stringify(envelope)).not.toContain('private-book-hash');
    await expect(decryptPrivacyEnvelope('12345678', envelope)).resolves.toEqual({
      credential,
      hiddenBookHashes: ['private-book-hash'],
    });
    await expect(decryptPrivacyEnvelope('00000000', envelope)).rejects.toThrow();
  });
});
