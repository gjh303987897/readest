import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AuthPage from '@/app/auth/page';
import UpdateEmailPage from '@/app/auth/update/page';

const fixture = vi.hoisted(() => ({ updateUser: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: fixture.push, back: vi.fn() }) }));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    login: vi.fn(),
    user: { email: 'old@example.com' },
  }),
}));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {}, appService: {} }) }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: vi.fn() }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: () => ({}) }));
vi.mock('@/store/trafficLightStore', () => ({ useTrafficLightStore: () => ({}) }));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({ settings: {}, setSettings: vi.fn(), saveSettings: vi.fn() }),
}));
vi.mock('@/components/WindowButtons', () => ({ default: () => null }));
vi.mock('@/app/auth/components/BackendEndpointForm', () => ({ BackendEndpointForm: () => null }));
vi.mock('@/utils/supabase', () => ({
  supabase: {
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
      updateUser: fixture.updateUser,
    },
  },
}));
vi.mock('@supabase/auth-ui-react', () => ({
  Auth: ({ showLinks, view }: { showLinks?: boolean; view?: string }) => (
    <div data-testid='auth' data-links={String(showLinks)} data-view={view} />
  ),
}));

beforeEach(() => {
  localStorage.clear();
  delete window.__READEST_RUNTIME_CONFIG;
  fixture.updateUser.mockReset().mockResolvedValue({ error: null });
});
afterEach(cleanup);

it('hides signup for an admin-managed backend while keeping password recovery reachable', async () => {
  window.__READEST_RUNTIME_CONFIG = { signupEnabled: false };
  render(<AuthPage />);
  await waitFor(() => expect(screen.getByTestId('auth').getAttribute('data-links')).toBe('false'));
  fireEvent.click(screen.getByRole('button', { name: 'Forgot your password?' }));
  expect(screen.getByTestId('auth').getAttribute('data-view')).toBe('forgotten_password');
  fireEvent.click(screen.getByRole('button', { name: 'Already have an account? Sign in' }));
  expect(screen.getByTestId('auth').getAttribute('data-view')).toBe('sign_in');
});

it('preserves the signup links for servers that do not advertise a signup restriction', async () => {
  render(<AuthPage />);
  await waitFor(() => expect(screen.getByTestId('auth').getAttribute('data-links')).toBe('true'));
});

it.each([
  false,
  true,
])('describes the actual email change policy (confirmation=%s)', async (confirmation) => {
  window.__READEST_RUNTIME_CONFIG = { emailChangeRequiresConfirmation: confirmation };
  render(<UpdateEmailPage />);
  fireEvent.change(screen.getByLabelText('New Email'), { target: { value: 'new@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Update email' }));
  expect(
    await screen.findByText(
      confirmation
        ? 'Confirmation email sent! Please check your old and new email addresses to confirm the change.'
        : 'Email updated successfully.',
    ),
  ).toBeTruthy();
});
