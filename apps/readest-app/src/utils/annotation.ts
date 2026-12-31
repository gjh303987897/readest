import type { AnnotationColor, AnnotationStyle, BookNote } from '@/types/book';
import { uniqueId } from '@/utils/misc';

export interface AnnotationColorSwatch {
  id: AnnotationColor;
  label: string;
  fill: string;
  border: string;
  badgeBg: string;
}

export const ANNOTATION_COLORS: AnnotationColorSwatch[] = [
  {
    id: 'yellow',
    label: 'Yellow',
    fill: '#facc15',
    border: '#ca8a04',
    badgeBg: 'rgba(250, 204, 21, 0.24)',
  },
  {
    id: 'green',
    label: 'Green',
    fill: '#4ade80',
    border: '#16a34a',
    badgeBg: 'rgba(74, 222, 128, 0.22)',
  },
  {
    id: 'blue',
    label: 'Blue',
    fill: '#60a5fa',
    border: '#2563eb',
    badgeBg: 'rgba(96, 165, 250, 0.22)',
  },
  {
    id: 'violet',
    label: 'Violet',
    fill: '#c084fc',
    border: '#9333ea',
    badgeBg: 'rgba(192, 132, 252, 0.22)',
  },
  {
    id: 'red',
    label: 'Red',
    fill: '#f87171',
    border: '#dc2626',
    badgeBg: 'rgba(248, 113, 113, 0.22)',
  },
];

export const ANNOTATION_STYLES: Array<{ id: AnnotationStyle; label: string }> = [
  { id: 'highlight', label: 'Highlight' },
  { id: 'underline', label: 'Underline' },
  { id: 'squiggly', label: 'Squiggly' },
];

export const DEFAULT_ANNOTATION_COLOR: AnnotationColor = 'yellow';
export const DEFAULT_ANNOTATION_STYLE: AnnotationStyle = 'highlight';

export const getAnnotationSwatch = (color?: string | null): AnnotationColorSwatch =>
  ANNOTATION_COLORS.find((swatch) => swatch.id === color) ?? ANNOTATION_COLORS[0]!;

export const normalizeAnnotationStyle = (style?: string | null): AnnotationStyle =>
  style === 'underline' || style === 'squiggly' ? style : 'highlight';

export const normalizeAnnotationColor = (color?: string | null): AnnotationColor =>
  ANNOTATION_COLORS.some((swatch) => swatch.id === color)
    ? (color as AnnotationColor)
    : DEFAULT_ANNOTATION_COLOR;

export const createAnnotation = (
  params: {
    bookHash: string;
    metaHash?: string;
    cfi: string;
    text: string;
    color?: AnnotationColor;
    style?: AnnotationStyle;
    note?: string;
    page?: number;
  },
  now = Date.now(),
): BookNote => ({
  bookHash: params.bookHash,
  metaHash: params.metaHash,
  id: `${now}-${uniqueId()}`,
  type: 'annotation',
  cfi: params.cfi,
  text: params.text.trim(),
  style: params.style ?? DEFAULT_ANNOTATION_STYLE,
  color: params.color ?? DEFAULT_ANNOTATION_COLOR,
  note: params.note?.trim() || undefined,
  page: params.page,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

export const getActiveAnnotations = (annotations: BookNote[]): BookNote[] =>
  annotations.filter((annotation) => annotation.type === 'annotation' && !annotation.deletedAt);

export const addAnnotationToList = (annotations: BookNote[], annotation: BookNote): BookNote[] => [
  annotation,
  ...annotations,
];

export const updateAnnotationInList = (
  annotations: BookNote[],
  id: string,
  patch: Partial<Pick<BookNote, 'color' | 'style' | 'note' | 'text'>>,
  now = Date.now(),
): BookNote[] =>
  annotations.map((annotation) =>
    annotation.id === id
      ? {
          ...annotation,
          ...patch,
          note: patch.note !== undefined ? patch.note.trim() || undefined : annotation.note,
          updatedAt: now,
        }
      : annotation,
  );

export const removeAnnotationFromList = (
  annotations: BookNote[],
  id: string,
  now = Date.now(),
): BookNote[] =>
  annotations.map((annotation) =>
    annotation.id === id ? { ...annotation, updatedAt: now, deletedAt: now } : annotation,
  );

const getAnnotationTimestamp = (annotation: BookNote): number =>
  Math.max(annotation.updatedAt ?? 0, annotation.deletedAt ?? 0);

export const mergeAnnotations = (local: BookNote[], remote: BookNote[]): BookNote[] => {
  const merged = new Map<string, BookNote>();
  const order: string[] = [];

  for (const annotation of local) {
    if (annotation.type !== 'annotation') continue;
    if (!merged.has(annotation.id)) order.push(annotation.id);
    const existing = merged.get(annotation.id);
    if (!existing || getAnnotationTimestamp(annotation) >= getAnnotationTimestamp(existing)) {
      merged.set(annotation.id, annotation);
    }
  }

  for (const annotation of remote) {
    if (annotation.type !== 'annotation') continue;
    if (!merged.has(annotation.id)) order.push(annotation.id);
    const existing = merged.get(annotation.id);
    if (!existing || getAnnotationTimestamp(annotation) >= getAnnotationTimestamp(existing)) {
      merged.set(annotation.id, annotation);
    }
  }

  return order.map((id) => merged.get(id)!);
};

export const exportAnnotationsToMarkdown = (
  bookTitle: string,
  annotations: BookNote[],
  bookAuthor?: string,
): string => {
  const active = getActiveAnnotations(annotations);
  const header = bookAuthor ? `# ${bookTitle}\n\n*${bookAuthor}*` : `# ${bookTitle}`;
  if (active.length === 0) return header;

  const blocks = active.map((item) => {
    const quoteLines = (item.text ?? '')
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    const noteSection = item.note ? `\n\n${item.note}` : '';
    return `${quoteLines}${noteSection}`;
  });
  return `${header}\n\n${blocks.join('\n\n---\n\n')}\n`;
};
