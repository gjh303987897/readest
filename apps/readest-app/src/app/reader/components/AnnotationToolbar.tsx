import clsx from 'clsx';
import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, Highlighter, StickyNote, Trash2, Underline, Waves } from 'lucide-react';

import type { AnnotationColor, AnnotationStyle, BookNote } from '@/types/book';
import { useTranslation } from '@/hooks/useTranslation';
import {
  ANNOTATION_COLORS,
  DEFAULT_ANNOTATION_COLOR,
  DEFAULT_ANNOTATION_STYLE,
  getAnnotationSwatch,
  normalizeAnnotationColor,
  normalizeAnnotationStyle,
} from '@/utils/annotation';
import type { Position, Rect } from '@/utils/sel';
import { getPopupPosition } from '@/utils/sel';
import Popup from '@/components/Popup';

export interface ActiveAnnotationPopover {
  text: string;
  cfi: string;
  page?: number;
  existing?: BookNote;
  anchorPosition: Position;
  containerRect: Rect;
  openNoteEditor?: boolean;
}

interface AnnotationToolbarProps {
  popover: ActiveAnnotationPopover;
  onHighlight: (color: AnnotationColor, style: AnnotationStyle) => Promise<void> | void;
  onSaveNote: (
    note: string,
    color: AnnotationColor,
    style: AnnotationStyle,
  ) => Promise<void> | void;
  onDelete?: () => Promise<void> | void;
  onCopy: () => void;
  onDismiss: () => void;
}

const COMPACT_WIDTH = 316;
const EDITOR_WIDTH = 336;
const COMPACT_HEIGHT = 48;
const EDITOR_HEIGHT = 248;

