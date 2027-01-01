import { getRuntimeConfig } from '@/services/runtimeConfig';
import type { ReadestRuntimeConfig } from '@/services/runtimeConfig';

export const BACKEND_CONNECTION_STORAGE_KEY = 'readest:backend-connection';

export interface BackendConnection extends ReadestRuntimeConfig {
  endpoint: string;
  supabaseUrl: string;
  supabaseAnonKey: string;
  apiBaseUrl: string;
}

export type BackendEndpointErrorCode =
  | 'invalidUrl'
  | 'invalidProtocol'
  | 'connectionFailed'
  | 'invalidConfiguration';

export class BackendEndpointError extends Error {
  constructor(
    public readonly code: BackendEndpointErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'BackendEndpointError';
  }
}

const isBackendConnection = (value: unknown): value is BackendConnection => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<BackendConnection>;
  return (
    typeof candidate.endpoint === 'string' &&
    typeof candidate.supabaseUrl === 'string' &&
    typeof candidate.supabaseAnonKey === 'string' &&
    typeof candidate.apiBaseUrl === 'string'
  );
};

export const normalizeBackendEndpoint = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BackendEndpointError('invalidUrl', 'Invalid server endpoint URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BackendEndpointError('invalidProtocol', 'Endpoint must use HTTP or HTTPS');
  }
  return url.origin;
};

export const getStoredBackendConnection = (): BackendConnection | null => {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(BACKEND_CONNECTION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isBackendConnection(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const getConfiguredBackendEndpoint = (): string => {
  const stored = getStoredBackendConnection();
  if (stored?.endpoint) return stored.endpoint;

  const runtime = getRuntimeConfig();
  if (runtime?.supabaseUrl && runtime?.supabaseAnonKey) {
    return runtime.apiBaseUrl || (typeof window !== 'undefined' ? window.location.origin : '');
  }

  if (process.env['NEXT_PUBLIC_SUPABASE_URL'] && process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY']) {
    return process.env['NEXT_PUBLIC_API_BASE_URL'] || process.env['NEXT_PUBLIC_SUPABASE_URL'];
  }

  return '';
};

export const isAdminUser = (
  user?: { app_metadata?: Record<string, unknown> | null } | null,
): boolean => user?.app_metadata?.['is_admin'] === true;

export const getAdminConsoleUrl = (endpoint?: string | null): string | null => {
  const candidate = endpoint ?? getConfiguredBackendEndpoint();
  if (!candidate) return null;
  try {
    return `${normalizeBackendEndpoint(candidate)}/admin/`;
  } catch {
    return null;
  }
};

const persistBackendConnection = (connection: BackendConnection) => {
  localStorage.setItem(BACKEND_CONNECTION_STORAGE_KEY, JSON.stringify(connection));
};

export const connectBackendEndpoint = async (
  value: string,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<BackendConnection> => {
  const endpoint = normalizeBackendEndpoint(value);
  const response = await fetcher(`${endpoint}/runtime-config.js?format=json`, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new BackendEndpointError(
      'connectionFailed',
      `Unable to connect to endpoint (${response.status})`,
      response.status,
    );
  }

  const config = (await response.json()) as ReadestRuntimeConfig;
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    throw new BackendEndpointError(
      'invalidConfiguration',
      'Endpoint returned invalid runtime configuration',
    );
  }

  const connection: BackendConnection = {
    endpoint,
    supabaseUrl: normalizeBackendEndpoint(config.supabaseUrl),
    supabaseAnonKey: config.supabaseAnonKey,
    apiBaseUrl: normalizeBackendEndpoint(config.apiBaseUrl || endpoint),
  };
  if (typeof config.objectStorageType === 'string') {
    // Older tiny servers advertised their physical storage instead of the key naming strategy.
    connection.objectStorageType =
      config.objectStorageType === 'local' ? 'r2' : config.objectStorageType;
  }
  for (const key of ['storageFixedQuota', 'syncMaxRecords', 'syncMaxBodyBytes'] as const) {
    const value = config[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
      connection[key] = value;
  }
  for (const key of [
    'signupEnabled',
    'emailChangeRequiresConfirmation',
    'requireEncryptedSync',
  ] as const) {
    if (typeof config[key] === 'boolean') connection[key] = config[key];
  }
  persistBackendConnection(connection);
  return connection;
};
