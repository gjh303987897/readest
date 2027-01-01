export type ReadingStatsRange = '7d' | '30d' | '90d' | 'all';

export interface ReadingStatBucket {
  id: string;
  deviceId: string;
  bookHash: string;
  date: string; // YYYY-MM-DD (local date)
  durationSeconds: number;
  sessionsCount: number;
  pageTurns: number;
  progressStart: number; // 0..1
  progressEnd: number; // 0..1
  hourlySeconds: Record<string, number>; // "0".."23" -> seconds
  bookTitle?: string;
  bookAuthor?: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
}

export interface ReadingStatsUsage {
  recordCount: number;
  storageBytes: number;
}

export interface EncryptedReadingStatWire {
  id: string;
  encryptedPayload: string;
  payloadBytes?: number;
  createdAt: number | string;
  updatedAt: number | string;
  deletedAt?: number | string | null;
  syncedAt?: string;
}

export interface DailyReadingPoint {
  date: string;
  seconds: number;
  sessions: number;
  pageTurns: number;
}

export interface HeatmapDayPoint {
  date: string;
  seconds: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface BookReadingRanking {
  bookHash: string;
  title: string;
  author: string;
  coverImageUrl?: string | null;
  totalSeconds: number;
  sessionsCount: number;
  pageTurns: number;
  progress: number;
  lastReadDate: string;
  isHidden: boolean;
}

export interface ReadingStatsSummary {
  totalSeconds: number;
  todaySeconds: number;
  averageDailySeconds: number;
  activeDays: number;
  totalSessions: number;
  totalPageTurns: number;
  booksReadCount: number;
  finishedBooksCount: number;
  currentStreak: number;
  longestStreak: number;
  dailySeries: DailyReadingPoint[];
  heatmapDays: HeatmapDayPoint[];
  hourlyTotals: number[]; // length 24
  peakHour: number | null;
  bookRankings: BookReadingRanking[];
}
