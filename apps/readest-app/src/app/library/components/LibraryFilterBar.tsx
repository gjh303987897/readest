import clsx from 'clsx';
import { Folder, RotateCcw, Tag } from 'lucide-react';

import type { BookReadingStatus } from '@/types/book';
import type { LibraryGroupSummary } from '@/utils/bookOrganization';
import { useTranslation } from '@/hooks/useTranslation';

export type StatusFilterValue = 'all' | BookReadingStatus;
export const UNGROUPED_FILTER_VALUE = '__ungrouped__';

interface LibraryFilterBarProps {
  statusFilter: StatusFilterValue;
  onStatusChange: (status: StatusFilterValue) => void;
  statusCounts: Record<StatusFilterValue, number>;
  groupFilter: string;
  onGroupChange: (groupId: string) => void;
  groups: LibraryGroupSummary[];
  tagFilter: string;
  onTagChange: (tag: string) => void;
  tags: Array<{ tag: string; count: number }>;
  onReset: () => void;
}

const LibraryFilterBar = ({
  statusFilter,
  onStatusChange,
  statusCounts,
  groupFilter,
  onGroupChange,
  groups,
  tagFilter,
  onTagChange,
  tags,
  onReset,
}: LibraryFilterBarProps) => {
  const _ = useTranslation();

  const statusItems: Array<{ id: StatusFilterValue; label: string }> = [
    { id: 'all', label: _('All') },
    { id: 'reading', label: _('Reading') },
    { id: 'unread', label: _('Unread') },
    { id: 'finished', label: _('Finished') },
  ];

  const hasActiveFilter = statusFilter !== 'all' || groupFilter !== '' || tagFilter !== '';
  const showSelectors = groups.length > 0 || tags.length > 0 || hasActiveFilter;

  return (
    <div className='border-base-200/80 bg-base-100 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5 sm:px-6'>
      <div
        role='tablist'
        aria-label={_('Reading Status Filter')}
        className='flex max-w-full items-center gap-1.5 overflow-x-auto py-0.5'
      >
        {statusItems.map((item) => {
          const active = statusFilter === item.id;
          return (
            <button
              key={item.id}
              type='button'
              role='tab'
              aria-selected={active}
              onClick={() => onStatusChange(item.id)}
              className={clsx(
                'eink-bordered inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors duration-150',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/15',
                active
                  ? 'bg-base-content text-base-100 border-base-content border'
                  : 'bg-base-200/70 text-base-content/80 hover:bg-base-200 border-transparent border',
              )}
            >
              <span>{item.label}</span>
              <span
                className={clsx(
                  'tabular-nums',
                  active ? 'text-base-100/80' : 'text-base-content/55',
                )}
              >
                {statusCounts[item.id]}
              </span>
            </button>
          );
        })}
      </div>

      {showSelectors && (
        <div className='flex flex-wrap items-center gap-2'>
          {groups.length > 0 && (
            <label className='eink-bordered border-base-200 bg-base-100 hover:bg-base-200/50 flex h-8 items-center gap-1.5 rounded-full border ps-2.5 pe-2 text-xs transition-colors duration-150'>
              <Folder aria-hidden='true' className='text-base-content/60 h-3.5 w-3.5 shrink-0' />
              <select
                aria-label={_('Filter by Shelf')}
                value={groupFilter}
                onChange={(event) => onGroupChange(event.target.value)}
                className='max-w-36 cursor-pointer bg-transparent pe-1 text-xs font-medium outline-none'
              >
                <option value=''>{_('All Shelves')}</option>
                <option value={UNGROUPED_FILTER_VALUE}>{_('Ungrouped')}</option>
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name} ({group.count})
                  </option>
                ))}
              </select>
            </label>
          )}

          {tags.length > 0 && (
            <label className='eink-bordered border-base-200 bg-base-100 hover:bg-base-200/50 flex h-8 items-center gap-1.5 rounded-full border ps-2.5 pe-2 text-xs transition-colors duration-150'>
              <Tag aria-hidden='true' className='text-base-content/60 h-3.5 w-3.5 shrink-0' />
              <select
                aria-label={_('Filter by Tag')}
                value={tagFilter}
                onChange={(event) => onTagChange(event.target.value)}
                className='max-w-36 cursor-pointer bg-transparent pe-1 text-xs font-medium outline-none'
              >
                <option value=''>{_('All Tags')}</option>
                {tags.map((item) => (
                  <option key={item.tag} value={item.tag}>
                    {item.tag} ({item.count})
                  </option>
                ))}
              </select>
            </label>
          )}

          {hasActiveFilter && (
            <button
              type='button'
              onClick={onReset}
              className='btn btn-ghost btn-xs h-8 min-h-8 gap-1 rounded-full px-2.5'
            >
              <RotateCcw aria-hidden='true' className='h-3 w-3' />
              <span>{_('Reset')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default LibraryFilterBar;
