import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  token: null as string | null,
  user: null as { id: string; email: string; app_metadata?: Record<string, unknown> } | null,
  logout: vi.fn(async () => {}),
  refresh: vi.fn(async () => {}),
  push: vi.fn(),
  setSettingsDialogOpen: vi.fn(),
  connectBackendEndpoint: vi.fn(),
  applyBackendConnection: vi.fn(),
  updateUser: vi.fn(),
  openExternalUrl: vi.fn(),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    token: h.token,
    user: h.user,
    logout: h.logout,
    refresh: h.refresh,
    login: vi.fn(),
  }),
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: h.push, back: vi.fn() }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, params?: Record<string, string>) =>
    params ? key.replace(/\{\{(\w+)\}\}/g, (_, k) => params[k] ?? '') : key,
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: (
    selector: (s: { setSettingsDialogOpen: typeof h.setSettingsDialogOpen }) => unknown,
  ) => selector({ setSettingsDialogOpen: h.setSettingsDialogOpen }),
}));

vi.mock('@/utils/open', () => ({
  openExternalUrl: (...args: unknown[]) => h.openExternalUrl(...args),
}));

vi.mock('@/utils/supabase', () => ({
  applyBackendConnection: h.applyBackendConnection,
  supabase: {
    auth: {
      updateUser: h.updateUser,
    },
  },
}));

vi.mock('@/services/backendEndpoint', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/backendEndpoint')>();
  return {
    ...actual,
    connectBackendEndpoint: (...args: unknown[]) => h.connectBackendEndpoint(...args),
  };
});

import AccountSection, { formatStorageBytes } from '@/components/settings/AccountSection';
import { BACKEND_CONNECTION_STORAGE_KEY } from '@/services/backendEndpoint';
import { generateVaultKey } from '@/services/vaultCrypto';
import { useSyncKeyStore } from '@/store/syncKeyStore';

const makeJwt = (claims: Record<string, unknown>) =>
  `${btoa(JSON.stringify({ alg: 'HS256' }))}.${btoa(JSON.stringify(claims))}.sig`;

beforeEach(() => {
  localStorage.clear();
  h.token = null;
  h.user = null;
  h.logout.mockClear();
  h.refresh.mockClear();
  h.push.mockClear();
  h.setSettingsDialogOpen.mockClear();
  h.connectBackendEndpoint.mockReset();
  h.applyBackendConnection.mockReset();
  h.updateUser.mockReset().mockResolvedValue({ error: null });
  h.openExternalUrl.mockReset();
  useSyncKeyStore.setState(useSyncKeyStore.getInitialState());
});

afterEach(cleanup);

describe('AccountSection', () => {
  it('formats storage sizes cleanly', () => {
    expect(formatStorageBytes(0)).toBe('0 B');
    expect(formatStorageBytes(512 * 1024 * 1024)).toBe('512 MB');
    expect(formatStorageBytes(1024 ** 3)).toBe('1 GB');
  });

  it('shows sign-in prompt when logged out and unconfigured server state', () => {
    render(<AccountSection />);
    expect(screen.getByText('Sign in to sync your library')).toBeTruthy();
    expect(screen.getByText('No server configured')).toBeTruthy();
  });

  it('displays account email, storage quota progress, server capabilities, and password change', async () => {
    localStorage.setItem(
      BACKEND_CONNECTION_STORAGE_KEY,
      JSON.stringify({
        endpoint: 'http://127.0.0.1:8080',
        supabaseUrl: 'http://127.0.0.1:8080',
        supabaseAnonKey: 'anon',
        apiBaseUrl: 'http://127.0.0.1:8080',
        storageFixedQuota: 500 * 1024 * 1024,
        signupEnabled: false,
      }),
    );
    h.user = { id: 'u1', email: 'reader@example.com' };
    h.token = makeJwt({
      plan: 'free',
      storage_usage_bytes: 100 * 1024 * 1024,
      storage_purchased_bytes: 0,
    });

    render(<AccountSection />);

    expect(screen.getByText('reader@example.com')).toBeTruthy();
    expect(screen.getByText('100 MB / 500 MB')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('20');
    expect(screen.getByText('Admin-managed accounts')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Admin Console/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Change Password/i }));
    fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'newpass123' } });
    fireEvent.change(screen.getByLabelText('Confirm Password'), {
      target: { value: 'newpass123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(h.updateUser).toHaveBeenCalledWith({ password: 'newpass123' }));
    expect(await screen.findByText('Password updated successfully.')).toBeTruthy();
  });

  it('shows Admin badge and opens Admin Console for administrator accounts', () => {
    localStorage.setItem(
      BACKEND_CONNECTION_STORAGE_KEY,
      JSON.stringify({
        endpoint: 'http://127.0.0.1:8080',
        supabaseUrl: 'http://127.0.0.1:8080',
        supabaseAnonKey: 'anon',
        apiBaseUrl: 'http://127.0.0.1:8080',
      }),
    );
    h.user = {
      id: 'admin-1',
      email: 'admin@readest.local',
      app_metadata: { is_admin: true },
    };

    render(<AccountSection />);

    expect(screen.getByText('Admin')).toBeTruthy();
    const consoleButton = screen.getByRole('button', { name: /Admin Console/i });
    fireEvent.click(consoleButton);
    expect(h.openExternalUrl).toHaveBeenCalledWith('http://127.0.0.1:8080/admin/');
  });

  it('displays Cloud Encryption status, server-enforced badge, recovery key reveal, and unified PIN form', () => {
    localStorage.setItem(
      BACKEND_CONNECTION_STORAGE_KEY,
      JSON.stringify({
        endpoint: 'http://127.0.0.1:8080',
        supabaseUrl: 'http://127.0.0.1:8080',
        supabaseAnonKey: 'anon',
        apiBaseUrl: 'http://127.0.0.1:8080',
        requireEncryptedSync: true,
      }),
    );
    h.user = { id: 'u-enc', email: 'enc@example.com' };
    useSyncKeyStore.setState({
      userId: 'u-enc',
      status: 'unlocked',
      syncKey: generateVaultKey(),
      masterKey: generateVaultKey(),
    });

    render(<AccountSection />);

    expect(screen.getByText('Cloud Encryption')).toBeTruthy();
    expect(screen.getByText('End-to-end cloud encryption active')).toBeTruthy();
    expect(screen.getByText('Server enforced')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
    expect(screen.getByRole('button', { name: 'Hide' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Change Security PIN/i }));
    expect(screen.getByLabelText('Current PIN')).toBeTruthy();
    expect(screen.getByLabelText('New PIN')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Encrypt Now' })).toBeTruthy();
  });
});
