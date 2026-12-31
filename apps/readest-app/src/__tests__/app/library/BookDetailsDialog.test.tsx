import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Book } from '@/types/book';
import BookDetailsDialog from '@/app/library/components/BookDetailsDialog';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, params?: Record<string, string>) =>
    params ? key.replace(/\{\{(\w+)\}\}/g, (_, k) => params[k] ?? '') : key,
}));

vi.mock('@/components/BookCover', () => ({
  default: () => <div data-testid='book-cover' />,
}));

vi.mock('@/components/Dialog', () => ({
  default: ({
    header,
    children,
  }: {
    header: (onClose: () => void) => React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div role='dialog'>
      {header(() => {})}
      {children}
    </div>
  ),
}));

afterEach(cleanup);

describe('BookDetailsDialog', () => {
  const sampleBook: Book = {
    hash: 'hash-1',
    format: 'EPUB',
    title: 'Dune',
    author: 'Frank Herbert',
    progress: [10, 100],
    createdAt: 1000,
    updatedAt: 2000,
  };

  it('saves updated metadata, reading status, shelf group, and normalized tags with timestamps', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <BookDetailsDialog
        book={sampleBook}
        existingGroups={[{ id: 'group-scifi', name: 'Sci-Fi', count: 2 }]}
        existingTags={[{ tag: 'Classic', count: 3 }]}
        onClose={onClose}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Dune (Deluxe)' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Finished' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sci-Fi' }));
    fireEvent.change(screen.getByLabelText('Tags'), { target: { value: 'Desert, Classic' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0]![0] as Book;
    expect(saved.title).toBe('Dune (Deluxe)');
    expect(saved.metadataUpdatedAt).toBeGreaterThan(2000);
    expect(saved.readingStatus).toBe('finished');
    expect(saved.readingStatusUpdatedAt).toBeGreaterThan(2000);
    expect(saved.groupId).toBe('group-scifi');
    expect(saved.groupName).toBe('Sci-Fi');
    expect(saved.tags).toEqual(['Desert', 'Classic']);
    expect(onClose).toHaveBeenCalled();
  });
});
