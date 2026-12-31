import clsx from 'clsx';
import { useState, type FormEvent } from 'react';
import { BookMarked, BookOpen, CheckCircle2, Folder, Plus, Tag, X } from 'lucide-react';

import type { Book, BookReadingStatus } from '@/types/book';
import { useTranslation } from '@/hooks/useTranslation';
import { formatAuthors } from '@/utils/book';
import {
  createGroupId,
  getEffectiveReadingStatus,
  MAX_BOOK_TAGS,
  normalizeGroupName,
  normalizeTags,
  type LibraryGroupSummary,
} from '@/utils/bookOrganization';
import BookCover from '@/components/BookCover';
import Dialog from '@/components/Dialog';
import { BoxedList, SettingsInput, SettingsRow } from '@/components/settings/primitives';

interface BookDetailsDialogProps {
  book: Book;
  existingGroups: LibraryGroupSummary[];
  existingTags: Array<{ tag: string; count: number }>;
  onClose: () => void;
  onSave: (updatedBook: Book) => Promise<void> | void;
}

const BookDetailsDialog = ({
  book,
  existingGroups,
  existingTags,
  onClose,
  onSave,
}: BookDetailsDialogProps) => {
  const _ = useTranslation();
  const [title, setTitle] = useState(book.title);
  const [author, setAuthor] = useState(book.author);
  const [readingStatus, setReadingStatus] = useState<BookReadingStatus>(() =>
    getEffectiveReadingStatus(book),
  );
  const [groupName, setGroupName] = useState(book.groupName ?? '');
  const [tags, setTags] = useState<string[]>(() => normalizeTags(book.tags));
  const [tagDraft, setTagDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const [currentPage, totalPages] = book.progress ?? [0, 0];
  const percent =
    totalPages > 0 ? Math.min(100, Math.max(0, Math.round((currentPage / totalPages) * 100))) : 0;

  const addTagsFromInput = (raw: string) => {
    const pieces = raw
      .split(/[,，\n]/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;
    setTags((current) => normalizeTags([...current, ...pieces]));
    setTagDraft('');
  };

  const removeTag = (target: string) => {
    const key = target.toLocaleLowerCase();
    setTags((current) => current.filter((item) => item.toLocaleLowerCase() !== key));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const cleanTitle = title.trim() || book.title;
    const cleanAuthor = author.trim();
    const cleanGroupName = normalizeGroupName(groupName);
    const pendingTags = tagDraft.trim()
      ? normalizeTags([...tags, ...tagDraft.split(/[,，\n]/)])
      : normalizeTags(tags);

    const now = Date.now();
    const metadataChanged = cleanTitle !== book.title || cleanAuthor !== book.author;
    const statusChanged = readingStatus !== book.readingStatus;
    const matchedGroup = cleanGroupName
      ? existingGroups.find(
          (group) => group.name.toLocaleLowerCase() === cleanGroupName.toLocaleLowerCase(),
        )
      : undefined;
    const nextGroupId = cleanGroupName
      ? (matchedGroup?.id ??
        (book.groupName?.toLocaleLowerCase() === cleanGroupName.toLocaleLowerCase() && book.groupId
          ? book.groupId
          : createGroupId(cleanGroupName)))
      : null;

    const updatedBook: Book = {
      ...book,
      title: cleanTitle,
      author: cleanAuthor,
      ...(book.metadata && metadataChanged
        ? {
            metadata: {
              ...book.metadata,
              title: cleanTitle,
              author: cleanAuthor,
            },
          }
        : {}),
      metadataUpdatedAt: metadataChanged ? now : (book.metadataUpdatedAt ?? null),
      readingStatus,
      readingStatusUpdatedAt: statusChanged ? now : (book.readingStatusUpdatedAt ?? null),
      groupId: nextGroupId,
      groupName: cleanGroupName,
      tags: pendingTags,
      updatedAt: now,
    };

    setSaving(true);
    try {
      await onSave(updatedBook);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const statusOptions: Array<{
    id: BookReadingStatus;
    label: string;
    Icon: typeof BookOpen;
  }> = [
    { id: 'unread', label: _('Unread'), Icon: BookMarked },
    { id: 'reading', label: _('Reading'), Icon: BookOpen },
    { id: 'finished', label: _('Finished'), Icon: CheckCircle2 },
  ];

  const suggestedTags = existingTags.filter(
    (entry) => !tags.some((tag) => tag.toLocaleLowerCase() === entry.tag.toLocaleLowerCase()),
  );

  return (
    <Dialog
      isOpen
      title={_('Edit Book Info')}
      onClose={onClose}
      className='modal-open !z-[120]'
      boxClassName='not-eink:bg-base-200 sm:max-w-[540px] !rounded-2xl overflow-hidden'
      useOverlayScroll
      header={(close) => (
        <div className='flex h-12 w-full items-center justify-between gap-2 px-1'>
          <h2 className='ps-2 text-base font-semibold'>{_('Edit Book Info')}</h2>
          <button
            type='button'
            className='btn btn-ghost btn-circle h-8 min-h-8 w-8 p-0'
            title={_('Close')}
            aria-label={_('Close')}
            onClick={close}
          >
            <X className='h-4 w-4' />
          </button>
        </div>
      )}
    >
      <form onSubmit={handleSubmit} className='settings-content my-3 space-y-5'>
        <div className='card eink-bordered border-base-200 bg-base-100 flex flex-row items-center gap-4 border p-3.5'>
          <div className='bg-base-200 relative aspect-[28/41] w-14 shrink-0 overflow-hidden rounded shadow-sm'>
            <BookCover book={book} coverFit='crop' />
          </div>
          <div className='min-w-0 flex-1'>
            <div className='truncate font-semibold'>{title.trim() || book.title}</div>
            <div className='text-base-content/65 mt-0.5 truncate text-[0.85em]'>
              {formatAuthors(author.trim(), book.primaryLanguage) || _('Unknown Author')}
            </div>
            <div className='mt-2 flex flex-wrap items-center gap-1.5'>
              <span className='eink-bordered bg-base-200 text-base-content/80 rounded-full px-2 py-0.5 text-[0.78em] font-medium'>
                {book.format}
              </span>
              <span className='eink-bordered bg-base-200 text-base-content/75 rounded-full px-2 py-0.5 text-[0.78em] tabular-nums'>
                {percent}%
              </span>
            </div>
          </div>
        </div>

        <BoxedList title={_('Metadata')}>
          <SettingsRow label={_('Title')}>
            <SettingsInput
              value={title}
              required
              aria-label={_('Title')}
              placeholder={_('Book Title')}
              disabled={saving}
              onChange={(event) => setTitle(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow label={_('Author')}>
            <SettingsInput
              value={author}
              aria-label={_('Author')}
              placeholder={_('Author')}
              disabled={saving}
              onChange={(event) => setAuthor(event.target.value)}
            />
          </SettingsRow>
        </BoxedList>

        <BoxedList title={_('Reading Status')} innerClassName='!divide-y-0 p-2'>
          <div
            role='radiogroup'
            aria-label={_('Reading Status')}
            className='grid grid-cols-3 gap-1.5'
          >
            {statusOptions.map(({ id, label, Icon }) => {
              const selected = readingStatus === id;
              return (
                <button
                  key={id}
                  type='button'
                  role='radio'
                  aria-checked={selected}
                  disabled={saving}
                  onClick={() => setReadingStatus(id)}
                  className={clsx(
                    'eink-bordered flex h-10 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors duration-150',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/15',
                    selected
                      ? 'bg-base-content text-base-100 border-base-content'
                      : 'border-base-200 bg-base-100 text-base-content/80 hover:bg-base-200/70',
                  )}
                >
                  <Icon aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                  <span className='truncate'>{label}</span>
                </button>
              );
            })}
          </div>
        </BoxedList>

        <BoxedList title={_('Shelf & Tags')}>
          <div className='px-4 py-3'>
            <div className='flex items-center justify-between gap-2'>
              <label htmlFor='book-group-input' className='flex items-center gap-2 font-medium'>
                <Folder aria-hidden='true' className='text-base-content/65 h-4 w-4 shrink-0' />
                <span>{_('Shelf')}</span>
              </label>
              <div className='flex min-w-0 flex-1 items-center justify-end gap-1'>
                <SettingsInput
                  id='book-group-input'
                  value={groupName}
                  placeholder={_('Ungrouped')}
                  disabled={saving}
                  className='!max-w-[220px]'
                  onChange={(event) => setGroupName(event.target.value)}
                />
                {groupName && (
                  <button
                    type='button'
                    className='btn btn-ghost btn-circle h-7 min-h-7 w-7 p-0'
                    title={_('Clear Shelf')}
                    aria-label={_('Clear Shelf')}
                    onClick={() => setGroupName('')}
                  >
                    <X className='h-3.5 w-3.5' />
                  </button>
                )}
              </div>
            </div>
            {existingGroups.length > 0 && (
              <div className='mt-2.5 flex flex-wrap gap-1.5'>
                {existingGroups.map((group) => {
                  const active =
                    groupName.trim().toLocaleLowerCase() === group.name.toLocaleLowerCase();
                  return (
                    <button
                      key={group.id}
                      type='button'
                      onClick={() => setGroupName(active ? '' : group.name)}
                      className={clsx(
                        'eink-bordered rounded-full border px-2.5 py-0.5 text-xs transition-colors duration-150',
                        active
                          ? 'bg-base-content text-base-100 border-base-content'
                          : 'border-base-200 bg-base-200/60 text-base-content/80 hover:bg-base-200',
                      )}
                    >
                      {group.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className='px-4 py-3'>
            <div className='flex items-center justify-between gap-2'>
              <label htmlFor='book-tag-input' className='flex items-center gap-2 font-medium'>
                <Tag aria-hidden='true' className='text-base-content/65 h-4 w-4 shrink-0' />
                <span>{_('Tags')}</span>
              </label>
              <span className='text-base-content/55 text-[0.8em] tabular-nums'>
                {tags.length}/{MAX_BOOK_TAGS}
              </span>
            </div>

            {tags.length > 0 && (
              <div className='mt-2.5 flex flex-wrap gap-1.5'>
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className='eink-bordered bg-base-200 text-base-content inline-flex items-center gap-1 rounded-full ps-2.5 pe-1.5 py-0.5 text-xs'
                  >
                    <span className='max-w-44 truncate'>{tag}</span>
                    <button
                      type='button'
                      className='hover:bg-base-300 flex h-4 w-4 items-center justify-center rounded-full transition-colors'
                      aria-label={_('Remove {{tag}}', { tag })}
                      onClick={() => removeTag(tag)}
                    >
                      <X className='h-3 w-3' />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className='mt-2.5 flex items-center gap-2'>
              <input
                id='book-tag-input'
                type='text'
                value={tagDraft}
                disabled={saving || tags.length >= MAX_BOOK_TAGS}
                placeholder={_('Add a tag and press Enter')}
                className='input input-bordered input-sm eink-bordered settings-content min-w-0 flex-1'
                onChange={(event) => setTagDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ',') {
                    event.preventDefault();
                    addTagsFromInput(tagDraft);
                  }
                }}
              />
              <button
                type='button'
                className='btn btn-ghost btn-sm eink-bordered border-base-200 border gap-1'
                disabled={saving || !tagDraft.trim() || tags.length >= MAX_BOOK_TAGS}
                onClick={() => addTagsFromInput(tagDraft)}
              >
                <Plus aria-hidden='true' className='h-3.5 w-3.5' />
                <span>{_('Add')}</span>
              </button>
            </div>

            {suggestedTags.length > 0 && (
              <div className='mt-2.5 flex flex-wrap gap-1.5'>
                {suggestedTags.slice(0, 12).map((item) => (
                  <button
                    key={item.tag}
                    type='button'
                    onClick={() => addTagsFromInput(item.tag)}
                    className='eink-bordered border-base-200 bg-base-100 text-base-content/75 hover:bg-base-200 rounded-full border px-2.5 py-0.5 text-xs transition-colors duration-150'
                  >
                    + {item.tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        </BoxedList>

        <div className='flex items-center justify-end gap-2 pt-1'>
          <button type='button' className='btn btn-ghost' disabled={saving} onClick={onClose}>
            {_('Cancel')}
          </button>
          <button type='submit' className='btn btn-contrast' disabled={saving || !title.trim()}>
            {saving ? _('Saving...') : _('Save')}
          </button>
        </div>
      </form>
    </Dialog>
  );
};

export default BookDetailsDialog;
