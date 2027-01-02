'use client';

import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Check,
  CheckCircle2,
  CheckSquare,
  CirclePlus,
  Cloud,
  CloudDownload,
  CloudUpload,
  FileSearch,
  Folder,
  HardDrive,
  LibraryBig,
  LoaderCircle,
  Lock,
  LockOpen,
  LogIn,
  LogOut,
  MoreVertical,
  NotebookText,
  Pencil,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Trash2,
  Upload,
  UserRound,
  X,
} from 'lucide-react';

import type { Book, BookReadingStatus } from '@/types/book';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useLibrary } from '@/hooks/useLibrary';
import { useTheme } from '@/hooks/useTheme';
import { useTranslation } from '@/hooks/useTranslation';
import { useTrafficLight } from '@/hooks/useTrafficLight';
import { useFileSelector } from '@/hooks/useFileSelector';
import { useTransferQueue } from '@/hooks/useTransferQueue';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useLibraryStore } from '@/store/libraryStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { useTransferStore } from '@/store/transferStore';
import { ingestFile } from '@/services/ingestService';
import { getAdminConsoleUrl, isAdminUser } from '@/services/backendEndpoint';
import { migrateBookFromVault, migrateBookToVault } from '@/services/vaultMigration';
import { eventDispatcher } from '@/utils/event';
import { formatAuthors } from '@/utils/book';
import { navigateToLogin, navigateToReader } from '@/utils/nav';
import { openExternalUrl } from '@/utils/open';
import { parseOpenWithFiles } from '@/helpers/openWith';
import { getPanelTopInset } from '@/utils/insets';
import BookCover from '@/components/BookCover';
import Spinner from '@/components/Spinner';
import { Toast } from '@/components/Toast';
import WindowButtons from '@/components/WindowButtons';
import SettingsDialog from '@/components/settings/SettingsDialog';
import Dropdown from '@/components/Dropdown';
import MenuItem from '@/components/MenuItem';
import PrivacyUnlockDialog from '@/components/PrivacyUnlockDialog';
import OpdsDialog from './components/OpdsDialog';
import OpdsServicePicker from './components/OpdsServicePicker';
import OpdsBrowser from './components/OpdsBrowser';
import LibraryFullTextSearchPanel from './components/LibraryFullTextSearchPanel';
import { useOpdsBrowserStore } from '@/store/opdsBrowserStore';
import { useOpdsReadingCacheStore } from '@/store/opdsReadingCacheStore';
import { prepareOpdsReadingBook, OpdsSaveCancelledError } from '@/services/opdsReadingService';
import {
  createOpdsProgressSource,
  rememberOpdsProgressSource,
} from '@/services/opdsProgressService';
import type { SavedOpdsLogin } from '@/services/opdsLoginService';
import OpdsOverwriteDialog from './components/OpdsOverwriteDialog';
import { downloadOpdsPublication, type OpdsPublication } from '@/services/opdsService';
import { useReaderStore } from '@/store/readerStore';
import { usePrivacyStore } from '@/store/privacyStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import { computeDailyGoalProgress } from '@/services/readingStatsService';
import { useBooksSync } from './hooks/useBooksSync';
import { useBookTransferActions } from './hooks/useBookTransferActions';
import { getBookStorageStatus } from './utils/bookStorageStatus';
import { transferManager } from '@/services/transferManager';
import {
  applyBatchAddTags,
  applyBatchReadingStatus,
  applyBatchShelf,
  collectLibraryGroups,
  collectLibraryTags,
  createGroupId,
  getEffectiveReadingStatus,
  normalizeTags,
} from '@/utils/bookOrganization';
import BatchActionBar from './components/BatchActionBar';
import LibraryFilterBar, {
  UNGROUPED_FILTER_VALUE,
  type StatusFilterValue,
} from './components/LibraryFilterBar';
import BookDetailsDialog from './components/BookDetailsDialog';

const progressPercent = (book: Book) => {
  const [current, total] = book.progress ?? [0, 0];
  return total > 0 ? Math.min(100, Math.max(0, Math.round((current / total) * 100))) : 0;
};

