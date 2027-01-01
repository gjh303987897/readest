import { SyncClient } from '@/libs/sync';
import { getUnlockedVaultKey, isBookHiddenInPrivacy } from '@/services/vaultLocal';
import type { AnnotationColor, Book, BookNote } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import type { AppService } from '@/types/system';
import { normalizeAnnotationColor } from '@/utils/annotation';
import { formatAuthors } from '@/utils/book';
import { transformBookmarkToBookNote } from '@/utils/transform';

export type GlobalNoteKind = 'annotation' | 'bookmark';

export interface GlobalNoteItem {
  id: string;
  bookHash: string;
  bookTitle: string;
  bookAuthor: string;
  coverImageUrl?: string | null;
  isHidden: boolean;
  kind: GlobalNoteKind;
  cfi: string;
  text: string;
  note: string;
  color: AnnotationColor;
  label?: string;
  createdAt: number;
  updatedAt: number;
}

export interface GlobalNoteFilters {
  query?: string;
  bookHash?: string;
  kind?: 'all' | GlobalNoteKind;
  color?: 'all' | AnnotationColor;
  notesOnly?: boolean;
}

export const loadAllLibraryNotes = async (
  appService: AppService | null | undefined,
  books: Book[],
  settings: SystemSettings,
): Promise<GlobalNoteItem[]> => {
  if (!appService || typeof appService.loadBookConfig !== 'function') return [];

  const vaultUnlocked = Boolean(getUnlockedVaultKey());
  const accessible = books.filter((book) => {
    if (book.deletedAt) return false;
    if (isBookHiddenInPrivacy(book.hash) && !vaultUnlocked) return false;
    return true;
  });

  const allItems: GlobalNoteItem[] = [];
  const BATCH_SIZE = 12;

  for (let i = 0; i < accessible.length; i += BATCH_SIZE) {
    const slice = accessible.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      slice.map(async (book): Promise<GlobalNoteItem[]> => {
        try {
          const config = await appService.loadBookConfig(book, settings);
          const author = formatAuthors(book.author, book.primaryLanguage) || '';
          const isHidden = isBookHiddenInPrivacy(book.hash);
          const out: GlobalNoteItem[] = [];

          for (const ann of config.annotations ?? []) {
            if (ann.deletedAt) continue;
            out.push({
              id: ann.id,
              bookHash: book.hash,
              bookTitle: book.title,
              bookAuthor: author,
              coverImageUrl: book.coverImageUrl ?? null,
              isHidden,
              kind: 'annotation',
              cfi: ann.cfi ?? '',
              text: ann.text ?? '',
              note: ann.note ?? '',
              color: normalizeAnnotationColor(ann.color),
              createdAt: ann.createdAt ?? ann.updatedAt ?? 0,
              updatedAt: ann.updatedAt ?? ann.createdAt ?? 0,
            });
          }

          for (const bm of config.bookmarks ?? []) {
            if (bm.deletedAt) continue;
            out.push({
              id: bm.id,
              bookHash: book.hash,
              bookTitle: book.title,
              bookAuthor: author,
              coverImageUrl: book.coverImageUrl ?? null,
              isHidden,
              kind: 'bookmark',
              cfi: bm.location ?? '',
              text: bm.title ?? '',
              note: '',
              color: 'blue',
              label: bm.sectionLabel || bm.title,
              createdAt: bm.createdAt ?? bm.updatedAt ?? 0,
              updatedAt: bm.updatedAt ?? bm.createdAt ?? 0,
            });
          }

          return out;
        } catch {
          return [];
        }
      }),
    );
    for (const chunk of results) {
      allItems.push(...chunk);
    }
  }

  return allItems.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
};

