import { describe, expect, it } from 'vitest';

import type { Book } from '@/types/book';
import {
  createAnnotation,
  exportAnnotationsToMarkdown,
  getActiveAnnotations,
  mergeAnnotations,
  removeAnnotationFromList,
  updateAnnotationInList,
} from '@/utils/annotation';
import {
  collectLibraryGroups,
  collectLibraryTags,
  getEffectiveReadingStatus,
  mergeBookRecords,
  normalizeTags,
} from '@/utils/bookOrganization';

describe('book organization utilities', () => {
  const baseBook: Book = {
    hash: 'h1',
    format: 'EPUB',
    title: 'Original Title',
    author: 'Original Author',
    createdAt: 1000,
    updatedAt: 2000,
  };

  it('infers reading status from progress when no explicit readingStatus is stored', () => {
    expect(getEffectiveReadingStatus(baseBook)).toBe('unread');
    expect(getEffectiveReadingStatus({ ...baseBook, progress: [5, 100] })).toBe('reading');
    expect(getEffectiveReadingStatus({ ...baseBook, progress: [100, 100] })).toBe('finished');
    expect(
      getEffectiveReadingStatus({
        ...baseBook,
        progress: [5, 100],
        readingStatus: 'finished',
      }),
    ).toBe('finished');
  });

  it('deduplicates and normalizes tags while collecting library shelves and tags', () => {
    expect(normalizeTags([' Fiction ', 'fiction', '', 'Sci-Fi', 'SCI-FI'])).toEqual([
      'Fiction',
      'Sci-Fi',
    ]);
    const books: Book[] = [
      { ...baseBook, hash: 'h1', groupId: 'g1', groupName: 'Favorites', tags: ['Fiction', 'Tech'] },
      { ...baseBook, hash: 'h2', groupId: 'g1', groupName: 'Favorites', tags: ['tech'] },
      { ...baseBook, hash: 'h3', groupId: 'g2', groupName: 'Work', tags: ['Design'] },
    ];
    expect(collectLibraryGroups(books)).toEqual([
      { id: 'g1', name: 'Favorites', count: 2 },
      { id: 'g2', name: 'Work', count: 1 },
    ]);
    expect(collectLibraryTags(books)).toEqual([
      { tag: 'Tech', count: 2 },
      { tag: 'Design', count: 1 },
      { tag: 'Fiction', count: 1 },
    ]);
  });

  it('merges readingStatus and metadata using their independent field-level LWW timestamps', () => {
    const local: Book = {
      ...baseBook,
      title: 'Renamed Locally',
      author: 'Local Author',
      metadataUpdatedAt: 9000,
      readingStatus: 'reading',
      readingStatusUpdatedAt: 3000,
      updatedAt: 4000,
    };
    const cloud: Book = {
      ...baseBook,
      title: 'Old Cloud Title',
      author: 'Old Cloud Author',
      metadataUpdatedAt: 5000,
      readingStatus: 'finished',
      readingStatusUpdatedAt: 8000,
      progress: [100, 100],
      updatedAt: 8000,
    };

    const merged = mergeBookRecords(local, cloud, 10000);
    // Cloud won row-level updatedAt and readingStatusUpdatedAt, but local metadataUpdatedAt is newer.
    expect(merged.progress).toEqual([100, 100]);
    expect(merged.readingStatus).toBe('finished');
    expect(merged.readingStatusUpdatedAt).toBe(8000);
    expect(merged.title).toBe('Renamed Locally');
    expect(merged.author).toBe('Local Author');
    expect(merged.metadataUpdatedAt).toBe(9000);
  });
});

describe('annotation utilities', () => {
  it('supports create, update, tombstone delete, LWW merge, and Markdown export', () => {
    const a1 = createAnnotation(
      {
        bookHash: 'h1',
        cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:10)',
        text: 'First quote',
        color: 'yellow',
        style: 'highlight',
        note: 'Initial note',
      },
      1000,
    );
    const updated = updateAnnotationInList(
      [a1],
      a1.id,
      { color: 'green', note: 'Updated note' },
      2000,
    );
    expect(updated[0]?.color).toBe('green');
    expect(updated[0]?.note).toBe('Updated note');

    const remoteOlder = { ...a1, color: 'red', updatedAt: 1500 };
    const remoteNewer = createAnnotation(
      {
        bookHash: 'h1',
        cfi: 'epubcfi(/6/6!/4/2,/1:0,/1:8)',
        text: 'Second quote',
        color: 'blue',
      },
      2500,
    );

    const merged = mergeAnnotations(updated, [remoteOlder, remoteNewer]);
    expect(merged).toHaveLength(2);
    expect(merged.find((item) => item.id === a1.id)?.color).toBe('green');

    const afterDelete = removeAnnotationFromList(merged, remoteNewer.id, 3000);
    expect(getActiveAnnotations(afterDelete)).toHaveLength(1);

    const markdown = exportAnnotationsToMarkdown('Sample Book', afterDelete, 'Jane Doe');
    expect(markdown).toContain('# Sample Book');
    expect(markdown).toContain('> First quote');
    expect(markdown).toContain('Updated note');
    expect(markdown).not.toContain('Second quote');
  });
});
