import { getAccessToken } from './access';

export class APIError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'APIError';
  }
}

export const getResponseError = async (response: Response): Promise<APIError> => {
  const body = await response.json().catch(() => null);
  const detail = [body?.error, body?.message, body?.msg].find(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  const message =
    response.status === 401
      ? `Not authenticated${detail && detail !== 'Not authenticated' ? `: ${detail}` : ''}`
      : detail ||
        `Request failed (${response.status}${response.statusText ? ` ${response.statusText}` : ''})`;
  return new APIError(message, response.status, body?.error_code);
};

export const fetchWithTimeout = (url: string, options: RequestInit = {}, timeout = 10000) => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort('Request timed out'), timeout);

  return fetch(url, {
    ...options,
    signal: controller.signal,
  }).finally(() => clearTimeout(id));
};

export const fetchWithAuth = async (url: string, options: RequestInit) => {
  const token = await getAccessToken();
  if (!token) {
    throw new Error('Not authenticated');
  }
  const headers = {
    ...options.headers,
    Authorization: `Bearer ${token}`,
  };

  const response = await fetch(url, { ...options, headers });

  if (!response.ok) {
    throw await getResponseError(response);
  }

  return response;
};
