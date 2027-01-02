'use client';

import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BarChart3,
  BookOpen,
  CalendarDays,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  EyeOff,
  Flame,
  HardDrive,
  Lock,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Sun,
  Target,
  Trash2,
} from 'lucide-react';

import { formatStorageBytes } from '@/components/settings/AccountSection';
import { Toast } from '@/components/Toast';
import WindowButtons from '@/components/WindowButtons';
import { useAuth } from '@/context/AuthContext';
import { useEnv } from '@/context/EnvContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useLibrary } from '@/hooks/useLibrary';
import { useTheme } from '@/hooks/useTheme';
import { useTrafficLight } from '@/hooks/useTrafficLight';
import { useTranslation } from '@/hooks/useTranslation';
import {
  computeDailyGoalProgress,
  computeReadingStatsSummary,
  exportReadingStatsAsCsv,
  exportReadingStatsAsJson,
  formatLocalDateKey,
  isReadingStatBucketVisible,
  MAX_DAILY_GOAL_MINUTES,
} from '@/services/readingStatsService';
import { isBookHiddenInPrivacy } from '@/services/vaultLocal';
import { useLibraryStore } from '@/store/libraryStore';
import { usePrivacyStore } from '@/store/privacyStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import { useThemeStore } from '@/store/themeStore';
import type { Book } from '@/types/book';
import type { DailyReadingPoint, ReadingStatsRange } from '@/types/readingStats';
import { eventDispatcher } from '@/utils/event';
import { getPanelTopInset } from '@/utils/insets';
import { navigateToReader } from '@/utils/nav';

export const formatReadingDuration = (
  seconds: number,
  translate: (key: string, params?: Record<string, string>) => string,
): string => {
  if (!Number.isFinite(seconds) || seconds <= 0) return translate('0m');
  if (seconds < 60) return translate('< 1m');
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return translate('{{m}}m', { m: String(minutes) });
  if (minutes === 0) return translate('{{h}}h', { h: String(hours) });
  return translate('{{h}}h {{m}}m', { h: String(hours), m: String(minutes) });
};

const formatShortDateLabel = (dateKey: string): string => {
  const parts = dateKey.split('-');
  if (parts.length !== 3) return dateKey;
  return `${Number.parseInt(parts[1]!, 10)}/${Number.parseInt(parts[2]!, 10)}`;
};

const formatHourRange = (hour: number): string => {
  const start = String(hour).padStart(2, '0');
  const end = String((hour + 1) % 24).padStart(2, '0');
  return `${start}:00–${end}:00`;
};

const HEATMAP_LEVEL_CLASSES: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'bg-base-200/80',
  1: 'bg-base-content/20',
  2: 'bg-base-content/40',
  3: 'bg-base-content/65',
  4: 'bg-base-content/90',
};

const RANGE_OPTIONS: Array<{ value: ReadingStatsRange; labelKey: string }> = [
  { value: '7d', labelKey: '7D' },
  { value: '30d', labelKey: '30D' },
  { value: '90d', labelKey: '90D' },
  { value: 'all', labelKey: 'All' },
];

