import clsx from 'clsx';
import { useMemo, useState, type FormEvent } from 'react';
import { Check, Copy, Highlighter, Pencil, StickyNote, Trash2, X } from 'lucide-react';

import type { AnnotationColor, BookNote } from '@/types/book';
import { useTranslation } from '@/hooks/useTranslation';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import {
  ANNOTATION_COLORS,
  exportAnnotationsToMarkdown,
  getAnnotationSwatch,
  normalizeAnnotationColor,
} from '@/utils/annotation';
import { eventDispatcher } from '@/utils/event';
import { useAnnotations } from '../../hooks/useAnnotations';

const AnnotationsView: React.FC<{ bookKey: string }> = ({ bookKey }) => {
  const _ = useTranslation();
  const getView = useReaderStore((state) => state.getView);
  const book = useBookDataStore((state) => state.booksData[bookKey.split('-')[0]!]?.book);
  const { annotations, updateAnnotation, removeAnnotation } = useAnnotations(bookKey);

  const [colorFilter, setColorFilter] = useState<AnnotationColor | 'all'>('all');
  const [notesOnly, setNotesOnly] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingNote, setEditingNote] = useState('');
  const [editingColor, setEditingColor] = useState<AnnotationColor>('yellow');
  const [pendingId, setPendingId] = useState<string | null>(null);

  const filtered = useMemo(
    () =>
      annotations.filter((item) => {
        if (colorFilter !== 'all' && normalizeAnnotationColor(item.color) !== colorFilter) {
          return false;
        }
        if (notesOnly && !item.note?.trim()) return false;
        return true;
      }),
    [annotations, colorFilter, notesOnly],
  );

  const handleNavigate = (annotation: BookNote) => {
    if (!annotation.cfi) return;
    eventDispatcher.dispatch('navigate', { bookKey, cfi: annotation.cfi });
    getView(bookKey)?.goTo(annotation.cfi);
  };

  const beginEdit = (annotation: BookNote) => {
    setEditingId(annotation.id);
    setEditingNote(annotation.note ?? '');
    setEditingColor(normalizeAnnotationColor(annotation.color));
  };

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editingId || pendingId) return;
    setPendingId(editingId);
    try {
      await updateAnnotation(editingId, { note: editingNote, color: editingColor });
      setEditingId(null);
    } finally {
      setPendingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (pendingId) return;
    setPendingId(id);
    try {
      await removeAnnotation(id);
      if (editingId === id) setEditingId(null);
    } finally {
      setPendingId(null);
    }
  };

  const handleExportMarkdown = async () => {
    const markdown = exportAnnotationsToMarkdown(
      book?.title ?? _('Untitled'),
      filtered,
      book?.author,
    );
    try {
      await navigator.clipboard.writeText(markdown);
      eventDispatcher.dispatch('toast', {
        type: 'info',
        timeout: 2200,
        message: _('Notes copied as Markdown'),
      });
    } catch {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        timeout: 2500,
        message: _('Failed to copy notes'),
      });
    }
  };

  if (annotations.length === 0) {
    return (
      <div className='text-base-content/60 flex min-h-48 flex-col items-center justify-center gap-3 px-6 text-center'>
        <Highlighter size={28} strokeWidth={1.5} />
        <span className='text-sm font-medium'>{_('No Highlights or Notes')}</span>
        <span className='text-xs leading-relaxed'>
          {_('Select text while reading to highlight or add a note.')}
        </span>
      </div>
    );
  }

  return (
    <div className='flex flex-col'>
      <div className='border-base-300/60 flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2'>
        <div className='flex items-center gap-1.5' role='group' aria-label={_('Filter by Color')}>
          <button
            type='button'
            aria-pressed={colorFilter === 'all'}
            onClick={() => setColorFilter('all')}
            className={clsx(
              'eink-bordered rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors duration-150',
              colorFilter === 'all'
                ? 'bg-base-content text-base-100'
                : 'bg-base-200/80 text-base-content/75 hover:bg-base-200',
            )}
          >
            {_('All')}
          </button>
          {ANNOTATION_COLORS.map((swatch) => {
            const active = colorFilter === swatch.id;
            return (
              <button
                key={swatch.id}
                type='button'
                title={_(swatch.label)}
                aria-label={_(swatch.label)}
                aria-pressed={active}
                onClick={() => setColorFilter(active ? 'all' : swatch.id)}
                className={clsx(
                  'h-4 w-4 rounded-full border transition-colors duration-150',
                  active && 'ring-base-content/60 ring-2 ring-offset-1 ring-offset-base-100',
                )}
                style={{ backgroundColor: swatch.fill, borderColor: swatch.border }}
              />
            );
          })}
        </div>

        <div className='flex items-center gap-1'>
          <button
            type='button'
            aria-pressed={notesOnly}
            title={_('Notes Only')}
            onClick={() => setNotesOnly((value) => !value)}
            className={clsx(
              'btn btn-ghost btn-xs h-7 min-h-7 gap-1 rounded-full px-2',
              notesOnly && 'bg-base-content text-base-100 hover:bg-base-content/90',
            )}
          >
            <StickyNote className='h-3 w-3' />
            <span className='text-[11px]'>{_('Notes')}</span>
          </button>
          <button
            type='button'
            title={_('Copy as Markdown')}
            aria-label={_('Copy as Markdown')}
            disabled={filtered.length === 0}
            onClick={() => void handleExportMarkdown()}
            className='btn btn-ghost btn-square h-7 min-h-7 w-7 p-0'
          >
            <Copy className='h-3.5 w-3.5' />
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className='text-base-content/60 py-10 text-center text-xs'>
          {_('No matching highlights')}
        </div>
      ) : (
        <div className='space-y-2 p-2.5'>
          {filtered.map((annotation) => {
            const swatch = getAnnotationSwatch(annotation.color);
            const isEditing = editingId === annotation.id;
            const isPending = pendingId === annotation.id;
            return (
              <div
                key={annotation.id}
                className='booknote-item eink-bordered border-base-200 bg-base-100 group rounded-lg border p-2.5 transition-colors duration-150 hover:bg-base-200/40'
              >
                {isEditing ? (
                  <form onSubmit={handleSaveEdit} className='space-y-2'>
                    <div className='flex items-center gap-1.5'>
                      {ANNOTATION_COLORS.map((item) => (
                        <button
                          key={item.id}
                          type='button'
                          aria-label={_(item.label)}
                          onClick={() => setEditingColor(item.id)}
                          className={clsx(
                            'h-5 w-5 rounded-full border',
                            editingColor === item.id &&
                              'ring-base-content/60 ring-2 ring-offset-1 ring-offset-base-100',
                          )}
                          style={{ backgroundColor: item.fill, borderColor: item.border }}
                        />
                      ))}
                    </div>
                    <textarea
                      autoFocus
                      rows={3}
                      value={editingNote}
                      disabled={isPending}
                      aria-label={_('Note')}
                      placeholder={_('Write a note...')}
                      className='textarea textarea-bordered eink-bordered w-full resize-none text-xs leading-relaxed'
                      onChange={(event) => setEditingNote(event.target.value)}
                    />
                    <div className='flex justify-end gap-1'>
                      <button
                        type='button'
                        className='btn btn-ghost btn-xs h-7 min-h-7 px-2'
                        disabled={isPending}
                        onClick={() => setEditingId(null)}
                      >
                        <X className='h-3.5 w-3.5' />
                        <span>{_('Cancel')}</span>
                      </button>
                      <button
                        type='submit'
                        className='btn btn-contrast btn-xs h-7 min-h-7 px-2.5'
                        disabled={isPending}
                      >
                        <Check className='h-3.5 w-3.5' />
                        <span>{_('Save')}</span>
                      </button>
                    </div>
                  </form>
                ) : (
                  <>
                    <button
                      type='button'
                      onClick={() => handleNavigate(annotation)}
                      className='block w-full text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/15 rounded'
                    >
                      <blockquote
                        className='border-s-[3px] ps-2.5 text-sm leading-relaxed line-clamp-4'
                        style={{ borderInlineStartColor: swatch.border }}
                      >
                        {annotation.text || _('Highlight')}
                      </blockquote>
                      {annotation.note && (
                        <p className='bg-base-200/60 text-base-content/85 mt-2 rounded-md px-2.5 py-1.5 text-xs leading-relaxed whitespace-pre-wrap'>
                          {annotation.note}
                        </p>
                      )}
                    </button>
                    <div className='mt-2 flex items-center justify-between gap-2'>
                      <span className='text-base-content/55 text-[11px] tabular-nums'>
                        {annotation.page
                          ? _('Page {{number}}', { number: annotation.page })
                          : new Date(annotation.updatedAt).toLocaleDateString()}
                      </span>
                      <div className='flex items-center gap-0.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100'>
                        <button
                          type='button'
                          title={_('Edit')}
                          aria-label={_('Edit')}
                          disabled={isPending}
                          onClick={() => beginEdit(annotation)}
                          className='btn btn-ghost btn-square h-7 min-h-7 w-7 p-0'
                        >
                          <Pencil className='h-3.5 w-3.5' />
                        </button>
                        <button
                          type='button'
                          title={_('Delete Highlight')}
                          aria-label={_('Delete Highlight')}
                          disabled={isPending}
                          onClick={() => void handleDelete(annotation.id)}
                          className='btn btn-ghost btn-square text-error h-7 min-h-7 w-7 p-0'
                        >
                          <Trash2 className='h-3.5 w-3.5' />
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default AnnotationsView;
