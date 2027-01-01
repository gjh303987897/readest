import type { Book, BookConfig, BookDataRecord, BookNote } from '@/types/book';
import { getAPIBaseUrl } from '@/services/environment';
import { getAccessToken } from '@/utils/access';
import { fetchWithTimeout, getResponseError } from '@/utils/fetch';
import { getStoredBackendConnection } from '@/services/backendEndpoint';
import { getRuntimeConfig } from '@/services/runtimeConfig';
import { isBookHiddenInPrivacy } from '@/services/vaultLocal';
import {
  decryptSyncResult,
  isSyncKeyPendingUnlock,
  prepareSyncPayloadForPush,
  resolveCloudKeyForBook,
} from '@/services/vaultSync';

const getSyncEndpoint = () => getAPIBaseUrl() + '/sync';

export type SyncType = 'books' | 'configs' | 'notes';
export type SyncOp = 'push' | 'pull' | 'both';

interface BookRecord extends BookDataRecord, Book {}
interface BookConfigRecord extends BookDataRecord, BookConfig {}
interface BookNoteRecord extends BookDataRecord, BookNote {}
export interface SyncResult {
  books: BookRecord[] | null;
  configs: BookConfigRecord[] | null;
  notes: BookNoteRecord[] | null;
}

export type SyncRecord = BookRecord | BookConfigRecord | BookNoteRecord;

export interface SyncData {
  books?: Partial<BookRecord>[];
  configs?: Partial<BookConfigRecord>[];
  notes?: Partial<BookNoteRecord>[];
}

export class SyncClient {
  /**
   * Pull incremental changes since a given timestamp (in ms).
   * Returns updated or deleted records since that time.
   */
  async pullChanges(
    since: number,
    type?: SyncType,
    book?: string,
    metaHash?: string,
    limit?: number,
  ): Promise<SyncResult> {
    const token = await getAccessToken();
    if (!token) throw new Error('Not authenticated');

    let queryBook = book ?? '';
    let queryMetaHash = metaHash ?? '';
    if (book) {
      const resolvedKey = await resolveCloudKeyForBook(book);
      if (resolvedKey) {
        queryBook = resolvedKey.cloudId;
        queryMetaHash = '';
      } else if (isBookHiddenInPrivacy(book) || isSyncKeyPendingUnlock()) {
        return { books: [], configs: [], notes: [] };
      }
    }

    const limitParam = limit && limit > 0 ? `&limit=${encodeURIComponent(limit)}` : '';
    const url = `${getSyncEndpoint()}?since=${encodeURIComponent(since)}&type=${type ?? ''}&book=${encodeURIComponent(queryBook)}&meta_hash=${encodeURIComponent(queryMetaHash)}${limitParam}`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      15000,
    );

    if (!res.ok) {
      throw await getResponseError(res);
    }

    const rawResult = (await res.json()) as SyncResult;
    return decryptSyncResult(rawResult);
  }

  /**
   * Push local changes to the server.
   * Uses last-writer-wins logic as implemented on the server side.
   */
  async pushChanges(payload: SyncData): Promise<SyncResult> {
    const token = await getAccessToken();
    if (!token) throw new Error('Not authenticated');

    const preparedPayload = await prepareSyncPayloadForPush(payload);
    const stored = getStoredBackendConnection();
    const runtime = getRuntimeConfig();
    const maxRecords = stored?.syncMaxRecords ?? runtime?.syncMaxRecords ?? 1000;
    const maxBytes = stored?.syncMaxBodyBytes ?? runtime?.syncMaxBodyBytes ?? 2 * 1024 * 1024;
    const encoder = new TextEncoder();
    const result: SyncResult = { books: [], configs: [], notes: [] };
    for (const type of ['books', 'configs', 'notes'] as const) {
      const prefix = `{"${type}":[`;
      const overhead = encoder.encode(prefix + ']}').length;
      let records: string[] = [];
      let bytes = overhead;
      const flush = async () => {
        if (!records.length) return;
        const response = await this.pushBatch(prefix + records.join(',') + ']}', token);
        const decrypted = await decryptSyncResult(response);
        result.books!.push(...(decrypted.books ?? []));
        result.configs!.push(...(decrypted.configs ?? []));
        result.notes!.push(...(decrypted.notes ?? []));
        records = [];
        bytes = overhead;
      };
      for (const record of preparedPayload[type] ?? []) {
        const json = JSON.stringify(record);
        const size = encoder.encode(json).length;
        if (overhead + size > maxBytes)
          throw new Error('A sync record exceeds the server request size limit');
        if (records.length >= maxRecords || bytes + size + (records.length ? 1 : 0) > maxBytes) {
          await flush();
        }
        bytes += size + (records.length ? 1 : 0);
        records.push(json);
      }
      await flush();
    }
    return result;
  }

  private async pushBatch(body: string, token: string): Promise<SyncResult> {
    const res = await fetchWithTimeout(
      getSyncEndpoint(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body,
      },
      15000,
    );

    if (!res.ok) {
      throw await getResponseError(res);
    }

    return res.json();
  }
}