export default function ReadingStatsPage() {
  const _ = useTranslation();
  const router = useAppRouter();
  const { appService } = useEnv();
  const { user } = useAuth();
  const { settings } = useSettingsStore();
  const headerRef = useRef<HTMLElement>(null);

  useLibrary();
  useTheme({ systemUIVisible: settings.alwaysShowStatusBar, appThemeColor: 'base-100' });
  const isTrafficLightVisible = Boolean(useTrafficLight(headerRef)?.isTrafficLightVisible);

  const library = useLibraryStore((s) => s.library);
  const { hasPin, isUnlocked: privacyUnlocked } = usePrivacyStore();
  const { status: syncKeyStatus, setPromptOpen: setSyncKeyPromptOpen } = useSyncKeyStore();
  const {
    initialized,
    buckets,
    dailyGoalMinutes,
    cloudUsage,
    syncing,
    lastSyncError,
    hydrate,
    setDailyGoalMinutes,
    syncWithCloud,
    refreshCloudUsage,
    clearAllStats,
  } = useReadingStatsStore();

  const [range, setRange] = useState<ReadingStatsRange>('30d');
  const [selectedDay, setSelectedDay] = useState<DailyReadingPoint | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearingStats, setClearingStats] = useState(false);
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalInput, setGoalInput] = useState('');
  const [discreetMode, setDiscreetMode] = useState(false);

  useEffect(() => {
    if (!privacyUnlocked) {
      setDiscreetMode(false);
    }
  }, [privacyUnlocked]);

  useEffect(() => {
    void hydrate().then(() => {
      if (user) {
        if (syncKeyStatus === 'unlocked' || syncKeyStatus === 'idle') {
          void syncWithCloud();
        } else {
          void refreshCloudUsage();
        }
      }
    });
  }, [hydrate, refreshCloudUsage, syncKeyStatus, syncWithCloud, user]);

  const booksByHash = useMemo(() => {
    const map = new Map<string, Book>();
    for (const book of library) {
      if (!book.deletedAt) map.set(book.hash.toLowerCase(), book);
    }
    return map;
  }, [library]);

  const excludeHiddenBooks = !privacyUnlocked || discreetMode;
  const visibleBuckets = useMemo(
    () =>
      Object.values(buckets).filter((bucket) =>
        excludeHiddenBooks
          ? isReadingStatBucketVisible(bucket) && !isBookHiddenInPrivacy(bucket.bookHash)
          : isReadingStatBucketVisible(bucket),
      ),
    [buckets, excludeHiddenBooks],
  );

  const summary = useMemo(
    () => computeReadingStatsSummary(visibleBuckets, range, booksByHash),
    [visibleBuckets, range, booksByHash],
  );

  const goalProgress = useMemo(
    () =>
      computeDailyGoalProgress(
        visibleBuckets,
        dailyGoalMinutes,
        summary.dailySeries.map((item) => item.date),
      ),
    [visibleBuckets, dailyGoalMinutes, summary.dailySeries],
  );

  const maxDailySeconds = useMemo(
    () => summary.dailySeries.reduce((max, item) => Math.max(max, item.seconds), 0),
    [summary.dailySeries],
  );

  const maxHourlySeconds = useMemo(
    () => summary.hourlyTotals.reduce((max, secs) => Math.max(max, secs), 0),
    [summary.hourlyTotals],
  );

  const maxBookSeconds = summary.bookRankings[0]?.totalSeconds ?? 0;

  // Group 112 heatmap days into 16 vertical columns of 7 days each.
  const heatmapWeeks = useMemo(() => {
    const weeks: Array<typeof summary.heatmapDays> = [];
    for (let i = 0; i < summary.heatmapDays.length; i += 7) {
      weeks.push(summary.heatmapDays.slice(i, i + 7));
    }
    return weeks;
  }, [summary.heatmapDays]);

  const timeOfDayBreakdown = useMemo(() => {
    const total = summary.hourlyTotals.reduce((acc, v) => acc + v, 0);
    const sumHours = (start: number, end: number) => {
      let sum = 0;
      for (let h = start; h < end; h += 1) sum += summary.hourlyTotals[h] ?? 0;
      return sum;
    };
    const segments = [
      { key: 'morning', label: _('Morning'), range: '06–12', seconds: sumHours(6, 12) },
      { key: 'afternoon', label: _('Afternoon'), range: '12–18', seconds: sumHours(12, 18) },
      { key: 'evening', label: _('Evening'), range: '18–24', seconds: sumHours(18, 24) },
      { key: 'night', label: _('Night'), range: '00–06', seconds: sumHours(0, 6) },
    ];
    return segments.map((seg) => ({
      ...seg,
      percent: total > 0 ? Math.round((seg.seconds / total) * 100) : 0,
    }));
  }, [summary.hourlyTotals, _]);

  const { safeAreaInsets } = useThemeStore();
  const headerTopInset = getPanelTopInset({
    isMobile: false,
    isFullHeightInMobile: true,
    systemUIVisible: Boolean(settings.alwaysShowStatusBar),
    statusBarHeight: 0,
    safeAreaInsets,
  });
  const showWindowControls = Boolean(
    appService?.hasWindowBar && !appService?.hasTrafficLight && !appService?.isMacOSApp,
  );

  const handleOpenBook = (bookHash: string) => {
    const book = booksByHash.get(bookHash);
    if (!book) return;
    navigateToReader(router, [book.hash]);
  };

  const triggerDownload = (content: string, filename: string, mimeType: string) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExport = (format: 'json' | 'csv') => {
    const exportBuckets = visibleBuckets;
    const dateStamp = formatLocalDateKey(new Date());
    if (format === 'json') {
      triggerDownload(
        exportReadingStatsAsJson(exportBuckets, booksByHash),
        `readest-reading-stats-${dateStamp}.json`,
        'application/json;charset=utf-8',
      );
    } else {
      triggerDownload(
        exportReadingStatsAsCsv(exportBuckets, booksByHash),
        `readest-reading-stats-${dateStamp}.csv`,
        'text/csv;charset=utf-8',
      );
    }
    eventDispatcher.dispatch('toast', {
      type: 'info',
      timeout: 2500,
      message: _('Reading statistics exported'),
    });
  };

  const handleConfirmClearStats = async () => {
    if (clearingStats) return;
    setClearingStats(true);
    try {
      await clearAllStats();
      setConfirmClearOpen(false);
      setSelectedDay(null);
      eventDispatcher.dispatch('toast', {
        type: 'info',
        timeout: 2500,
        message: _('Reading statistics cleared'),
      });
    } catch {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        timeout: 3500,
        message: _('Failed to clear reading statistics'),
      });
    } finally {
      setClearingStats(false);
    }
  };

  const hasAnyStats = visibleBuckets.length > 0;
  const ringRadius = 26;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset =
    ringCircumference -
    (Math.min(100, Math.max(0, goalProgress.percent)) / 100) * ringCircumference;

  const handleSaveGoal = (minutes: number) => {
    setDailyGoalMinutes(minutes);
    setEditingGoal(false);
    eventDispatcher.dispatch('toast', {
      type: 'info',
      timeout: 2200,
      message:
        minutes > 0
          ? _('Daily reading goal set to {{minutes}}m', { minutes: String(minutes) })
          : _('Daily reading goal disabled'),
    });
  };

  return (
    <main
      className='bg-base-200/40 text-base-content flex h-dvh w-full flex-col overflow-hidden'
      style={{ paddingTop: headerTopInset ? `${headerTopInset}px` : undefined }}
    >
      <header
        ref={headerRef}
        className={clsx(
          'bg-base-100 border-base-200 relative flex h-14 shrink-0 select-none items-center justify-between gap-3 border-b ps-4 sm:ps-6',
          isTrafficLightVisible && '!pl-[88px]',
          showWindowControls ? 'pe-36 sm:pe-40' : 'pe-4 sm:pe-6',
        )}
      >
        <div className='flex min-w-0 items-center gap-2'>
          <button
            type='button'
            className='btn btn-ghost btn-square h-9 min-h-9 w-9 shrink-0'
            title={_('Back to Library')}
            aria-label={_('Back to Library')}
            onClick={() => router.push('/library')}
          >
            <ArrowLeft aria-hidden='true' className='h-4 w-4 rtl:rotate-180' />
          </button>
          <div className='flex min-w-0 items-center gap-2'>
            <BarChart3 aria-hidden='true' className='text-base-content/75 h-4 w-4 shrink-0' />
            <h1 className='truncate text-base font-semibold tracking-tight'>
              {_('Reading Statistics')}
            </h1>
          </div>
        </div>

        <div className='flex shrink-0 items-center gap-2'>
          {hasPin && privacyUnlocked && (
            <button
              type='button'
              aria-pressed={discreetMode}
              title={discreetMode ? _('Show Private Books') : _('Hide Private Books')}
              aria-label={discreetMode ? _('Show Private Books') : _('Hide Private Books')}
              onClick={() => setDiscreetMode((prev) => !prev)}
              className={clsx(
                'btn btn-ghost btn-sm eink-bordered h-9 min-h-9 gap-1.5 px-2.5',
                discreetMode && 'bg-base-200 text-base-content font-medium',
              )}
            >
              {discreetMode ? (
                <EyeOff aria-hidden='true' className='h-4 w-4' />
              ) : (
                <Eye aria-hidden='true' className='h-4 w-4' />
              )}
              <span className='hidden md:inline'>
                {discreetMode ? _('Private Hidden') : _('Hide Private')}
              </span>
            </button>
          )}

          <div
            role='radiogroup'
            aria-label={_('Time Range')}
            className='bg-base-200/80 eink-bordered flex items-center rounded-lg p-0.5'
          >
            {RANGE_OPTIONS.map((option) => {
              const active = range === option.value;
              return (
                <button
                  key={option.value}
                  type='button'
                  role='radio'
                  aria-checked={active}
                  className={clsx(
                    'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/15',
                    active
                      ? 'bg-base-100 text-base-content eink-bordered'
                      : 'text-base-content/65 hover:text-base-content',
                  )}
                  onClick={() => {
                    setRange(option.value);
                    setSelectedDay(null);
                  }}
                >
                  {_(option.labelKey)}
                </button>
              );
            })}
          </div>

          {user && (
            <button
              type='button'
              className='btn btn-ghost btn-square h-9 min-h-9 w-9 shrink-0'
              title={_('Sync Reading Statistics')}
              aria-label={_('Sync Reading Statistics')}
              disabled={syncing}
              onClick={() => void syncWithCloud(true)}
            >
              <RefreshCw
                aria-hidden='true'
                className={clsx('h-4 w-4', syncing && 'animate-spin')}
              />
            </button>
          )}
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

      <div className='flex-1 overflow-y-auto px-4 py-5 sm:px-6'>
        <div className='mx-auto max-w-5xl space-y-5 pb-8'>
          {/* KPI Summary Strip */}
          <section
            aria-label={_('Reading Overview')}
            className='grid grid-cols-2 gap-3 lg:grid-cols-4'
          >
            <article className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4'>
              <div className='text-base-content/65 flex items-center justify-between text-xs font-medium'>
                <span>{_('Total Reading Time')}</span>
                <Clock aria-hidden='true' className='h-4 w-4 opacity-70' />
              </div>
              <div className='mt-2 text-2xl font-semibold tracking-tight tabular-nums'>
                {formatReadingDuration(summary.totalSeconds, _)}
              </div>
              <p className='text-base-content/60 mt-1 text-xs tabular-nums'>
                {_('Avg {{duration}} / active day', {
                  duration: formatReadingDuration(summary.averageDailySeconds, _),
                })}
              </p>
            </article>

            <article className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4'>
              <div className='text-base-content/65 flex items-center justify-between text-xs font-medium'>
                <span>{_('Today')}</span>
                <CalendarDays aria-hidden='true' className='h-4 w-4 opacity-70' />
              </div>
              <div className='mt-2 text-2xl font-semibold tracking-tight tabular-nums'>
                {formatReadingDuration(summary.todaySeconds, _)}
              </div>
              <p className='text-base-content/60 mt-1 text-xs tabular-nums'>
                {_('{{count}} active day(s)', { count: String(summary.activeDays) })}
              </p>
            </article>

            <article className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4'>
              <div className='text-base-content/65 flex items-center justify-between text-xs font-medium'>
                <span>{_('Reading Streak')}</span>
                <Flame aria-hidden='true' className='h-4 w-4 opacity-70' />
              </div>
              <div className='mt-2 text-2xl font-semibold tracking-tight tabular-nums'>
                {_('{{days}}d', { days: String(summary.currentStreak) })}
              </div>
              <p className='text-base-content/60 mt-1 text-xs tabular-nums'>
                {_('Longest streak: {{days}}d', { days: String(summary.longestStreak) })}
              </p>
            </article>

            <article className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4'>
              <div className='text-base-content/65 flex items-center justify-between text-xs font-medium'>
                <span>{_('Books Read')}</span>
                <BookOpen aria-hidden='true' className='h-4 w-4 opacity-70' />
              </div>
              <div className='mt-2 text-2xl font-semibold tracking-tight tabular-nums'>
                {summary.booksReadCount}
              </div>
              <p className='text-base-content/60 mt-1 text-xs tabular-nums'>
                {_('{{turns}} turns · {{sessions}} sessions', {
                  turns: String(summary.totalPageTurns),
                  sessions: String(summary.totalSessions),
                })}
              </p>
            </article>
          </section>

          {/* Daily Reading Goal Card */}
          <section className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4 sm:p-5'>
            <div className='flex flex-wrap items-center justify-between gap-4'>
              <div className='flex min-w-0 items-center gap-4'>
                <div className='relative flex h-16 w-16 shrink-0 items-center justify-center'>
                  <svg className='h-16 w-16 -rotate-90' viewBox='0 0 64 64' aria-hidden='true'>
                    <circle
                      cx='32'
                      cy='32'
                      r={ringRadius}
                      fill='none'
                      stroke='currentColor'
                      strokeWidth='5'
                      className='text-base-200'
                    />
                    {goalProgress.goalMinutes > 0 && (
                      <circle
                        cx='32'
                        cy='32'
                        r={ringRadius}
                        fill='none'
                        stroke='currentColor'
                        strokeWidth='5'
                        strokeLinecap='round'
                        strokeDasharray={ringCircumference}
                        strokeDashoffset={ringDashOffset}
                        className={goalProgress.reached ? 'text-success' : 'text-base-content/80'}
                      />
                    )}
                  </svg>
                  <span className='absolute text-xs font-semibold tabular-nums'>
                    {goalProgress.goalMinutes > 0 ? `${goalProgress.percent}%` : '—'}
                  </span>
                </div>

                <div className='min-w-0'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <Target aria-hidden='true' className='text-base-content/70 h-4 w-4 shrink-0' />
                    <h2 className='text-sm font-semibold'>{_('Daily Reading Goal')}</h2>
                    {goalProgress.reached && (
                      <span className='bg-base-200 text-success eink-bordered inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium'>
                        <CheckCircle2 aria-hidden='true' className='h-3 w-3' />
                        {_('Goal reached!')}
                      </span>
                    )}
                  </div>
                  <p className='text-base-content/70 mt-1 text-xs tabular-nums'>
                    {goalProgress.goalMinutes > 0
                      ? _('Today: {{today}} / {{goal}}', {
                          today: formatReadingDuration(goalProgress.todaySeconds, _),
                          goal: formatReadingDuration(goalProgress.goalSeconds, _),
                        })
                      : _('Set a daily target to build a consistent reading habit.')}
                  </p>
                  {goalProgress.goalMinutes > 0 && (
                    <p className='text-base-content/55 mt-0.5 text-xs tabular-nums'>
                      {_('Goal streak: {{streak}}d · Met {{met}} day(s) in range', {
                        streak: String(goalProgress.goalStreak),
                        met: String(goalProgress.daysMetInRange),
                      })}
                    </p>
                  )}
                </div>
              </div>

              <button
                type='button'
                className='btn btn-ghost btn-sm eink-bordered shrink-0 gap-1.5'
                onClick={() => {
                  setGoalInput(String(dailyGoalMinutes || 30));
                  setEditingGoal((prev) => !prev);
                }}
              >
                <Pencil aria-hidden='true' className='h-3.5 w-3.5' />
                <span>{_('Edit Goal')}</span>
              </button>
            </div>

            {editingGoal && (
              <div className='border-base-200 mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3'>
                <div className='flex flex-wrap items-center gap-1.5'>
                  {[15, 30, 45, 60, 90].map((preset) => (
                    <button
                      key={preset}
                      type='button'
                      className={clsx(
                        'btn btn-xs eink-bordered',
                        dailyGoalMinutes === preset ? 'btn-contrast' : 'btn-ghost',
                      )}
                      onClick={() => handleSaveGoal(preset)}
                    >
                      {_('{{m}}m', { m: String(preset) })}
                    </button>
                  ))}
                  <button
                    type='button'
                    className={clsx(
                      'btn btn-xs eink-bordered',
                      dailyGoalMinutes === 0 ? 'btn-contrast' : 'btn-ghost',
                    )}
                    onClick={() => handleSaveGoal(0)}
                  >
                    {_('Off')}
                  </button>
                </div>

                <form
                  className='flex items-center gap-1.5'
                  onSubmit={(event) => {
                    event.preventDefault();
                    const parsed = Number.parseInt(goalInput, 10);
                    if (Number.isFinite(parsed) && parsed >= 5) {
                      handleSaveGoal(Math.min(MAX_DAILY_GOAL_MINUTES, parsed));
                    }
                  }}
                >
                  <input
                    type='number'
                    min={5}
                    max={MAX_DAILY_GOAL_MINUTES}
                    value={goalInput}
                    aria-label={_('Daily Goal Minutes')}
                    className='input input-bordered input-xs eink-bordered w-20 tabular-nums'
                    onChange={(event) => setGoalInput(event.target.value)}
                  />
                  <span className='text-base-content/60 text-xs'>{_('min/day')}</span>
                  <button type='submit' className='btn btn-contrast btn-xs'>
                    {_('Save')}
                  </button>
                </form>
              </div>
            )}
          </section>

          {/* Daily Reading Trend Chart */}
          <section className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4 sm:p-5'>
            <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
              <div>
                <h2 className='text-sm font-semibold'>{_('Daily Reading Time')}</h2>
                <p className='text-base-content/60 text-xs'>
                  {selectedDay
                    ? `${selectedDay.date} · ${formatReadingDuration(selectedDay.seconds, _)} · ${_('{{turns}} turns', { turns: String(selectedDay.pageTurns) })}`
                    : _('Active reading duration per day')}
                </p>
              </div>
              {summary.averageDailySeconds > 0 && (
                <span className='bg-base-200/80 eink-bordered text-base-content/75 rounded-full px-2.5 py-0.5 text-xs tabular-nums'>
                  {_('Daily avg: {{duration}}', {
                    duration: formatReadingDuration(summary.averageDailySeconds, _),
                  })}
                </span>
              )}
            </div>

            {summary.totalSeconds === 0 && initialized ? (
              <div className='flex flex-col items-center justify-center py-10 text-center'>
                <div className='bg-base-200 eink-bordered mb-3 flex h-11 w-11 items-center justify-center rounded-full'>
                  <BookOpen aria-hidden='true' className='text-base-content/60 h-5 w-5' />
                </div>
                <p className='text-sm font-medium'>{_('No reading activity recorded yet')}</p>
                <p className='text-base-content/60 mt-1 max-w-sm text-xs leading-relaxed'>
                  {_(
                    'Open any book in the reader to start tracking your reading time, daily streaks, and habits automatically.',
                  )}
                </p>
              </div>
            ) : (
              <div>
                <div className='relative h-44 w-full'>
                  {maxDailySeconds > 0 && summary.averageDailySeconds > 0 && (
                    <div
                      aria-hidden='true'
                      className='border-base-content/25 pointer-events-none absolute inset-x-0 border-t border-dashed'
                      style={{
                        bottom: `${Math.min(100, Math.round((summary.averageDailySeconds / maxDailySeconds) * 100))}%`,
                      }}
                    />
                  )}
                  <div className='flex h-full items-end gap-0.5 sm:gap-1'>
                    {summary.dailySeries.map((point) => {
                      const heightPct =
                        maxDailySeconds > 0 && point.seconds > 0
                          ? Math.max(4, Math.round((point.seconds / maxDailySeconds) * 100))
                          : 0;
                      const isSelected = selectedDay?.date === point.date;
                      return (
                        <button
                          key={point.date}
                          type='button'
                          className='group flex h-full min-w-0 flex-1 flex-col justify-end focus-visible:outline-none'
                          title={`${point.date}: ${formatReadingDuration(point.seconds, _)}`}
                          aria-label={`${point.date}: ${formatReadingDuration(point.seconds, _)}`}
                          onMouseEnter={() => setSelectedDay(point)}
                          onFocus={() => setSelectedDay(point)}
                          onClick={() => setSelectedDay(point)}
                        >
                          <span
                            className={clsx(
                              'block w-full rounded-t transition-colors duration-150',
                              point.seconds === 0
                                ? 'bg-base-200/70 h-1'
                                : isSelected
                                  ? 'bg-base-content'
                                  : 'bg-base-content/70 group-hover:bg-base-content',
                            )}
                            style={heightPct > 0 ? { height: `${heightPct}%` } : undefined}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
                {summary.dailySeries.length > 0 && (
                  <div className='text-base-content/55 mt-2 flex items-center justify-between text-[11px] tabular-nums'>
                    <span>{formatShortDateLabel(summary.dailySeries[0]!.date)}</span>
                    {summary.dailySeries.length > 2 && (
                      <span>
                        {formatShortDateLabel(
                          summary.dailySeries[Math.floor(summary.dailySeries.length / 2)]!.date,
                        )}
                      </span>
                    )}
                    <span>
                      {formatShortDateLabel(
                        summary.dailySeries[summary.dailySeries.length - 1]!.date,
                      )}
                    </span>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Heatmap + Time-of-Day Grid */}
          <div className='grid grid-cols-1 gap-4 lg:grid-cols-2'>
            {/* 16-Week Activity Heatmap */}
            <section className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4 sm:p-5'>
              <div className='mb-3 flex items-center justify-between gap-2'>
                <div>
                  <h2 className='text-sm font-semibold'>{_('Reading Activity')}</h2>
                  <p className='text-base-content/60 text-xs'>{_('Last 16 weeks')}</p>
                </div>
                <div className='text-base-content/60 flex items-center gap-1 text-[11px]'>
                  <span>{_('Less')}</span>
                  {([0, 1, 2, 3, 4] as const).map((level) => (
                    <span
                      key={level}
                      aria-hidden='true'
                      className={clsx(
                        'eink-bordered h-2.5 w-2.5 rounded-[2px]',
                        HEATMAP_LEVEL_CLASSES[level],
                      )}
                    />
                  ))}
                  <span>{_('More')}</span>
                </div>
              </div>
              <div className='overflow-x-auto pb-1'>
                <div className='grid min-w-[280px] grid-cols-[repeat(16,minmax(0,1fr))] gap-1'>
                  {heatmapWeeks.map((week, weekIdx) => (
                    <div key={week[0]?.date ?? weekIdx} className='flex flex-col gap-1'>
                      {week.map((day) => (
                        <div
                          key={day.date}
                          title={`${day.date}: ${formatReadingDuration(day.seconds, _)}`}
                          className={clsx(
                            'eink-bordered aspect-square w-full rounded-[3px]',
                            HEATMAP_LEVEL_CLASSES[day.level],
                          )}
                        />
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            </section>

            {/* 24-Hour Distribution */}
            <section className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4 sm:p-5'>
              <div className='mb-3 flex items-center justify-between gap-2'>
                <div>
                  <h2 className='text-sm font-semibold'>{_('Reading Time of Day')}</h2>
                  <p className='text-base-content/60 text-xs'>
                    {summary.peakHour !== null
                      ? _('Peak hour: {{range}}', { range: formatHourRange(summary.peakHour) })
                      : _('Distribution across 24 hours')}
                  </p>
                </div>
                <Sun aria-hidden='true' className='text-base-content/60 h-4 w-4 shrink-0' />
              </div>

              <div className='flex h-24 items-end gap-0.5'>
                {summary.hourlyTotals.map((seconds, hour) => {
                  const pct =
                    maxHourlySeconds > 0 && seconds > 0
                      ? Math.max(8, Math.round((seconds / maxHourlySeconds) * 100))
                      : 0;
                  return (
                    <div
                      key={hour}
                      className='flex h-full min-w-0 flex-1 flex-col justify-end'
                      title={`${formatHourRange(hour)}: ${formatReadingDuration(seconds, _)}`}
                    >
                      <span
                        className={clsx(
                          'block w-full rounded-t',
                          seconds === 0
                            ? 'bg-base-200/70 h-1'
                            : hour === summary.peakHour
                              ? 'bg-base-content'
                              : 'bg-base-content/60',
                        )}
                        style={pct > 0 ? { height: `${pct}%` } : undefined}
                      />
                    </div>
                  );
                })}
              </div>
              <div className='text-base-content/55 mt-1.5 flex items-center justify-between text-[11px] tabular-nums'>
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>23:00</span>
              </div>

              <div className='mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4'>
                {timeOfDayBreakdown.map((seg) => (
                  <div
                    key={seg.key}
                    className='bg-base-200/50 eink-bordered rounded-lg px-2.5 py-1.5'
                  >
                    <div className='text-base-content/65 flex items-center justify-between text-[11px]'>
                      <span>{seg.label}</span>
                      <span className='tabular-nums'>{seg.percent}%</span>
                    </div>
                    <div className='mt-0.5 text-xs font-medium tabular-nums'>
                      {formatReadingDuration(seg.seconds, _)}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Books Reading Breakdown */}
          <section className='bg-base-100 eink-bordered overflow-hidden rounded-xl border border-base-200'>
            <div className='border-base-200 flex items-center justify-between border-b px-4 py-3 sm:px-5'>
              <div>
                <h2 className='text-sm font-semibold'>{_('Books Breakdown')}</h2>
                <p className='text-base-content/60 text-xs'>
                  {_('Ranked by reading duration in selected period')}
                </p>
              </div>
              <span className='text-base-content/60 text-xs tabular-nums'>
                {_('{{count}} book(s)', { count: String(summary.bookRankings.length) })}
              </span>
            </div>

            {summary.bookRankings.length === 0 ? (
              <div className='text-base-content/60 px-4 py-8 text-center text-sm'>
                {_('No books read in this period.')}
              </div>
            ) : (
              <div className='divide-base-200 divide-y'>
                {summary.bookRankings.map((item, idx) => {
                  const widthPct =
                    maxBookSeconds > 0
                      ? Math.max(4, Math.round((item.totalSeconds / maxBookSeconds) * 100))
                      : 0;
                  const canOpen = booksByHash.has(item.bookHash);
                  return (
                    <button
                      key={item.bookHash}
                      type='button'
                      disabled={!canOpen}
                      onClick={() => handleOpenBook(item.bookHash)}
                      className={clsx(
                        'flex w-full items-center gap-3 px-4 py-3 text-start transition-colors duration-150 sm:px-5',
                        canOpen
                          ? 'hover:bg-base-200/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-base-content/15'
                          : 'cursor-default opacity-80',
                      )}
                    >
                      <span className='text-base-content/50 w-5 shrink-0 text-center text-xs font-medium tabular-nums'>
                        {idx + 1}
                      </span>
                      <div className='bg-base-200 eink-bordered flex h-12 w-9 shrink-0 items-center justify-center overflow-hidden rounded'>
                        {item.coverImageUrl ? (
                          <img
                            src={item.coverImageUrl}
                            alt=''
                            className='h-full w-full object-cover'
                          />
                        ) : (
                          <BookOpen aria-hidden='true' className='text-base-content/45 h-4 w-4' />
                        )}
                      </div>
                      <div className='min-w-0 flex-1'>
                        <div className='flex items-center gap-1.5'>
                          <span className='truncate text-sm font-medium'>{item.title}</span>
                          {item.isHidden && (
                            <Lock
                              aria-label={_('Hidden in Privacy Mode')}
                              className='text-base-content/55 h-3.5 w-3.5 shrink-0'
                            />
                          )}
                        </div>
                        {item.author && (
                          <p className='text-base-content/60 truncate text-xs'>{item.author}</p>
                        )}
                        <div className='bg-base-200 mt-1.5 h-1.5 w-full overflow-hidden rounded-full'>
                          <div
                            className='bg-base-content/75 h-full rounded-full'
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                      </div>
                      <div className='shrink-0 text-end'>
                        <div className='text-sm font-semibold tabular-nums'>
                          {formatReadingDuration(item.totalSeconds, _)}
                        </div>
                        <div className='text-base-content/60 text-xs tabular-nums'>
                          {Math.round(item.progress * 100)}% ·{' '}
                          {_('{{sessions}} sessions', { sessions: String(item.sessionsCount) })}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Encrypted Cloud Sync & Storage Usage Card */}
          <section className='bg-base-100 eink-bordered rounded-xl border border-base-200 p-4 sm:p-5'>
            <div className='flex flex-wrap items-start justify-between gap-3'>
              <div className='flex min-w-0 flex-1 items-start gap-2.5'>
                <ShieldCheck
                  aria-hidden='true'
                  className='text-base-content/75 mt-0.5 h-4 w-4 shrink-0'
                />
                <div className='min-w-0 flex-1'>
                  <h2 className='text-sm font-semibold'>
                    {_('End-to-end encrypted reading statistics')}
                  </h2>
                  <p className='text-base-content/65 mt-0.5 text-xs leading-relaxed'>
                    {_(
                      'Reading time, sessions, and book rankings are encrypted on this device before syncing to your server.',
                    )}
                  </p>
                  {user && cloudUsage && (
                    <div className='text-base-content/75 mt-2 flex flex-wrap items-center gap-2 text-xs tabular-nums'>
                      <span className='bg-base-200/80 eink-bordered inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5'>
                        <HardDrive aria-hidden='true' className='h-3.5 w-3.5' />
                        {_('Cloud stats storage: {{size}} ({{count}} records)', {
                          size: formatStorageBytes(cloudUsage.storageBytes),
                          count: String(cloudUsage.recordCount),
                        })}
                      </span>
                    </div>
                  )}
                  {hasPin && !privacyUnlocked && (
                    <p className='text-base-content/55 mt-1.5 text-xs'>
                      {_('Hidden books are excluded while Privacy Mode is locked.')}
                    </p>
                  )}
                  {hasPin && privacyUnlocked && discreetMode && (
                    <p className='text-base-content/55 mt-1.5 text-xs'>
                      {_(
                        'Private books are temporarily hidden on this page for discreet viewing or screenshots.',
                      )}
                    </p>
                  )}
                  {lastSyncError && (
                    <p role='alert' className='text-error mt-1.5 text-xs'>
                      {lastSyncError}
                    </p>
                  )}
                </div>
              </div>

              {user && (syncKeyStatus === 'needs_unlock' || syncKeyStatus === 'needs_setup') && (
                <button
                  type='button'
                  className='btn btn-contrast btn-sm shrink-0'
                  onClick={() => setSyncKeyPromptOpen(true)}
                >
                  {syncKeyStatus === 'needs_unlock' ? _('Unlock') : _('Set Up')}
                </button>
              )}
            </div>

            <div className='border-base-200 mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-3'>
              <div className='flex flex-wrap items-center gap-2'>
                <button
                  type='button'
                  className='btn btn-ghost btn-sm eink-bordered gap-1.5'
                  disabled={!hasAnyStats}
                  onClick={() => handleExport('json')}
                >
                  <Download aria-hidden='true' className='h-3.5 w-3.5' />
                  <span>{_('Export JSON')}</span>
                </button>
                <button
                  type='button'
                  className='btn btn-ghost btn-sm eink-bordered gap-1.5'
                  disabled={!hasAnyStats}
                  onClick={() => handleExport('csv')}
                >
                  <Download aria-hidden='true' className='h-3.5 w-3.5' />
                  <span>{_('Export CSV')}</span>
                </button>
              </div>

              {!confirmClearOpen ? (
                <button
                  type='button'
                  className='btn btn-ghost btn-sm text-error eink-bordered gap-1.5'
                  disabled={!hasAnyStats && !(cloudUsage && cloudUsage.recordCount > 0)}
                  onClick={() => setConfirmClearOpen(true)}
                >
                  <Trash2 aria-hidden='true' className='h-3.5 w-3.5' />
                  <span>{_('Clear Data')}</span>
                </button>
              ) : (
                <div className='flex flex-wrap items-center gap-2'>
                  <span className='text-error text-xs'>
                    {_('Clear all local and cloud reading statistics?')}
                  </span>
                  <button
                    type='button'
                    className='btn btn-ghost btn-sm'
                    disabled={clearingStats}
                    onClick={() => setConfirmClearOpen(false)}
                  >
                    {_('Cancel')}
                  </button>
                  <button
                    type='button'
                    className='btn btn-error btn-sm'
                    disabled={clearingStats}
                    onClick={() => void handleConfirmClearStats()}
                  >
                    {clearingStats ? _('Clearing...') : _('Confirm Clear')}
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>

      <Toast />
    </main>
  );
}
