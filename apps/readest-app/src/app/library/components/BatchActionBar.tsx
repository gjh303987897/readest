'use client';

import clsx from 'clsx';
import { useState } from 'react';
import {
  Check,
  CheckCircle2,
  CloudDownload,
  CloudUpload,
  Folder,
  LoaderCircle,
  Lock,
  LockOpen,
  Tag,
  Trash2,
} from 'lucide-react';

import { useTranslation } from '@/hooks/useTranslation';
import type { BookReadingStatus } from '@/types/book';
import type { LibraryGroupSummary } from '@/utils/bookOrganization';

type ActivePopover = 'shelf' | 'tags' | 'status' | 'delete' | null;

interface BatchActionBarProps {
  selectedCount: number;
  totalVisibleCount: number;
  allVisibleSelected: boolean;
  busy: boolean;
  isLoggedIn: boolean;
  canTogglePrivacy: boolean;
  hasDownloadable: boolean;
  hasUploadable: boolean;
  hasHiddenSelected: boolean;
  hasPublicSelected: boolean;
  groups: LibraryGroupSummary[];
  onToggleSelectAll: () => void;
  onExit: () => void;
  onApplyStatus: (status: BookReadingStatus) => Promise<void>;
  onApplyShelf: (shelfName: string | null) => Promise<void>;
  onAddTags: (tags: string[]) => Promise<void>;
  onUploadSelected: () => Promise<void>;
  onDownloadSelected: () => Promise<void>;
  onHideSelected: () => Promise<void>;
  onUnhideSelected: () => Promise<void>;
  onDeleteSelected: (scope: 'local' | 'both') => Promise<void>;
}