const LibraryPage = () => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { envConfig, appService } = useEnv();
  const { user, logout, refresh } = useAuth();
  const { settings, isSettingsDialogOpen, setSettingsDialogBookKey, setSettingsDialogOpen } =
    useSettingsStore();
  const { libraryLoaded, libraryError, retryLibrary } = useLibrary();
  const library = useLibraryStore((state) => state.visibleLibrary);
  const updateBook = useLibraryStore((state) => state.updateBook);
  const updateBooks = useLibraryStore((state) => state.updateBooks);
  const checkOpenWithBooks = useLibraryStore((state) => state.checkOpenWithBooks);
  const setCheckOpenWithBooks = useLibraryStore((state) => state.setCheckOpenWithBooks);
  const clearBookData = useBookDataStore((state) => state.clearBookData);
  const { hasPin, isUnlocked, vaultKey, hiddenBookHashes, lock, unhideBook } = usePrivacyStore();
  const statsBuckets = useReadingStatsStore((state) => state.buckets);
  const dailyGoalMinutes = useReadingStatsStore((state) => state.dailyGoalMinutes);
  const hydrateReadingStats = useReadingStatsStore((state) => state.hydrate);
  const { selectFiles } = useFileSelector(appService, _);
  const { pullLibrary, pushLibrary } = useBooksSync();
  const [query, setQuery] = useState('');
  const [searchScope, setSearchScope] = useState<'metadata' | 'fulltext'>('metadata');
  const [isSearchExpanded, setIsSearchExpanded] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>('all');
  const [groupFilter, setGroupFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedHashes, setSelectedHashes] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [editingBook, setEditingBook] = useState<Book | null>(null);
  const [importing, setImporting] = useState(false);
  const [busyBookHash, setBusyBookHash] = useState<string | null>(null);
  const [isUnlockDialogOpen, setUnlockDialogOpen] = useState(false);
  const [pendingPrivacyBook, setPendingPrivacyBook] = useState<Book | null>(null);
  const [pendingOpenHiddenBook, setPendingOpenHiddenBook] = useState<Book | null>(null);
  const [isOpdsDialogOpen, setOpdsDialogOpen] = useState(false);
  const [isOpdsPickerOpen, setOpdsPickerOpen] = useState(false);
  const opdsLogin = useOpdsBrowserStore((state) => state.login);
  const opdsReading = useRef<AbortController | null>(null);
  const [existingOpdsTitle, setExistingOpdsTitle] = useState<string | null>(null);
  const opdsConfirmation = useRef<((accepted: boolean) => void) | null>(null);
  useEffect(() => () => opdsConfirmation.current?.(false), []);
  const finishOpdsConfirmation = (accepted: boolean) => {
    opdsConfirmation.current?.(accepted);
    opdsConfirmation.current = null;
    setExistingOpdsTitle(null);
  };
  const confirmOpdsExisting = (books: Book[]) =>
    new Promise<boolean>((resolve) => {
      opdsConfirmation.current?.(false);
      opdsConfirmation.current = resolve;
      setExistingOpdsTitle(books[0]!.title);
    });
  useEffect(() => () => opdsReading.current?.abort(), []);
  const headerRef = useRef<HTMLElement>(null);
  const { isTrafficLightVisible } = useTrafficLight(headerRef);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const showWindowControls = !!appService?.hasWindowBar && !appService.hasTrafficLight;
  const { safeAreaInsets, systemUIVisible, statusBarHeight } = useThemeStore();
  const topInset = appService?.hasSafeAreaInset
    ? getPanelTopInset({
        isMobile: false,
        isFullHeightInMobile: false,
        systemUIVisible,
        statusBarHeight,
        safeAreaInsets,
      })
    : 0;

  useTheme({ systemUIVisible: true, appThemeColor: 'base-100' });
  useTransferQueue(libraryLoaded);
  const transfers = useTransferStore((state) => state.transfers);
  const downloadingBookHashes = useMemo(
    () =>
      new Set(
        Object.values(transfers)
          .filter(
            (transfer) =>
              transfer.type === 'download' &&
              (transfer.status === 'pending' || transfer.status === 'in_progress'),
          )
          .map((transfer) => transfer.bookHash),
      ),
    [transfers],
  );

  useEffect(() => {
    if (!isUnlocked) {
      setQuery('');
      setSearchScope('metadata');
      setIsSearchExpanded(false);
    }
  }, [isUnlocked]);

  useEffect(() => {
    if (!query.trim() && searchScope !== 'metadata') {
      setSearchScope('metadata');
    }
  }, [query, searchScope]);

  useEffect(() => {
    if (!isSearchExpanded) return;
    const frame = requestAnimationFrame(() => searchInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [isSearchExpanded]);

  const closeSearch = () => {
    setQuery('');
    setSearchScope('metadata');
    setIsSearchExpanded(false);
    requestAnimationFrame(() => searchButtonRef.current?.focus());
  };

  const { handleBookUpload, handleBookDownload } = useBookTransferActions(
    envConfig,
    appService,
    updateBook,
    () => {},
  );

  const libraryGroups = useMemo(() => collectLibraryGroups(library), [library]);
  const libraryTags = useMemo(() => collectLibraryTags(library), [library]);

  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilterValue, number> = {
      all: library.length,
      reading: 0,
      unread: 0,
      finished: 0,
    };
    for (const book of library) {
      counts[getEffectiveReadingStatus(book)] += 1;
    }
    return counts;
  }, [library]);

  const resetFilters = () => {
    setStatusFilter('all');
    setGroupFilter('');
    setTagFilter('');
  };

  const hasActiveFilters = statusFilter !== 'all' || groupFilter !== '' || tagFilter !== '';

  const scopedBooks = useMemo(() => {
    return library.filter((book) => {
      if (statusFilter !== 'all' && getEffectiveReadingStatus(book) !== statusFilter) {
        return false;
      }
      if (groupFilter === UNGROUPED_FILTER_VALUE) {
        if (book.groupName?.trim()) return false;
      } else if (groupFilter) {
        const resolvedGroupId =
          book.groupId || (book.groupName ? createGroupId(book.groupName) : '');
        if (resolvedGroupId !== groupFilter) return false;
      }
      if (tagFilter) {
        const target = tagFilter.toLocaleLowerCase();
        if (!normalizeTags(book.tags).some((tag) => tag.toLocaleLowerCase() === target)) {
          return false;
         }
      }
      return true;
    });
  }, [groupFilter, library, statusFilter, tagFilter]);

  const visibleBooks = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    if (!term) return scopedBooks;
    return scopedBooks.filter((book) =>
      [
        book.title,
        formatAuthors(book.author, book.primaryLanguage),
        book.format,
        book.groupName,
        ...normalizeTags(book.tags),
      ]
        .filter(Boolean)
        .some((value) => value!.toLocaleLowerCase().includes(term)),
    );
  }, [query, scopedBooks]);

  const handleOpenSearchMatch = (book: Book, cfi: string | null) => {
    if (hiddenBookHashes.includes(book.hash) && (!isUnlocked || !vaultKey)) {
      setPendingOpenHiddenBook(book);
      setUnlockDialogOpen(true);
      return;
    }
    const queryParams = cfi
      ? `cfi=${encodeURIComponent(cfi)}&cfiBook=${encodeURIComponent(book.hash)}`
      : undefined;
    navigateToReader(router, [book.hash], queryParams);
  };

  const handleSaveBookDetails = async (updatedBook: Book) => {
    await updateBook(envConfig, updatedBook);
    if (user) void pushLibrary();
    eventDispatcher.dispatch('toast', {
      type: 'info',
      timeout: 2000,
      message: _('Book details saved'),
    });
  };

  const handleQuickStatusChange = async (book: Book, nextStatus: BookReadingStatus) => {
    const now = Date.now();
    await updateBook(envConfig, {
      ...book,
      readingStatus: nextStatus,
      readingStatusUpdatedAt: now,
      updatedAt: now,
    });
    if (user) void pushLibrary();
  };

  const notifyError = (message: string) => {
    eventDispatcher.dispatch('toast', { type: 'error', message });
  };

  const importFiles = async (files: Array<File | string>) => {
    if (!appService) return;
    const imported: Book[] = [];
    for (const file of files) {
      try {
        const book = await ingestFile(
          { file, books: [...useLibraryStore.getState().library, ...imported] },
          { appService, settings, isLoggedIn: !!user },
        );
        if (book) imported.push(book);
      } catch (error) {
        console.error('Failed to import book', error);
      }
    }

    if (imported.length > 0) {
      await updateBooks(envConfig, imported);
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message: _('{{count}} book(s) imported', { count: imported.length }),
      });
    }
  };

  const handleImport = async () => {
    if (!appService || importing) return;
    setImporting(true);
    try {
      const result = await selectFiles({ type: 'books', multiple: true });
      if (result.error) {
        notifyError(result.error);
        return;
      }
      const files = result.files
        .map((selected) => ('file' in selected ? selected.file : selected.path))
        .filter((file): file is File | string => !!file);
      await importFiles(files);
    } finally {
      setImporting(false);
    }
  };

  const prepareOpdsFile = async (
    file: File,
    save: boolean,
    login?: SavedOpdsLogin,
    publication?: OpdsPublication,
  ) => {
    if (!appService) throw new Error(_('Unable to open book'));
    let existingHashes: string[] = [];
    const result = await prepareOpdsReadingBook(
      appService,
      file,
      save,
      useLibraryStore.getState().library,
      useReaderStore.getState().bookKeys.map((key) => key.split('-')[0]!),
      async (books) => {
        existingHashes = books.map((book) => book.hash);
        return confirmOpdsExisting(books);
      },
    );
    if (result.library) await updateBooks(envConfig, result.library);
    if (login && publication)
      rememberOpdsProgressSource(
        result.book,
        createOpdsProgressSource(login, publication),
        existingHashes,
      );
    return result.book;
  };

  const importOpdsFiles = async (
    files: File[],
    context?: { login: SavedOpdsLogin; publications: OpdsPublication[] },
  ): Promise<number> => {
    if (!appService || files.length === 0) return 0;
    const imported: Book[] = [];
    for (const [index, file] of files.entries()) {
      try {
        const book = await prepareOpdsFile(
          file,
          true,
          context?.login,
          context?.publications[index],
        );
        if (user && !book.uploadedAt) transferManager.queueUpload(book);
        if (book) imported.push(book);
      } catch (error) {
        if (error instanceof OpdsSaveCancelledError) continue;
        console.error('Failed to import OPDS book', error);
      }
    }

    return imported.length;
  };

  useEffect(() => {
    if (!libraryLoaded || !appService || !checkOpenWithBooks || importing) return;
    setCheckOpenWithBooks(false);
    void parseOpenWithFiles(appService).then(async (files) => {
      window.OPEN_WITH_FILES = null;
      if (!files?.length) return;
      setImporting(true);
      try {
        await importFiles(files);
      } finally {
        setImporting(false);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appService, checkOpenWithBooks, importing, libraryLoaded]);

  const handleOpen = async (book: Book) => {
    if (!appService || busyBookHash) return;
    const privacy = usePrivacyStore.getState();
    if (privacy.hiddenBookHashes.includes(book.hash) && !privacy.vaultKey) {
      setPendingOpenHiddenBook(book);
      setUnlockDialogOpen(true);
      return;
    }
    setBusyBookHash(book.hash);
    try {
      let available = await appService.isBookAvailable(book);
      if (!available && book.uploadedAt && user) {
        available = await handleBookDownload(book, { queued: false });
      }
      if (!available) {
        notifyError(_('Book file is not available'));
        return;
      }
      if (useOpdsReadingCacheStore.getState().books[book.hash]) {
        useOpdsReadingCacheStore.getState().forget(book.hash);
        clearBookData(book.hash);
      }
      navigateToReader(router, [book.hash]);
    } finally {
      setBusyBookHash(null);
    }
  };

  const readOpdsBook = async (publication: OpdsPublication, save: boolean) => {
    if (!appService || !opdsLogin || opdsReading.current) return;
    const controller = new AbortController();
    opdsReading.current = controller;
    try {
      const sameServer = new URL(publication.downloadUrl).origin === new URL(opdsLogin.url).origin;
      const file = await downloadOpdsPublication(
        publication,
        sameServer ? { username: opdsLogin.username, password: opdsLogin.password } : {},
        undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const book = await prepareOpdsFile(file, save, opdsLogin, publication);
      if (controller.signal.aborted) return;
      clearBookData(book.hash);
      navigateToReader(router, [book.hash]);
    } finally {
      opdsReading.current = null;
    }
  };

  const handleCloudAction = async (book: Book) => {
    if (!user) {
      navigateToLogin(router);
      return;
    }
    setBusyBookHash(book.hash);
    try {
      if (!book.uploadedAt) {
        await handleBookUpload(book);
      } else if (!book.downloadedAt) {
        await handleBookDownload(book, { queued: true });
      }
    } finally {
      setBusyBookHash(null);
    }
  };

  const handleRemoveLocalCopy = async (book: Book) => {
    if (!appService || busyBookHash) return;
    if (
      !window.confirm(
        _('Remove the local copy of {{title}} and keep the cloud copy?', { title: book.title }),
      )
    )
      return;
    setBusyBookHash(book.hash);
    try {
      await appService.deleteBook(book, 'local');
      await updateBook(envConfig, { ...book, downloadedAt: null });
      clearBookData(book.hash);
    } catch {
      notifyError(_('Failed to remove local copy'));
    } finally {
      setBusyBookHash(null);
    }
  };

  const handleDelete = async (book: Book) => {
    if (!appService || busyBookHash) return;
    if (book.uploadedAt && !user) {
      navigateToLogin(router);
      return;
    }
    const confirmation =
      user && book.uploadedAt
        ? _('Delete {{title}} locally and from the cloud?', { title: book.title })
        : _('Delete {{title}} from this device?', { title: book.title });
    if (!window.confirm(confirmation)) return;
    setBusyBookHash(book.hash);
    try {
      await appService.deleteBook(book, user ? 'both' : 'local');
      const deletedBook = {
        ...book,
        deletedAt: Date.now(),
        downloadedAt: null,
        coverDownloadedAt: null,
        uploadedAt: user ? null : book.uploadedAt,
      };
      await updateBook(envConfig, deletedBook);
      await pushLibrary();
      if (hiddenBookHashes.includes(book.hash)) await unhideBook(book.hash);
      clearBookData(book.hash);
      if (user) void refresh();
    } catch {
      notifyError(_('Failed to delete book'));
    } finally {
      setBusyBookHash(null);
    }
  };

  const handlePrivacyToggle = async (book: Book) => {
    if (busyBookHash) return;
    const privacy = usePrivacyStore.getState();
    if (!privacy.encryptionKey) {
      setPendingPrivacyBook(book);
      setUnlockDialogOpen(true);
      return;
    }
    const wasPrivate = privacy.hiddenBookHashes.includes(book.hash);
    setBusyBookHash(book.hash);
    try {
      if (wasPrivate) {
        await migrateBookFromVault(book, { appService, isLoggedIn: Boolean(user) });
      } else {
        await migrateBookToVault(book, { appService, isLoggedIn: Boolean(user) });
      }
      if (usePrivacyStore.getState().isBookHidden(book.hash) === wasPrivate) {
        notifyError(_('Failed to update book privacy'));
        return;
      }
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message: wasPrivate
          ? _('Book removed from Privacy Mode')
          : _('Book will be hidden when Privacy Mode is locked'),
      });
    } catch {
      notifyError(_('Failed to update book privacy'));
    } finally {
      setBusyBookHash(null);
    }
  };

  useEffect(() => {
    void hydrateReadingStats();
  }, [hydrateReadingStats]);

  useEffect(() => {
    if (!selectionMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !batchBusy) {
        setSelectionMode(false);
        setSelectedHashes(new Set());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectionMode, batchBusy]);

  const dailyGoalProgress = useMemo(
    () => computeDailyGoalProgress(Object.values(statsBuckets), dailyGoalMinutes, []),
    [statsBuckets, dailyGoalMinutes],
  );

  const selectedBooks = useMemo(
    () => library.filter((book) => selectedHashes.has(book.hash)),
    [library, selectedHashes],
  );

  const toggleBookSelection = (hash: string) => {
    setSelectedHashes((prev) => {
      const next = new Set(prev);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  };

  const exitSelectionMode = () => {
    setSelectionMode(false);
    setSelectedHashes(new Set());
  };

  const persistBatchLibrary = async (nextFullLibrary: Book[], toastMessage: string) => {
    useLibraryStore.getState().setLibrary(nextFullLibrary);
    if (appService) await appService.saveLibraryBooks(nextFullLibrary);
    await pushLibrary();
    eventDispatcher.dispatch('toast', { type: 'info', timeout: 2200, message: toastMessage });
  };

  const handleBatchStatus = async (status: BookReadingStatus) => {
    if (batchBusy || selectedHashes.size === 0) return;
    setBatchBusy(true);
    try {
      const full = useLibraryStore.getState().library;
      const updated = applyBatchReadingStatus(full, selectedHashes, status);
      await persistBatchLibrary(
        updated,
        _('Updated {{count}} book(s)', { count: String(selectedHashes.size) }),
      );
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchShelf = async (shelfName: string | null) => {
    if (batchBusy || selectedHashes.size === 0) return;
    setBatchBusy(true);
    try {
      const full = useLibraryStore.getState().library;
      const updated = applyBatchShelf(full, selectedHashes, shelfName);
      await persistBatchLibrary(
        updated,
        _('Updated {{count}} book(s)', { count: String(selectedHashes.size) }),
      );
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchAddTags = async (tags: string[]) => {
    if (batchBusy || selectedHashes.size === 0 || tags.length === 0) return;
    setBatchBusy(true);
    try {
      const full = useLibraryStore.getState().library;
      const updated = applyBatchAddTags(full, selectedHashes, tags);
      await persistBatchLibrary(
        updated,
        _('Updated {{count}} book(s)', { count: String(selectedHashes.size) }),
      );
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchUpload = async () => {
    if (!user || batchBusy) return;
    const targets = selectedBooks.filter((b) => !b.uploadedAt && b.downloadedAt);
    if (targets.length === 0) return;
    setBatchBusy(true);
    let okCount = 0;
    try {
      for (const book of targets) {
        const ok = await handleBookUpload(book, true);
        if (ok) okCount += 1;
      }
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message: _('Uploaded {{count}} book(s)', { count: String(okCount) }),
      });
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchDownload = async () => {
    if (!user || batchBusy) return;
    const targets = selectedBooks.filter((b) => b.uploadedAt && !b.downloadedAt);
    if (targets.length === 0) return;
    setBatchBusy(true);
    let okCount = 0;
    try {
      for (const book of targets) {
        const ok = await handleBookDownload(book, { queued: false });
        if (ok) okCount += 1;
      }
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message: _('Downloaded {{count}} book(s)', { count: String(okCount) }),
      });
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchPrivacy = async (hide: boolean) => {
    if (batchBusy || !hasPin || !isUnlocked || !vaultKey) return;
    const targets = selectedBooks.filter((b) =>
      hide ? !hiddenBookHashes.includes(b.hash) : hiddenBookHashes.includes(b.hash),
    );
    if (targets.length === 0) return;
    setBatchBusy(true);
    try {
      for (const book of targets) {
        if (hide) {
          await migrateBookToVault(book, { appService, isLoggedIn: Boolean(user) });
        } else {
          await migrateBookFromVault(book, { appService, isLoggedIn: Boolean(user) });
        }
      }
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message: hide
          ? _('Hidden {{count}} book(s)', { count: String(targets.length) })
          : _('Unhidden {{count}} book(s)', { count: String(targets.length) }),
      });
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchDelete = async (scope: 'local' | 'both') => {
    if (!appService || batchBusy || selectedBooks.length === 0) return;
    setBatchBusy(true);
    try {
      const deletedHashes: string[] = [];
      for (const book of selectedBooks) {
        if (scope === 'local') {
          if (!book.downloadedAt) continue;
          await appService.deleteBook(book, 'local');
          await updateBook(envConfig, { ...book, downloadedAt: null });
          clearBookData(book.hash);
          deletedHashes.push(book.hash);
        } else {
          await appService.deleteBook(book, user ? 'both' : 'local');
          await updateBook(envConfig, {
            ...book,
            deletedAt: Date.now(),
            downloadedAt: null,
            coverDownloadedAt: null,
            uploadedAt: user ? null : book.uploadedAt,
          });
          deletedHashes.push(book.hash);
        }
      }
      if (scope === 'both') {
        await pushLibrary();
        for (const hash of deletedHashes) {
          if (usePrivacyStore.getState().isBookHidden(hash)) {
            await unhideBook(hash);
          }
          clearBookData(hash);
        }
        if (user) void refresh();
      }
      setSelectedHashes(new Set());
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message:
          scope === 'local'
            ? _('Removed local copies of {{count}} book(s)', {
                count: String(deletedHashes.length),
              })
            : _('Deleted {{count}} book(s)', { count: String(deletedHashes.length) }),
      });
    } catch {
      notifyError(_('Failed to delete book'));
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <main className='library-main bg-base-100 text-base-content full-height flex min-h-0 flex-col'>
      <header
        ref={headerRef}
        className={clsx(
          'library-header border-base-300 relative flex min-h-16 shrink-0 select-none items-center gap-2 border-b ps-4 sm:gap-3 sm:ps-6',
          isTrafficLightVisible && '!pl-[88px]',
          showWindowControls ? 'pe-36 sm:pe-40' : 'pe-4 sm:pe-6',
        )}
        style={{ marginTop: `${topInset}px` }}
      >
        <div className='library-title flex min-w-0 items-center gap-2'>
          <BookOpen aria-hidden='true' className='h-5 w-5 shrink-0' />
          <h1 className='truncate text-lg font-semibold'>readest-tiny</h1>
        </div>

        <div
          className={clsx(
            'exclude-title-bar-mousedown pointer-events-none relative z-40 ms-auto flex h-9 min-w-9 max-w-md flex-1 justify-end',
            opdsLogin && 'invisible',
            isSearchExpanded && 'max-sm:absolute max-sm:top-1/2 max-sm:-translate-y-1/2',
            isSearchExpanded &&
              (isTrafficLightVisible ? 'max-sm:left-[88px] max-sm:right-4' : 'max-sm:start-4'),
            isSearchExpanded &&
              !isTrafficLightVisible &&
              (showWindowControls ? 'max-sm:end-36' : 'max-sm:end-4'),
          )}
        >
          <div
            className={clsx(
              'library-search eink-bordered pointer-events-auto flex h-9 max-w-md items-center overflow-hidden rounded border not-eink:transition-[width] not-eink:duration-200 not-eink:ease-out motion-reduce:!transition-none',
              isSearchExpanded
                ? 'bg-base-200 border-base-300 focus-within:ring-primary w-full focus-within:ring-1'
                : 'w-9 border-transparent bg-transparent',
            )}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget) && !query.trim()) {
                setIsSearchExpanded(false);
              }
            }}
          >
            <button
              ref={searchButtonRef}
              type='button'
              className='flex h-9 w-9 shrink-0 items-center justify-center rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/15'
              title={_('Search Books')}
              aria-label={_('Search Books')}
              aria-controls='library-search-input'
              aria-expanded={isSearchExpanded}
              onClick={() => {
                if (isSearchExpanded) searchInputRef.current?.focus();
                else setIsSearchExpanded(true);
              }}
            >
              <Search aria-hidden='true' className='h-4 w-4' />
            </button>
            <input
              id='library-search-input'
              ref={searchInputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') closeSearch();
              }}
              className={clsx(
                'min-w-0 flex-1 bg-transparent text-sm outline-none not-eink:transition-opacity not-eink:duration-150 motion-reduce:!transition-none',
                !isSearchExpanded && 'pointer-events-none opacity-0',
              )}
              aria-label={_('Search Books')}
              aria-hidden={!isSearchExpanded}
              tabIndex={isSearchExpanded ? 0 : -1}
              disabled={!isSearchExpanded || !!opdsLogin}
              placeholder={_('Search Books')}
            />
            {isSearchExpanded && (
              <button
                type='button'
                className='flex h-9 w-9 shrink-0 items-center justify-center rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/15'
                title={_('Close Search')}
                aria-label={_('Close Search')}
                onClick={closeSearch}
              >
                <X aria-hidden='true' className='h-4 w-4' />
              </button>
            )}
          </div>
        </div>

        <div className='macos-toolbar-group exclude-title-bar-mousedown flex shrink-0 items-center gap-1 sm:gap-2'>
          {dailyGoalProgress.goalMinutes > 0 ? (
            <button
              type='button'
              className='btn btn-ghost btn-sm eink-bordered h-9 min-h-9 gap-1.5 px-2.5'
              title={_('Reading Statistics')}
              aria-label={_('Reading Statistics')}
              onClick={() => router.push('/stats')}
            >
              <svg className='h-4 w-4 shrink-0 -rotate-90' viewBox='0 0 20 20' aria-hidden='true'>
                <circle
                  cx='10'
                  cy='10'
                  r='7.5'
                  fill='none'
                  stroke='currentColor'
                  strokeWidth='2.2'
                  className='text-base-300'
                />
                <circle
                  cx='10'
                  cy='10'
                  r='7.5'
                  fill='none'
                  stroke='currentColor'
                  strokeWidth='2.2'
                  strokeLinecap='round'
                  strokeDasharray={2 * Math.PI * 7.5}
                  strokeDashoffset={
                    2 * Math.PI * 7.5 - (dailyGoalProgress.percent / 100) * (2 * Math.PI * 7.5)
                  }
                  className={dailyGoalProgress.reached ? 'text-success' : 'text-base-content/80'}
                />
              </svg>
              <span className='hidden text-xs font-medium tabular-nums md:inline'>
                {Math.round(dailyGoalProgress.todaySeconds / 60)}/{dailyGoalProgress.goalMinutes}m
              </span>
            </button>
          ) : (
            <button
              type='button'
              className='btn btn-ghost btn-square h-9 min-h-9 w-9'
              title={_('Reading Statistics')}
              aria-label={_('Reading Statistics')}
              onClick={() => router.push('/stats')}
            >
              <BarChart3 className='h-4 w-4' />
            </button>
          )}
          <button
            type='button'
            className='btn btn-ghost btn-square h-9 min-h-9 w-9'
            title={_('Notes & Highlights')}
            aria-label={_('Notes & Highlights')}
            onClick={() => router.push('/notes')}
          >
            <NotebookText className='h-4 w-4' />
          </button>
          {libraryLoaded && !opdsLogin && library.length > 0 && (
            <button
              type='button'
              className={clsx(
                'btn btn-ghost btn-square h-9 min-h-9 w-9',
                selectionMode && 'bg-base-200 eink-bordered',
              )}
              title={selectionMode ? _('Done Selecting') : _('Select Books')}
              aria-label={selectionMode ? _('Done Selecting') : _('Select Books')}
              aria-pressed={selectionMode}
              onClick={() => {
                if (selectionMode) exitSelectionMode();
                else setSelectionMode(true);
              }}
            >
              <CheckSquare className='h-4 w-4' />
            </button>
          )}
          {hasPin && (
            <button
              type='button'
              className='btn btn-ghost btn-square h-9 min-h-9 w-9'
              title={isUnlocked ? _('Lock Privacy Mode') : _('Unlock Privacy Mode')}
              aria-label={isUnlocked ? _('Lock Privacy Mode') : _('Unlock Privacy Mode')}
              onClick={() => (isUnlocked ? lock() : setUnlockDialogOpen(true))}
            >
              {isUnlocked ? <LockOpen className='h-4 w-4' /> : <Lock className='h-4 w-4' />}
            </button>
          )}
          {user && (
            <button
              type='button'
              className='btn btn-ghost btn-square h-9 min-h-9 w-9'
              title={_('Sync')}
              aria-label={_('Sync')}
              onClick={() => void pullLibrary(true, true)}
            >
              <RefreshCw className='h-4 w-4' />
            </button>
          )}
          <Dropdown
            label={_('Add')}
            className='dropdown-end'
            buttonClassName='btn btn-ghost btn-square h-9 min-h-9 w-9'
            toggleButton={
              importing ? (
                <LoaderCircle className='h-4 w-4 animate-spin' />
              ) : (
                <CirclePlus aria-hidden='true' className='h-4 w-4' />
              )
            }
          >
            <ul className='menu dropdown-content bg-base-100 eink-bordered z-50 w-56 rounded-lg border p-2 shadow'>
              <MenuItem
                transient
                label={_('Reading Statistics')}
                Icon={<BarChart3 className='h-4 w-4' />}
                onClick={() => router.push('/stats')}
              />
              <MenuItem
                transient
                label={_('Notes & Highlights')}
                Icon={<NotebookText className='h-4 w-4' />}
                onClick={() => router.push('/notes')}
              />
              {user && (
                <MenuItem
                  transient
                  label={_('Account & Storage')}
                  Icon={<UserRound className='h-4 w-4' />}
                  onClick={() => {
                    setSettingsDialogBookKey('');
                    setSettingsDialogOpen(true);
                  }}
                />
              )}
              {user && isAdminUser(user) && getAdminConsoleUrl() && (
                <MenuItem
                  transient
                  label={_('Admin Console')}
                  Icon={<ShieldCheck className='h-4 w-4' />}
                  onClick={() => {
                    const url = getAdminConsoleUrl();
                    if (url) openExternalUrl(url);
                  }}
                />
              )}
              <MenuItem
                transient
                label={user ? _('Log Out') : _('Log In')}
                Icon={user ? <LogOut className='h-4 w-4' /> : <LogIn className='h-4 w-4' />}
                onClick={() => (user ? void logout() : navigateToLogin(router))}
              />
              <li aria-hidden='true' className='border-base-300 my-1 border-t' />
              <MenuItem
                transient
                label={_('From Local File')}
                Icon={<Upload className='h-4 w-4' />}
                disabled={importing || !appService}
                onClick={() => void handleImport()}
              />
              <MenuItem
                transient
                label={_('From OPDS Catalog')}
                Icon={<LibraryBig className='h-4 w-4' />}
                disabled={importing || !appService}
                onClick={() => setOpdsDialogOpen(true)}
              />
              <MenuItem
                transient
                label={_('OPDS View Mode')}
                Icon={<LibraryBig className='h-4 w-4' />}
                disabled={importing || !appService}
                onClick={() => setOpdsPickerOpen(true)}
              />
            </ul>
          </Dropdown>
          <button
            type='button'
            className='btn btn-ghost btn-square h-9 min-h-9 w-9'
            title={_('Settings')}
            aria-label={_('Settings')}
            onClick={() => {
              setSettingsDialogBookKey('');
              setSettingsDialogOpen(true);
            }}
          >
            <Settings className='h-4 w-4' />
          </button>
        </div>
        {appService?.hasWindowBar && (
          <WindowButtons
            className='absolute end-4 top-1/2 z-30 -translate-y-1/2 sm:end-6'
            headerRef={headerRef}
            showMinimize={showWindowControls}
            showMaximize={showWindowControls}
            showClose={showWindowControls}
          />
        )}
      </header>

      <div className='library-content bg-base-100 flex min-h-0 flex-1 flex-col'>
        {libraryLoaded && !opdsLogin && library.length > 0 && (
          <LibraryFilterBar
            statusFilter={statusFilter}
            onStatusChange={setStatusFilter}
            statusCounts={statusCounts}
            groupFilter={groupFilter}
            onGroupChange={setGroupFilter}
            groups={libraryGroups}
            tagFilter={tagFilter}
            onTagChange={setTagFilter}
            tags={libraryTags}
            onReset={resetFilters}
          />
        )}
        {libraryLoaded &&
          !opdsLogin &&
          library.length > 0 &&
          query.trim().length > 0 &&
          searchScope === 'metadata' && (
            <div className='bg-base-100 border-base-200 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 sm:px-6'>
              <div
                role='tablist'
                aria-label={_('Search Scope')}
                className='bg-base-200/80 eink-bordered inline-flex items-center rounded-lg p-0.5'
              >
                <button
                  type='button'
                  role='tab'
                  aria-selected={true}
                  className='bg-base-100 text-base-content eink-bordered rounded-md px-2.5 py-1 text-xs font-medium'
                >
                  {_('Titles & Metadata ({{count}})', { count: String(visibleBooks.length) })}
                </button>
                <button
                  type='button'
                  role='tab'
                  aria-selected={false}
                  onClick={() => setSearchScope('fulltext')}
                  className='text-base-content/70 hover:text-base-content inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors'
                >
                  <FileSearch aria-hidden='true' className='h-3.5 w-3.5' />
                  <span>{_('Full-Text Search')}</span>
                </button>
              </div>
              <button
                type='button'
                onClick={() => setSearchScope('fulltext')}
                className='btn btn-ghost btn-xs eink-bordered gap-1.5'
              >
                <FileSearch aria-hidden='true' className='h-3.5 w-3.5' />
                <span>
                  {_('Search book contents ({{count}})', { count: String(scopedBooks.length) })}
                </span>
              </button>
            </div>
          )}
        {!libraryLoaded ? (
          <div className='flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center'>
            {libraryError ? (
              <>
                <p role='alert'>{_('Failed to load library')}</p>
                <p className='text-base-content/60 text-sm'>{libraryError}</p>
                <button className='btn btn-contrast' onClick={retryLibrary}>
                  {_('Retry')}
                </button>
              </>
            ) : (
              <Spinner loading />
            )}
          </div>
        ) : opdsLogin ? (
          <OpdsBrowser onChooseService={() => setOpdsPickerOpen(true)} onRead={readOpdsBook} />
        ) : query.trim().length > 0 && searchScope === 'fulltext' ? (
          <LibraryFullTextSearchPanel
            query={query}
            books={scopedBooks}
            appService={appService}
            metadataMatchCount={visibleBooks.length}
            onBackToLibraryResults={() => setSearchScope('metadata')}
            onOpenMatch={handleOpenSearchMatch}
          />
        ) : visibleBooks.length === 0 ? (
          <div className='flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 text-center'>
            <BookOpen className='h-10 w-10 opacity-40' />
            <p className='text-base-content/70 text-sm'>
              {query || hasActiveFilters ? _('No books found') : _('Your library is empty')}
            </p>
            {query || hasActiveFilters ? (
              hasActiveFilters && (
                <button className='btn btn-ghost btn-sm' onClick={resetFilters}>
                  {_('Clear Filters')}
                </button>
              )
            ) : (
              <div className='flex flex-wrap items-center justify-center gap-2'>
                <button className='btn btn-primary btn-sm' onClick={() => void handleImport()}>
                  <Upload className='h-4 w-4' />
                  {_('Import Books')}
                </button>
                <button className='btn btn-ghost btn-sm' onClick={() => setOpdsDialogOpen(true)}>
                  <LibraryBig className='h-4 w-4' />
                  {_('From OPDS Catalog')}
                </button>
              </div>
            )}
          </div>
        ) : (
          <section
            className='grid min-h-0 flex-1 auto-rows-max grid-cols-[repeat(auto-fill,minmax(132px,1fr))] gap-x-5 gap-y-7 overflow-y-auto p-4 sm:grid-cols-[repeat(auto-fill,minmax(152px,1fr))] sm:p-6'
            aria-label={_('Your Bookshelf')}
          >
            {visibleBooks.map((book) => {
              const percent = progressPercent(book);
              const busy = busyBookHash === book.hash;
              const isPrivate = hiddenBookHashes.includes(book.hash);
              const effectiveStatus = getEffectiveReadingStatus(book);
              const bookTags = normalizeTags(book.tags);
              const isDownloading =
                downloadingBookHashes.has(book.hash) ||
                (busy && !!book.uploadedAt && !book.downloadedAt);
              const storageStatus = getBookStorageStatus(book, isDownloading);
              const storageLabel =
                storageStatus === 'syncing'
                  ? _('Syncing from cloud')
                  : storageStatus === 'local'
                    ? book.uploadedAt
                      ? _('Stored locally and backed up')
                      : _('Stored locally')
                    : _('Stored in cloud');
              const isSelected = selectedHashes.has(book.hash);
              return (
                <article key={book.hash} className='group min-w-0'>
                  <button
                    type='button'
                    className={clsx(
                      'bg-base-200 relative block aspect-[28/41] w-full overflow-hidden rounded shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      selectionMode && isSelected && 'ring-2 ring-base-content ring-offset-2',
                    )}
                    onClick={() =>
                      selectionMode ? toggleBookSelection(book.hash) : void handleOpen(book)
                    }
                    aria-label={
                      selectionMode
                        ? _('Select {{title}}', { title: book.title })
                        : _('Open {{title}}', { title: book.title })
                    }
                    aria-pressed={selectionMode ? isSelected : undefined}
                    disabled={busy}
                  >
                    <BookCover book={book} coverFit='crop' />
                    {selectionMode ? (
                      <span
                        aria-hidden='true'
                        className={clsx(
                          'eink-bordered absolute start-2 top-2 flex h-6 w-6 items-center justify-center rounded-full shadow-sm transition-colors duration-150',
                          isSelected
                            ? 'bg-base-content text-base-100'
                            : 'bg-base-100/90 text-transparent',
                        )}
                      >
                        <Check className='h-3.5 w-3.5' strokeWidth={2.5} />
                      </span>
                    ) : (
                      effectiveStatus === 'finished' && (
                        <span
                          className='bg-base-100/90 text-success eink-bordered absolute start-2 top-2 flex h-6 w-6 items-center justify-center rounded-full shadow-sm'
                          title={_('Finished')}
                          aria-label={_('Finished')}
                        >
                          <Check className='h-3.5 w-3.5' strokeWidth={2.5} />
                        </span>
                      )
                    )}
                    {isPrivate && (
                      <span
                        className='bg-base-100/90 eink-bordered absolute end-2 top-2 flex h-7 w-7 items-center justify-center rounded-full'
                        title={_('Hidden in Privacy Mode')}
                        aria-hidden='true'
                      >
                        <Lock className='h-3.5 w-3.5' />
                      </span>
                    )}
                    {busy && (
                      <span className='bg-base-100/70 absolute inset-0 flex items-center justify-center'>
                        <LoaderCircle className='h-5 w-5 animate-spin' />
                      </span>
                    )}
                  </button>

                  <div className='mt-2 min-w-0'>
                    <h2 className='truncate text-sm font-semibold' title={book.title}>
                      {book.title}
                    </h2>
                    <p className='text-base-content/60 truncate text-xs'>
                      {formatAuthors(book.author, book.primaryLanguage) || book.format}
                    </p>
                    {(book.groupName || bookTags.length > 0) && (
                      <div className='mt-1.5 flex min-w-0 items-center gap-1 overflow-hidden'>
                        {book.groupName && (
                          <span
                            className='eink-bordered bg-base-200/80 text-base-content/75 inline-flex max-w-[55%] items-center gap-1 truncate rounded-full px-1.5 py-0.5 text-[10px] leading-tight'
                            title={book.groupName}
                          >
                            <Folder aria-hidden='true' className='h-2.5 w-2.5 shrink-0' />
                            <span className='truncate'>{book.groupName}</span>
                          </span>
                        )}
                        {bookTags[0] && (
                          <span
                            className='eink-bordered bg-base-200/60 text-base-content/70 max-w-[45%] truncate rounded-full px-1.5 py-0.5 text-[10px] leading-tight'
                            title={bookTags.join(', ')}
                          >
                            #{bookTags[0]}
                          </span>
                        )}
                        {bookTags.length > 1 && (
                          <span className='text-base-content/55 shrink-0 text-[10px] tabular-nums'>
                            +{bookTags.length - 1}
                          </span>
                        )}
                      </div>
                    )}
                    <div className='mt-2 h-1 w-full overflow-hidden rounded bg-base-300'>
                      <div className='bg-primary h-full' style={{ width: `${percent}%` }} />
                    </div>
                    <div className='mt-1 flex h-8 items-center justify-between'>
                      <div className='text-base-content/60 flex min-w-0 items-center gap-2 text-xs'>
                        <span>{percent}%</span>
                        <span
                          className='flex h-5 w-5 shrink-0 items-center justify-center'
                          title={storageLabel}
                          aria-label={storageLabel}
                          role='img'
                        >
                          {storageStatus === 'syncing' ? (
                            <LoaderCircle className='h-3.5 w-3.5 animate-spin' />
                          ) : storageStatus === 'local' ? (
                            <HardDrive className='h-3.5 w-3.5' />
                          ) : (
                            <Cloud className='h-3.5 w-3.5' />
                          )}
                        </span>
                      </div>
                      <div className='flex items-center gap-1'>
                        {(!book.uploadedAt || !book.downloadedAt) && (
                          <button
                            type='button'
                            className='btn btn-ghost btn-square h-7 min-h-7 w-7'
                            title={
                              !user
                                ? _('Log In')
                                : !book.uploadedAt
                                  ? _('Upload Book')
                                  : _('Download Book')
                            }
                            aria-label={
                              !user
                                ? _('Log In')
                                : !book.uploadedAt
                                  ? _('Upload Book')
                                  : _('Download Book')
                            }
                            onClick={() => void handleCloudAction(book)}
                            disabled={busy}
                          >
                            {!book.uploadedAt ? (
                              <CloudUpload className='h-4 w-4' />
                            ) : (
                              <CloudDownload className='h-4 w-4' />
                            )}
                          </button>
                        )}
                        <Dropdown
                          label={_('Book Actions')}
                          className='dropdown-end'
                          buttonClassName='btn btn-ghost btn-square h-7 min-h-7 w-7'
                          toggleButton={<MoreVertical className='h-4 w-4' />}
                          disabled={busy}
                        >
                          <ul className='menu dropdown-content bg-base-100 eink-bordered z-50 w-56 rounded-lg border p-2 shadow'>
                            <MenuItem
                              transient
                              label={_('Edit Book Info')}
                              Icon={<Pencil className='h-4 w-4' />}
                              onClick={() => setEditingBook(book)}
                            />
                            <MenuItem
                              transient
                              label={
                                effectiveStatus === 'finished'
                                  ? _('Mark as Reading')
                                  : _('Mark as Finished')
                              }
                              Icon={<CheckCircle2 className='h-4 w-4' />}
                              onClick={() =>
                                void handleQuickStatusChange(
                                  book,
                                  effectiveStatus === 'finished' ? 'reading' : 'finished',
                                )
                              }
                            />
                            <li aria-hidden='true' className='border-base-300 my-1 border-t' />
                            {book.uploadedAt && book.downloadedAt && (
                              <MenuItem
                                transient
                                label={_('Remove Local Copy')}
                                Icon={<HardDrive className='h-4 w-4' />}
                                onClick={() => void handleRemoveLocalCopy(book)}
                              />
                            )}
                            <MenuItem
                              transient
                              label={_('Delete Book')}
                              labelClass='text-error'
                              Icon={<Trash2 className='text-error h-4 w-4' />}
                              onClick={() => void handleDelete(book)}
                            />
                            {hasPin && isUnlocked && (
                              <MenuItem
                                transient
                                label={
                                  isPrivate
                                    ? _('Remove from Privacy Mode')
                                    : _('Hide in Privacy Mode')
                                }
                                Icon={<Lock className='h-4 w-4' />}
                                onClick={() => void handlePrivacyToggle(book)}
                              />
                            )}
                          </ul>
                        </Dropdown>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </section>
        )}
        {selectionMode && !opdsLogin && (
          <BatchActionBar
            selectedCount={selectedBooks.length}
            totalVisibleCount={visibleBooks.length}
            allVisibleSelected={
              visibleBooks.length > 0 && visibleBooks.every((b) => selectedHashes.has(b.hash))
            }
            busy={batchBusy}
            isLoggedIn={Boolean(user)}
            canTogglePrivacy={Boolean(hasPin && isUnlocked && vaultKey)}
            hasUploadable={selectedBooks.some((b) => !b.uploadedAt && b.downloadedAt)}
            hasDownloadable={selectedBooks.some((b) => b.uploadedAt && !b.downloadedAt)}
            hasHiddenSelected={selectedBooks.some((b) => hiddenBookHashes.includes(b.hash))}
            hasPublicSelected={selectedBooks.some((b) => !hiddenBookHashes.includes(b.hash))}
            groups={libraryGroups}
            onToggleSelectAll={() => {
              const allSelected =
                visibleBooks.length > 0 && visibleBooks.every((b) => selectedHashes.has(b.hash));
              setSelectedHashes(
                allSelected ? new Set() : new Set(visibleBooks.map((book) => book.hash)),
              );
            }}
            onExit={exitSelectionMode}
            onApplyStatus={handleBatchStatus}
            onApplyShelf={handleBatchShelf}
            onAddTags={handleBatchAddTags}
            onUploadSelected={handleBatchUpload}
            onDownloadSelected={handleBatchDownload}
            onHideSelected={() => handleBatchPrivacy(true)}
            onUnhideSelected={() => handleBatchPrivacy(false)}
            onDeleteSelected={handleBatchDelete}
          />
        )}
      </div>
      {isSettingsDialogOpen && <SettingsDialog bookKey='' initialPanel='General' />}
      {editingBook && (
        <BookDetailsDialog
          book={editingBook}
          existingGroups={libraryGroups}
          existingTags={libraryTags}
          onClose={() => setEditingBook(null)}
          onSave={handleSaveBookDetails}
        />
      )}
      {existingOpdsTitle !== null && (
        <OpdsOverwriteDialog
          title={existingOpdsTitle}
          onCancel={() => finishOpdsConfirmation(false)}
          onConfirm={() => finishOpdsConfirmation(true)}
        />
      )}
      <OpdsDialog
        isOpen={isOpdsDialogOpen}
        onClose={() => setOpdsDialogOpen(false)}
        onImportFiles={importOpdsFiles}
      />
      {isOpdsPickerOpen && (
        <OpdsServicePicker
          onClose={() => setOpdsPickerOpen(false)}
          onSelect={(login) => {
            useOpdsBrowserStore.getState().select(login);
            setOpdsPickerOpen(false);
            closeSearch();
          }}
          onManage={() => {
            setOpdsPickerOpen(false);
            setOpdsDialogOpen(true);
          }}
        />
      )}
      <PrivacyUnlockDialog
        isOpen={isUnlockDialogOpen}
        requirePin={!!pendingPrivacyBook || !!pendingOpenHiddenBook}
        onClose={() => {
          setUnlockDialogOpen(false);
          setPendingPrivacyBook(null);
          setPendingOpenHiddenBook(null);
        }}
        onUnlocked={() => {
          if (pendingPrivacyBook) void handlePrivacyToggle(pendingPrivacyBook);
          else if (pendingOpenHiddenBook) void handleOpen(pendingOpenHiddenBook);
        }}
      />
      <Toast />
    </main>
  );
};

export default LibraryPage;