const AnnotationToolbar = ({
  popover,
  onHighlight,
  onSaveNote,
  onDelete,
  onCopy,
  onDismiss,
}: AnnotationToolbarProps) => {
  const _ = useTranslation();
  const [selectedColor, setSelectedColor] = useState<AnnotationColor>(() =>
    normalizeAnnotationColor(popover.existing?.color ?? DEFAULT_ANNOTATION_COLOR),
  );
  const [selectedStyle, setSelectedStyle] = useState<AnnotationStyle>(() =>
    normalizeAnnotationStyle(popover.existing?.style ?? DEFAULT_ANNOTATION_STYLE),
  );
  const [editingNote, setEditingNote] = useState(
    Boolean(popover.openNoteEditor || popover.existing?.note),
  );
  const [noteText, setNoteText] = useState(popover.existing?.note ?? '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSelectedColor(normalizeAnnotationColor(popover.existing?.color ?? DEFAULT_ANNOTATION_COLOR));
    setSelectedStyle(normalizeAnnotationStyle(popover.existing?.style ?? DEFAULT_ANNOTATION_STYLE));
    setEditingNote(Boolean(popover.openNoteEditor || popover.existing?.note));
    setNoteText(popover.existing?.note ?? '');
  }, [popover]);

  const width = editingNote ? EDITOR_WIDTH : COMPACT_WIDTH;
  const estimatedHeight = editingNote ? EDITOR_HEIGHT : COMPACT_HEIGHT;
  const popupPosition = getPopupPosition(
    popover.anchorPosition,
    popover.containerRect,
    width,
    estimatedHeight,
    12,
  );
  const activeSwatch = getAnnotationSwatch(selectedColor);

  const handleSelectColor = async (color: AnnotationColor) => {
    setSelectedColor(color);
    if (editingNote) return;
    if (busy) return;
    setBusy(true);
    try {
      await onHighlight(color, selectedStyle);
    } finally {
      setBusy(false);
    }
  };

  const handleSelectStyle = async (style: AnnotationStyle) => {
    setSelectedStyle(style);
    if (editingNote || !popover.existing || busy) return;
    setBusy(true);
    try {
      await onHighlight(selectedColor, style);
    } finally {
      setBusy(false);
    }
  };

  const handleNoteSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await onSaveNote(noteText, selectedColor, selectedStyle);
    } finally {
      setBusy(false);
    }
  };

  const styleButtons: Array<{
    id: AnnotationStyle;
    label: string;
    Icon: typeof Highlighter;
  }> = [
    { id: 'highlight', label: _('Highlight'), Icon: Highlighter },
    { id: 'underline', label: _('Underline'), Icon: Underline },
    { id: 'squiggly', label: _('Squiggly'), Icon: Waves },
  ];

  return (
    <Popup
      isOpen
      width={width}
      position={popupPosition}
      trianglePosition={popover.anchorPosition}
      onDismiss={onDismiss}
      className='z-50 overflow-hidden !rounded-xl'
    >
      <div
        className='bg-base-100 text-base-content select-none'
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <div className='flex items-center justify-between gap-1 px-2.5 py-2'>
          <div className='flex items-center gap-1.5' role='group' aria-label={_('Highlight Color')}>
            {ANNOTATION_COLORS.map((swatch) => {
              const active = selectedColor === swatch.id;
              return (
                <button
                  key={swatch.id}
                  type='button'
                  title={_(swatch.label)}
                  aria-label={_(swatch.label)}
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => void handleSelectColor(swatch.id)}
                  className={clsx(
                    'flex h-6 w-6 items-center justify-center rounded-full border transition-colors duration-150',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/25',
                    active && 'ring-base-content/60 ring-2 ring-offset-1 ring-offset-base-100',
                  )}
                  style={{ backgroundColor: swatch.fill, borderColor: swatch.border }}
                >
                  {active && <Check className='h-3.5 w-3.5 text-neutral-900' strokeWidth={2.5} />}
                </button>
              );
            })}
          </div>

          <span aria-hidden='true' className='bg-base-300 mx-0.5 h-5 w-px shrink-0' />

          <div className='flex items-center gap-0.5' role='group' aria-label={_('Highlight Style')}>
            {styleButtons.map(({ id, label, Icon }) => {
              const active = selectedStyle === id;
              return (
                <button
                  key={id}
                  type='button'
                  title={label}
                  aria-label={label}
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => void handleSelectStyle(id)}
                  className={clsx(
                    'btn btn-ghost btn-square h-7 min-h-7 w-7 rounded-md p-0',
                    active && 'bg-base-200 text-base-content eink-bordered',
                  )}
                >
                  <Icon className='h-3.5 w-3.5' />
                </button>
              );
            })}
          </div>

          <span aria-hidden='true' className='bg-base-300 mx-0.5 h-5 w-px shrink-0' />

          <div className='flex items-center gap-0.5'>
            <button
              type='button'
              title={_('Add Note')}
              aria-label={_('Add Note')}
              aria-pressed={editingNote}
              disabled={busy}
              onClick={() => setEditingNote((open) => !open)}
              className={clsx(
                'btn btn-ghost btn-square h-7 min-h-7 w-7 rounded-md p-0',
                editingNote && 'bg-base-200 text-base-content eink-bordered',
              )}
            >
              <StickyNote className='h-3.5 w-3.5' />
            </button>
            <button
              type='button'
              title={_('Copy')}
              aria-label={_('Copy')}
              onClick={onCopy}
              className='btn btn-ghost btn-square h-7 min-h-7 w-7 rounded-md p-0'
            >
              <Copy className='h-3.5 w-3.5' />
            </button>
            {popover.existing && onDelete && (
              <button
                type='button'
                title={_('Delete Highlight')}
                aria-label={_('Delete Highlight')}
                disabled={busy}
                onClick={() => void onDelete()}
                className='btn btn-ghost btn-square text-error h-7 min-h-7 w-7 rounded-md p-0'
              >
                <Trash2 className='h-3.5 w-3.5' />
              </button>
            )}
          </div>
        </div>

        {editingNote && (
          <form onSubmit={handleNoteSubmit} className='border-base-200 space-y-2.5 border-t p-3'>
            {popover.text && (
              <blockquote
                className='text-base-content/75 line-clamp-3 border-s-[3px] ps-2.5 text-xs leading-relaxed'
                style={{ borderInlineStartColor: activeSwatch.border }}
              >
                {popover.text}
              </blockquote>
            )}
            <textarea
              autoFocus
              rows={3}
              value={noteText}
              disabled={busy}
              aria-label={_('Note')}
              placeholder={_('Write a note...')}
              className='textarea textarea-bordered eink-bordered w-full resize-none text-sm leading-relaxed'
              onChange={(event) => setNoteText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void onSaveNote(noteText, selectedColor, selectedStyle);
                }
              }}
            />
            <div className='flex items-center justify-end gap-1.5'>
              <button
                type='button'
                className='btn btn-ghost btn-xs h-8 min-h-8 px-3'
                disabled={busy}
                onClick={onDismiss}
              >
                {_('Cancel')}
              </button>
              <button
                type='submit'
                className='btn btn-contrast btn-xs h-8 min-h-8 px-3'
                disabled={busy}
              >
                {busy ? _('Saving...') : _('Save')}
              </button>
            </div>
          </form>
        )}
      </div>
    </Popup>
  );
};

export default AnnotationToolbar;
