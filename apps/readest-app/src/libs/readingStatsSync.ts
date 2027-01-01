import { getAPIBaseUrl } from '@/services/environment';
import type { EncryptedReadingStatWire, ReadingStatsUsage } from '@/types/readingStats';
import { getAccessToken } from '@/utils/access';
import { fetchWithAuth } from '@/utils/fetch';

export interface ReadingStatsSyncResponse {
  records: EncryptedReadingStatWire[];
  usage: ReadingStatsUsage;
}

const isValidUsage = (value: unknown): value is ReadingStatsUsage => {
  if (!value || typeof value !== 'object') return false;
  const u = value as Partial<ReadingStatsUsage>;
  return (
    typeof u.recordCount === 'number' &&
    Number.isFinite(u.recordCount) &&
    typeof u.storageBytes === 'number' &&
    Number.isFinite(u.storageBytes)
  );
};

export const pullReadingStats = async (
  since = 0,
  limit = 500,
): Promise<ReadingStatsSyncResponse | null> => {
  const token = await getAccessToken();
  if (!token) return null;

  const params = new URLSearchParams();
  if (since > 0) params.set('since', String(Math.floor(since)));
  if (limit > 0) params.set('limit', String(limit));
  const query = params.toString();
  const url = `${getAPIBaseUrl()}/reading-stats${query ? `?${query}` : ''}`;

  const response = await fetchWithAuth(url, { method: 'GET' });
  if (!response.ok) {
    throw new Error(`Failed to pull reading stats (${response.status})`);
  }
  const data = (await response.json()) as {
    records?: EncryptedReadingStatWire[];
    usage?: ReadingStatsUsage;
  };
  return {
    records: Array.isArray(data.records) ? data.records : [],
    usage: isValidUsage(data.usage) ? data.usage : { recordCount: 0, storageBytes: 0 },
  };
};

export const pushReadingStats = async (
  records: EncryptedReadingStatWire[],
): Promise<ReadingStatsSyncResponse | null> => {
  const token = await getAccessToken();
  if (!token) return null;

  const response = await fetchWithAuth(`${getAPIBaseUrl()}/reading-stats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ records }),
  });
  if (!response.ok) {
    throw new Error(`Failed to push reading stats (${response.status})`);
  }
  const data = (await response.json()) as {
    records?: EncryptedReadingStatWire[];
    usage?: ReadingStatsUsage;
  };
  return {
    records: Array.isArray(data.records) ? data.records : [],
    usage: isValidUsage(data.usage) ? data.usage : { recordCount: 0, storageBytes: 0 },
  };
};

export const fetchReadingStatsUsage = async (): Promise<ReadingStatsUsage | null> => {
  const token = await getAccessToken();
  if (!token) return null;

  const response = await fetchWithAuth(`${getAPIBaseUrl()}/reading-stats/usage`, {
    method: 'GET',
  });
  if (!response.ok) {
    throw new Error(`Failed to load reading stats usage (${response.status})`);
  }
  const data = (await response.json()) as { usage?: ReadingStatsUsage };
  return isValidUsage(data.usage) ? data.usage : { recordCount: 0, storageBytes: 0 };
};

export const purgeCloudReadingStats = async (): Promise<ReadingStatsUsage | null> => {
  const token = await getAccessToken();
  if (!token) return null;

  const response = await fetchWithAuth(`${getAPIBaseUrl()}/reading-stats`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    throw new Error(`Failed to clear reading stats (${response.status})`);
  }
  const data = (await response.json()) as { usage?: ReadingStatsUsage };
  return isValidUsage(data.usage) ? data.usage : { recordCount: 0, storageBytes: 0 };
};
