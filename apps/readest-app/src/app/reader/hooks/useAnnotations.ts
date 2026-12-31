import { useCallback, useMemo } from 'react';

import { useEnv } from '@/context/EnvContext';
import { useBookDataStore } from '@/store/bookDataStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { AnnotationColor, AnnotationStyle, BookNote } from '@/types/book';
import {
  addAnnotationToList,
  createAnnotation,
  getActiveAnnotations,
  removeAnnotationFromList,
  updateAnnotationInList,
} from '@/utils/annotation';

const EMPTY_ANNOTATIONS: BookNote[] = [];

export const useAnnotations = (bookKey: string) => {
  const { envConfig } = useEnv();
  const bookId = bookKey.split('-')[0]!;
  const storedAnnotations = useBookDataStore(
    (state) => state.booksData[bookId]?.config?.annotations ?? EMPTY_ANNOTATIONS,
  );
  const annotations = useMemo(() => getActiveAnnotations(storedAnnotations), [storedAnnotations]);
  const getBookData = useBookDataStore((state) => state.getBookData);
  const getConfig = useBookDataStore((state) => state.getConfig);
  const setConfig = useBookDataStore((state) => state.setConfig);
  const saveConfig = useBookDataStore((state) => state.saveConfig);
  const settings = useSettingsStore((state) => state.settings);

  const persist = useCallback(
    async (update: (current: BookNote[]) => BookNote[]) => {
      const config = getConfig(bookKey);
      if (!config) throw new Error('Book config is not available');

      const previous = config.annotations ?? EMPTY_ANNOTATIONS;
      const next = update(previous);
      const nextConfig = { ...config, annotations: next };
      setConfig(bookKey, { annotations: next });

      try {
        await saveConfig(envConfig, bookKey, nextConfig, settings);
      } catch (error) {
        if (getConfig(bookKey)?.annotations === next) {
          setConfig(bookKey, { annotations: previous });
        }
        throw error;
      }
    },
    [bookKey, envConfig, getConfig, saveConfig, setConfig, settings],
  );

  const addAnnotation = useCallback(
    async (params: {
      cfi: string;
      text: string;
      color?: AnnotationColor;
      style?: AnnotationStyle;
      note?: string;
      page?: number;
    }) => {
      const book = getBookData(bookKey)?.book;
      if (!book) throw new Error('Book data is not available');
      const annotation = createAnnotation({
        bookHash: book.hash,
        metaHash: book.metaHash,
        ...params,
      });
      await persist((current) => addAnnotationToList(current, annotation));
      return annotation;
    },
    [bookKey, getBookData, persist],
  );

  const updateAnnotation = useCallback(
    async (id: string, patch: Partial<Pick<BookNote, 'color' | 'style' | 'note' | 'text'>>) => {
      await persist((current) => updateAnnotationInList(current, id, patch));
    },
    [persist],
  );

  const removeAnnotation = useCallback(
    async (id: string) => {
      await persist((current) => removeAnnotationFromList(current, id));
    },
    [persist],
  );

  return { annotations, addAnnotation, updateAnnotation, removeAnnotation };
};
