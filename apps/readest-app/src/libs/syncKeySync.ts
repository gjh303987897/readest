import { getAPIBaseUrl } from '@/services/environment';
import { isEncryptedPrivacyEnvelope } from '@/services/privacyService';
import type { SyncKeyCloudRecord } from '@/services/syncKeyService';
import { getAccessToken } from '@/utils/access';
import { fetchWithTimeout, getResponseError } from '@/utils/fetch';

const getSyncKeyEndpoint = () => `${getAPIBaseUrl()}/sync-key`;

const parseRecord = (value: unknown): SyncKeyCloudRecord | null => {
  if (value === null) return null;
  if (!value || typeof value !== 'object') throw new Error('Invalid sync key response');
  const record = value as Partial<SyncKeyCloudRecord>;
  if (
    typeof record.updatedAt !== 'number' ||
    !Number.isFinite(record.updatedAt) ||
    record.updatedAt <= 0 ||
    (record.envelope !== null && !isEncryptedPrivacyEnvelope(record.envelope))
  ) {
    throw new Error('Invalid sync key response');
  }
  return { envelope: record.envelope ?? null, updatedAt: record.updatedAt };
};

const request = async (method: 'GET' | 'PUT', record?: SyncKeyCloudRecord) => {
  const token = await getAccessToken();
  if (!token) throw new Error('Not authenticated');
  const response = await fetchWithTimeout(
    getSyncKeyEndpoint(),
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(record ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(record ? { body: JSON.stringify(record) } : {}),
    },
    15_000,
  );
  if (!response.ok) throw await getResponseError(response);
  const body = (await response.json()) as { record?: unknown };
  return parseRecord(body.record ?? null);
};

export const pullSyncKey = () => request('GET');
export const pushSyncKey = (record: SyncKeyCloudRecord) => request('PUT', record);