const BatchActionBar: React.FC<BatchActionBarProps> = ({
  selectedCount,
  totalVisibleCount,
  allVisibleSelected,
  busy,
  isLoggedIn,
  canTogglePrivacy,
  hasDownloadable,
  hasUploadable,
  hasHiddenSelected,
  hasPublicSelected,
  groups,
  onToggleSelectAll,
  onExit,
  onApplyStatus,
  onApplyShelf,
  onAddTags,
  onUploadSelected,
  onDownloadSelected,
  onHideSelected,
  onUnhideSelected,
  onDeleteSelected,
}) => {
  const _ = useTranslation();
  const [popover, setPopover] = useState<ActivePopover>(null);
  const [newShelfInput, setNewShelfInput] = useState('');
  const [tagsInput, setTagsInput] = useState('');

  const disabled = busy || selectedCount === 0;

  const togglePopover = (next: Exclude<ActivePopover, null>) => {
    setPopover((prev) => (prev === next ? null : next));
  };

  const handleShelfSubmit = async (shelfName: string | null) => {
    await onApplyShelf(shelfName);
    setNewShelfInput('');
    setPopover(null);
  };

  const handleTagsSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = tagsInput
      .split(/[,，\n]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (parsed.length === 0) return;
    await onAddTags(parsed);
    setTagsInput('');
    setPopover(null);
  };

  return (
    <div
      role='region'
      aria-label={_('Batch Actions')}
      className='bg-base-100 border-base-200 eink-bordered shrink-0 border-t px-4 py-2.5 sm:px-6'
    >
      {popover === 'shelf' && (
        <div className='bg-base-200/50 eink-bordered mb-2.5 flex flex-wrap items-center gap-2 rounded-lg p-2.5'>
          <span className='text-base-content/75 text-xs font-medium'>{_('Move to Shelf')}:</span>
          {groups.map((group) => (
            <button
              key={group.id}
              type='button'
              className='btn btn-ghost btn-xs eink-bordered bg-base-100'
              disabled={disabled}
              onClick={() => void handleShelfSubmit(group.name)}
            >
              {group.name}
            </button>
          ))}
          <form
            className='flex items-center gap-1.5'
            onSubmit={(event) => {
              event.preventDefault();
              if (!newShelfInput.trim()) return;
              void handleShelfSubmit(newShelfInput.trim());
            }}
          >
            <input
              type='text'
              value={newShelfInput}
              disabled={disabled}
              placeholder={_('New shelf name')}
              aria-label={_('New shelf name')}
              className='input input-bordered input-xs eink-bordered w-36'
              onChange={(event) => setNewShelfInput(event.target.value)}
            />
            <button
              type='submit'
              className='btn btn-contrast btn-xs'
              disabled={disabled || !newShelfInput.trim()}
            >
              {_('Apply')}
            </button>
          </form>
          <button
            type='button'
            className='btn btn-ghost btn-xs text-base-content/70'
            disabled={disabled}
            onClick={() => void handleShelfSubmit(null)}
          >
            {_('Remove from Shelf')}
          </button>
        </div>
      )}

      {popover === 'tags' && (
        <form
          onSubmit={handleTagsSubmit}
          className='bg-base-200/50 eink-bordered mb-2.5 flex flex-wrap items-center gap-2 rounded-lg p-2.5'
        >
          <span className='text-base-content/75 text-xs font-medium'>{_('Add Tags')}:</span>
          <input
            type='text'
            value={tagsInput}
            disabled={disabled}
            placeholder={_('Comma-separated tags')}
            aria-label={_('Add Tags')}
            className='input input-bordered input-xs eink-bordered min-w-48 flex-1 sm:max-w-xs'
            onChange={(event) => setTagsInput(event.target.value)}
          />
          <button
            type='submit'
            className='btn btn-contrast btn-xs'
            disabled={disabled || !tagsInput.trim()}
          >
            {_('Apply')}
          </button>
        </form>
      )}

      {popover === 'status' && (
        <div className='bg-base-200/50 eink-bordered mb-2.5 flex flex-wrap items-center gap-2 rounded-lg p-2.5'>
          <span className='text-base-content/75 text-xs font-medium'>{_('Reading Status')}:</span>
          {(
            [
              { value: 'unread', label: _('Want to Read') },
              { value: 'reading', label: _('Reading') },
              { value: 'finished', label: _('Finished') },
            ] as const
          ).map((option) => (
            <button
              key={option.value}
              type='button'
              className='btn btn-ghost btn-xs eink-bordered bg-base-100'
              disabled={disabled}
              onClick={async () => {
                await onApplyStatus(option.value);
                setPopover(null);
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}

      {popover === 'delete' && (
        <div className='bg-base-200/50 eink-bordered mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5'>
          <span className='text-error text-xs font-medium'>
            {_('Delete {{count}} selected book(s)?', { count: String(selectedCount) })}
          </span>
          <div className='flex flex-wrap items-center gap-1.5'>
            <button
              type='button'
              className='btn btn-ghost btn-xs eink-bordered bg-base-100'
              disabled={disabled}
              onClick={async () => {
                await onDeleteSelected('local');
                setPopover(null);
              }}
            >
              {_('Remove Local Copy')}
            </button>
            <button
              type='button'
              className='btn btn-error btn-xs'
              disabled={disabled}
              onClick={async () => {
                await onDeleteSelected('both');
                setPopover(null);
              }}
            >
              {_('Delete Completely')}
            </button>
            <button
              type='button'
              className='btn btn-ghost btn-xs'
              disabled={busy}
              onClick={() => setPopover(null)}
            >
              {_('Cancel')}
            </button>
          </div>
        </div>
      )}

      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div className='flex items-center gap-2'>
          {busy && <LoaderCircle aria-hidden='true' className='h-4 w-4 animate-spin' />}
          <span className='text-sm font-medium tabular-nums'>
            {_('{{count}} selected', { count: String(selectedCount) })}
          </span>
          {totalVisibleCount > 0 && (
            <button
              type='button'
              className='btn btn-ghost btn-xs'
              disabled={busy}
              onClick={onToggleSelectAll}
            >
              {allVisibleSelected ? _('Deselect All') : _('Select All')}
            </button>
          )}
        </div>

        <div className='flex flex-wrap items-center gap-1.5'>
          <button
            type='button'
            className={clsx(
              'btn btn-ghost btn-xs sm:btn-sm eink-bordered gap-1',
              popover === 'shelf' && 'bg-base-200',
            )}
            disabled={disabled}
            onClick={() => togglePopover('shelf')}
          >
            <Folder aria-hidden='true' className='h-3.5 w-3.5' />
            <span>{_('Shelf')}</span>
          </button>

          <button
            type='button'
            className={clsx(
              'btn btn-ghost btn-xs sm:btn-sm eink-bordered gap-1',
              popover === 'tags' && 'bg-base-200',
            )}
            disabled={disabled}
            onClick={() => togglePopover('tags')}
          >
            <Tag aria-hidden='true' className='h-3.5 w-3.5' />
            <span>{_('Tags')}</span>
          </button>

          <button
            type='button'
            className={clsx(
              'btn btn-ghost btn-xs sm:btn-sm eink-bordered gap-1',
              popover === 'status' && 'bg-base-200',
            )}
            disabled={disabled}
            onClick={() => togglePopover('status')}
          >
            <CheckCircle2 aria-hidden='true' className='h-3.5 w-3.5' />
            <span>{_('Status')}</span>
          </button>

          {isLoggedIn && hasUploadable && (
            <button
              type='button'
              className='btn btn-ghost btn-xs sm:btn-sm eink-bordered gap-1'
              disabled={disabled}
              onClick={() => void onUploadSelected()}
            >
              <CloudUpload aria-hidden='true' className='h-3.5 w-3.5' />
              <span>{_('Upload')}</span>
            </button>
          )}

          {isLoggedIn && hasDownloadable && (
            <button
              type='button'
              className='btn btn-ghost btn-xs sm:btn-sm eink-bordered gap-1'
              disabled={disabled}
              onClick={() => void onDownloadSelected()}
            >
              <CloudDownload aria-hidden='true' className='h-3.5 w-3.5' />
              <span>{_('Download')}</span>
            </button>
          )}

          {canTogglePrivacy && hasPublicSelected && (
            <button
              type='button'
              className='btn btn-ghost btn-xs sm:btn-sm eink-bordered gap-1'
              disabled={disabled}
              onClick={() => void onHideSelected()}
            >
              <Lock aria-hidden='true' className='h-3.5 w-3.5' />
              <span>{_('Hide')}</span>
            </button>
          )}

          {canTogglePrivacy && hasHiddenSelected && (
            <button
              type='button'
              className='btn btn-ghost btn-xs sm:btn-sm eink-bordered gap-1'
              disabled={disabled}
              onClick={() => void onUnhideSelected()}
            >
              <LockOpen aria-hidden='true' className='h-3.5 w-3.5' />
              <span>{_('Unhide')}</span>
            </button>
          )}

          <button
            type='button'
            className={clsx(
              'btn btn-ghost btn-xs sm:btn-sm text-error eink-bordered gap-1',
              popover === 'delete' && 'bg-base-200',
            )}
            disabled={disabled}
            onClick={() => togglePopover('delete')}
          >
            <Trash2 aria-hidden='true' className='h-3.5 w-3.5' />
            <span>{_('Delete')}</span>
          </button>

          <button
            type='button'
            className='btn btn-contrast btn-xs sm:btn-sm gap-1'
            disabled={busy}
            onClick={onExit}
          >
            <Check aria-hidden='true' className='h-3.5 w-3.5' />
            <span>{_('Done')}</span>
          </button>
        </div>
      </div>
    </div>
  );
};

export default BatchActionBar;
