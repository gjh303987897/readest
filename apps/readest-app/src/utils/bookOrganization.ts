import type { Book, BookReadingStatus } from '@/types/book';
import { pickFresherCover } from '@/app/library/utils/libraryUtils';

export const MAX_BOOK_TAGS = 100;
export const MAX_BOOK_TAG_LENGTH = 512;

export const normalizeReadingStatus = (value?: string | null): BookReadingStatus | null => {
  if (value === 'unread' || value === 'reading' || value === 'finished') return value;
  return null;
};

export const getEffectiveReadingStatus = (
  book: Pick<Book, 'readingStatus' | 'progress'>,
): BookReadingStatus => {
  const explicit = normalizeReadingStatus(book.readingStatus);
  if (explicit) return explicit;
  const [current, total] = book.progress ?? [0, 0];
  if (total > 0 && current >= total) return 'finished';
  if (total > 0 && current > 0) return 'reading';
  return 'unread';
};

export const normalizeTags = (tags?: string[] | null): string[] => {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const clean = raw.replace(/\0/g, '').trim().slice(0, MAX_BOOK_TAG_LENGTH);
    if (!clean) continue;
    const key = clean.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(clean);
    if (normalized.length >= MAX_BOOK_TAGS) break;
  }
  return normalized;
};

export const normalizeGroupName = (value?: string | null): string | null => {
  const clean = value?.replace(/\0/g, '').trim() ?? '';
  return clean ? clean : null;
};

export const createGroupId = (groupName: string): string => {
  const normalized = groupName.trim().toLocaleLowerCase();
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return `group-${hash.toString(36)}`;
};

export interface LibraryGroupSummary {
  id: string;
  name: string;
  count: number;
}

export const collectLibraryGroups = (books: Book[]): LibraryGroupSummary[] => {
  const groups = new Map<string, LibraryGroupSummary>();
  for (const book of books) {
    const name = normalizeGroupName(book.groupName);
    if (!name) continue;
    const id = book.groupId || createGroupId(name);
    const existing = groups.get(id);
    if (existing) {
      existing.count += 1;
    } else {
      groups.set(id, { id, name, count: 1 });
    }
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
};

export const collectLibraryTags = (books: Book[]): Array<{ tag: string; count: number }> => {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const book of books) {
    for (const tag of normalizeTags(book.tags)) {
      const key = tag.toLocaleLowerCase();
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { tag, count: 1 });
      }
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
};

const ts = (value?: number | null) => value ?? 0;

/**
 * Field-level LWW merge between local and cloud book records, mirroring the
 * merge rules in readest-server-tiny (`internal/server/sync.go`):
 * - Main row: max(updatedAt, deletedAt), cloud wins ties
 * - Cover: coverUpdatedAt
 * - Reading status: readingStatusUpdatedAt
 * - Metadata (title, author, sourceTitle, metadata): metadataUpdatedAt
 */
export const mergeBookRecords = (local: Book, cloud: Book, syncedAt = Date.now()): Book => {
  const cloudRowNewer =
    Math.max(cloud.updatedAt, cloud.deletedAt ?? 0) >=
    Math.max(local.updatedAt, local.deletedAt ?? 0);
  const base = cloudRowNewer ? { ...local, ...cloud, syncedAt } : { ...cloud, ...local, syncedAt };

  const cover = pickFresherCover(local, cloud);

  const cloudStatusNewer = ts(cloud.readingStatusUpdatedAt) >= ts(local.readingStatusUpdatedAt);
  const hasAnyStatusTimestamp =
    ts(cloud.readingStatusUpdatedAt) > 0 || ts(local.readingStatusUpdatedAt) > 0;
  const readingStatus = hasAnyStatusTimestamp
    ? cloudStatusNewer
      ? (cloud.readingStatus ?? null)
      : (local.readingStatus ?? null)
    : (base.readingStatus ?? null);
  const readingStatusUpdatedAt = hasAnyStatusTimestamp
    ? cloudStatusNewer
      ? (cloud.readingStatusUpdatedAt ?? null)
      : (local.readingStatusUpdatedAt ?? null)
    : (base.readingStatusUpdatedAt ?? null);

  const hasAnyMetadataTimestamp =
    ts(cloud.metadataUpdatedAt) > 0 || ts(local.metadataUpdatedAt) > 0;
  const cloudMetadataNewer = ts(cloud.metadataUpdatedAt) >= ts(local.metadataUpdatedAt);
  const metadataWinner = hasAnyMetadataTimestamp ? (cloudMetadataNewer ? cloud : local) : base;

  return {
    ...base,
    title: metadataWinner.title,
    author: metadataWinner.author,
    sourceTitle: metadataWinner.sourceTitle,
    metadata: metadataWinner.metadata,
    metadataUpdatedAt: hasAnyMetadataTimestamp
      ? (metadataWinner.metadataUpdatedAt ?? null)
      : (base.metadataUpdatedAt ?? null),
    readingStatus,
    readingStatusUpdatedAt,
    coverHash: cover.coverHash,
    coverUpdatedAt: cover.coverUpdatedAt,
    coverImageUrl: local.coverImageUrl,
  };
};

export const applyBatchReadingStatus = (
  books: Book[],
  selectedHashes: ReadonlySet<string>,
  status: BookReadingStatus,
  now = Date.now(),
): Book[] =>
  books.map((book) => {
    if (!selectedHashes.has(book.hash)) return book;
    return {
      ...book,
      readingStatus: status,
      readingStatusUpdatedAt: now,
      updatedAt: now,
    };
  });

export const applyBatchShelf = (
  books: Book[],
  selectedHashes: ReadonlySet<string>,
  shelfName: string | null,
  now = Date.now(),
): Book[] => {
  const cleanName = normalizeGroupName(shelfName);
  const groupId = cleanName ? createGroupId(cleanName) : null;
  return books.map((book) => {
    if (!selectedHashes.has(book.hash)) return book;
    return {
      ...book,
      groupId,
      groupName: cleanName,
      updatedAt: now,
    };
  });
};

export const applyBatchAddTags = (
  books: Book[],
  selectedHashes: ReadonlySet<string>,
  tagsToAdd: string[],
  now = Date.now(),
): Book[] => {
  const cleanToAdd = normalizeTags(tagsToAdd);
  if (cleanToAdd.length === 0) return books;
  return books.map((book) => {
    if (!selectedHashes.has(book.hash)) return book;
    return {
      ...book,
      tags: normalizeTags([...(book.tags ?? []), ...cleanToAdd]),
      updatedAt: now,
    };
  });
};