export const filterGlobalNotes = (
  items: GlobalNoteItem[],
  filters: GlobalNoteFilters,
): GlobalNoteItem[] => {
  const query = filters.query?.trim().toLocaleLowerCase() ?? '';
  return items.filter((item) => {
    if (filters.bookHash && item.bookHash !== filters.bookHash) return false;
    if (filters.kind && filters.kind !== 'all' && item.kind !== filters.kind) return false;
    if (
      filters.color &&
      filters.color !== 'all' &&
      (item.kind !== 'annotation' || item.color !== filters.color)
    ) {
      return false;
    }
    if (filters.notesOnly && !item.note.trim()) return false;
    if (query) {
      const hay =
        `${item.bookTitle}\n${item.bookAuthor}\n${item.text}\n${item.note}\n${item.label ?? ''}`.toLocaleLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
};

export const exportGlobalNotesAsMarkdown = (items: GlobalNoteItem[]): string => {
  const byBook = new Map<string, { title: string; author: string; notes: GlobalNoteItem[] }>();
  for (const item of items) {
    const existing = byBook.get(item.bookHash);
    if (existing) {
      existing.notes.push(item);
    } else {
      byBook.set(item.bookHash, {
        title: item.bookTitle,
        author: item.bookAuthor,
        notes: [item],
      });
    }
  }

  const lines: string[] = [
    '# Reading Notes & Highlights',
    '',
    `Exported: ${new Date().toISOString().slice(0, 10)} · ${items.length} item(s) across ${byBook.size} book(s)`,
    '',
  ];

  for (const group of byBook.values()) {
    lines.push(group.author ? `## ${group.title} — ${group.author}` : `## ${group.title}`);
    lines.push('');
    for (const item of group.notes) {
      const dateStr = item.updatedAt ? new Date(item.updatedAt).toISOString().slice(0, 10) : '';
      if (item.kind === 'bookmark') {
        const heading = item.label || item.text || 'Bookmark';
        lines.push(`- **Bookmark**: ${heading}${dateStr ? ` *(${dateStr})*` : ''}`);
        if (item.text && item.text !== heading) {
          lines.push(`  > ${item.text.replace(/\r?\n/g, '\n  > ')}`);
        }
      } else {
        if (item.text) {
          lines.push(`> ${item.text.replace(/\r?\n/g, '\n> ')}`);
        }
        if (item.note.trim()) {
          lines.push('');
          lines.push(item.note.trim());
        }
        if (dateStr) {
          lines.push('');
          lines.push(`*${item.color} · ${dateStr}*`);
        }
      }
      lines.push('');
    }
  }

  return `${lines.join('\n').trim()}\n`;
};

export const deleteGlobalNote = async (
  appService: AppService,
  book: Book,
  settings: SystemSettings,
  item: GlobalNoteItem,
  isLoggedIn: boolean,
): Promise<boolean> => {
  const config = await appService.loadBookConfig(book, settings);
  const now = Date.now();
  let syncNote: BookNote | null = null;

  if (item.kind === 'annotation') {
    const existing = (config.annotations ?? []).find((a) => a.id === item.id);
    if (!existing) return false;
    config.annotations = (config.annotations ?? []).map((a) =>
      a.id === item.id ? { ...a, deletedAt: now, updatedAt: now } : a,
    );
    syncNote = {
      ...existing,
      bookHash: book.hash,
      metaHash: existing.metaHash ?? book.metaHash,
      type: 'annotation',
      deletedAt: now,
      updatedAt: now,
    };
  } else {
    const existing = (config.bookmarks ?? []).find((b) => b.id === item.id);
    if (!existing) return false;
    config.bookmarks = (config.bookmarks ?? []).map((b) =>
      b.id === item.id ? { ...b, deletedAt: now, updatedAt: now } : b,
    );
    syncNote = transformBookmarkToBookNote(
      { ...existing, deletedAt: now, updatedAt: now },
      book.hash,
      book.metaHash,
    );
  }

  config.updatedAt = now;
  await appService.saveBookConfig(book, config, settings);

  if (isLoggedIn && syncNote) {
    try {
      await new SyncClient().pushChanges({ notes: [syncNote] });
    } catch (error) {
      console.warn('Failed to push deleted note tombstone:', error);
    }
  }
  return true;
};
