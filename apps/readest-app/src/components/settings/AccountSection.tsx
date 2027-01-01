import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  Mail,
  RefreshCw,
  Server,
  ShieldCheck,
} from 'lucide-react';

import { useAuth } from '@/context/AuthContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  connectBackendEndpoint,
  getAdminConsoleUrl,
  getConfiguredBackendEndpoint,
  getStoredBackendConnection,
  isAdminUser,
} from '@/services/backendEndpoint';
import { isValidPrivacyPin, MAX_PRIVACY_PIN_LENGTH } from '@/services/privacyService';
import { changeUnifiedPin } from '@/services/unifiedPinService';
import { formatMasterRecoveryKey, formatRecoveryKey } from '@/services/vaultCrypto';
import type { PublicMigrationProgress } from '@/services/vaultMigration';
import { usePrivacyStore } from '@/store/privacyStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import { getStoragePlanData } from '@/utils/access';
import { eventDispatcher } from '@/utils/event';
import { navigateToLogin, navigateToUpdateEmail } from '@/utils/nav';
import { openExternalUrl } from '@/utils/open';
import { applyBackendConnection, supabase } from '@/utils/supabase';
import { BoxedList, SettingLabel, SettingsInput, SettingsRow } from './primitives';

export const formatStorageBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const digits = value >= 100 || index === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${Number(value.toFixed(digits))} ${units[index]}`;
};

const AccountSection = () => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { token, user, logout, refresh } = useAuth();
  const setSettingsDialogOpen = useSettingsStore((state) => state.setSettingsDialogOpen);

  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [refreshingServer, setRefreshingServer] = useState(false);
  const [serverRevision, setServerRevision] = useState(0);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState('');

  const {
    status: syncKeyStatus,
    syncKey,
    masterKey: syncMasterKey,
    remoteRecord: syncRemoteRecord,
    initForUser: initSyncKeyForUser,
    setPromptOpen: setSyncKeyPromptOpen,
    revealRecoveryKeyWithPin,
  } = useSyncKeyStore();
  const privacyMasterKey = usePrivacyStore((state) => state.masterKey);
  const [syncPassOpen, setSyncPassOpen] = useState(false);
  const [currentSyncPass, setCurrentSyncPass] = useState('');
  const [nextSyncPass, setNextSyncPass] = useState('');
  const [confirmSyncPass, setConfirmSyncPass] = useState('');
  const [savingSyncPass, setSavingSyncPass] = useState(false);
  const [syncPassError, setSyncPassError] = useState('');
  const [syncPassSuccess, setSyncPassSuccess] = useState('');
  const [showSyncRecoveryKey, setShowSyncRecoveryKey] = useState(false);
  const [revealedRecoveryKey, setRevealedRecoveryKey] = useState('');
  const [revealPinPrompt, setRevealPinPrompt] = useState(false);
  const [revealPinInput, setRevealPinInput] = useState('');
  const [revealPinError, setRevealPinError] = useState('');
  const [revealingRecovery, setRevealingRecovery] = useState(false);
  const [copiedSyncRecovery, setCopiedSyncRecovery] = useState(false);
  const [migratingCloud, setMigratingCloud] = useState(false);
  const [migrationProgress, setMigrationProgress] = useState<PublicMigrationProgress | null>(null);
  const migrationAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      migrationAbortRef.current?.abort();
    };
  }, []);

  const activeMasterKey = syncMasterKey || privacyMasterKey;
  const formattedSyncRecoveryKey = useMemo(() => {
    if (revealedRecoveryKey) return revealedRecoveryKey;
    try {
      if (activeMasterKey) return formatMasterRecoveryKey(activeMasterKey);
      if (syncKey && !syncRemoteRecord?.envelope) return formatRecoveryKey(syncKey);
      return '';
    } catch {
      return '';
    }
  }, [activeMasterKey, revealedRecoveryKey, syncKey, syncRemoteRecord?.envelope]);

  const storage = useMemo(() => {
    if (!token) return null;
    try {
      return getStoragePlanData(token);
    } catch {
      return null;
    }
  }, [token]);

  const usagePercent =
    storage && storage.quota > 0 ? Math.min(100, (storage.usage / storage.quota) * 100) : 0;

  const configuredEndpoint = useMemo(() => {
    void serverRevision;
    return getConfiguredBackendEndpoint();
  }, [serverRevision]);

  const storedConnection = useMemo(() => {
    void serverRevision;
    return getStoredBackendConnection();
  }, [serverRevision]);

  const isAdmin = isAdminUser(user);
  const adminConsoleUrl = useMemo(
    () => getAdminConsoleUrl(configuredEndpoint),
    [configuredEndpoint],
  );

  const avatarInitial = (user?.email?.trim()[0] ?? 'R').toLocaleUpperCase();

  const handleOpenAuth = () => {
    setSettingsDialogOpen(false);
    navigateToLogin(router);
  };

  const handleOpenUpdateEmail = () => {
    setSettingsDialogOpen(false);
    navigateToUpdateEmail(router);
  };

  const handleRefreshQuota = async () => {
    if (refreshingQuota) return;
    setRefreshingQuota(true);
    try {
      await refresh();
    } finally {
      setRefreshingQuota(false);
    }
  };

  const handleRefreshServerConfig = async () => {
    if (!configuredEndpoint || refreshingServer) return;
    setRefreshingServer(true);
    try {
      const previous = getStoredBackendConnection();
      const updated = await connectBackendEndpoint(configuredEndpoint);
      if (
        previous &&
        (previous.supabaseUrl !== updated.supabaseUrl ||
          previous.supabaseAnonKey !== updated.supabaseAnonKey)
      ) {
        applyBackendConnection(updated);
      }
      setServerRevision((value) => value + 1);
      eventDispatcher.dispatch('toast', {
        type: 'info',
        timeout: 2500,
        message: _('Server configuration refreshed'),
      });
    } catch {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        timeout: 3500,
        message: _('Unable to refresh server configuration'),
      });
    } finally {
      setRefreshingServer(false);
    }
  };

  const handleSavePassword = async (event: React.FormEvent) => {
    event.preventDefault();
    setPasswordError('');
    setPasswordSuccess('');
    if (newPassword.length < 8) {
      setPasswordError(_('Password must be at least 8 characters'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(_('Passwords do not match'));
      return;
    }
    setSavingPassword(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      setNewPassword('');
      setConfirmPassword('');
      setShowPassword(false);
      setPasswordSuccess(_('Password updated successfully.'));
    } catch (error) {
      setPasswordError(
        error instanceof Error && error.message ? error.message : _('Failed to update password'),
      );
    } finally {
      setSavingPassword(false);
    }
  };

  const handleSaveSyncPassphrase = async (event: React.FormEvent) => {
    event.preventDefault();
    setSyncPassError('');
    setSyncPassSuccess('');
    if (!isValidPrivacyPin(nextSyncPass)) {
      setSyncPassError(_('PIN must be at least 8 characters'));
      return;
    }
    if (nextSyncPass !== confirmSyncPass) {
      setSyncPassError(_('PINs do not match'));
      return;
    }
    setSavingSyncPass(true);
    try {
      const ok = await changeUnifiedPin(currentSyncPass, nextSyncPass);
      if (!ok) {
        setSyncPassError(_('Incorrect PIN'));
        return;
      }
      setCurrentSyncPass('');
      setNextSyncPass('');
      setConfirmSyncPass('');
      setSyncPassSuccess(_('Security PIN updated.'));
    } catch {
      setSyncPassError(_('Failed to update security PIN'));
    } finally {
      setSavingSyncPass(false);
    }
  };

  const handleToggleRevealRecoveryKey = () => {
    if (showSyncRecoveryKey) {
      setShowSyncRecoveryKey(false);
      setRevealPinPrompt(false);
      setRevealPinInput('');
      setRevealPinError('');
      return;
    }
    if (formattedSyncRecoveryKey) {
      setShowSyncRecoveryKey(true);
      return;
    }
    setRevealPinPrompt((prev) => !prev);
    setRevealPinError('');
  };

  const handleUnlockRecoveryKey = async (event: React.FormEvent) => {
    event.preventDefault();
    if (revealingRecovery) return;
    setRevealPinError('');
    setRevealingRecovery(true);
    try {
      const key = await revealRecoveryKeyWithPin(revealPinInput);
      if (!key) {
        setRevealPinError(_('Incorrect PIN'));
        return;
      }
      setRevealedRecoveryKey(key);
      setShowSyncRecoveryKey(true);
      setRevealPinPrompt(false);
      setRevealPinInput('');
    } finally {
      setRevealingRecovery(false);
    }
  };

  const handleCopySyncRecoveryKey = async () => {
    if (!formattedSyncRecoveryKey) return;
    try {
      await navigator.clipboard.writeText(formattedSyncRecoveryKey);
      setCopiedSyncRecovery(true);
      setTimeout(() => setCopiedSyncRecovery(false), 2000);
    } catch {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: _('Unable to copy recovery key'),
      });
    }
  };

  const handleMigrateExistingCloudBooks = async () => {
    if (migratingCloud || !syncKey) return;
    const controller = new AbortController();
    migrationAbortRef.current = controller;
    setMigratingCloud(true);
    setMigrationProgress({ completed: 0, total: 0, migrated: 0, failed: 0 });
    try {
      const [{ default: envConfig }, { migrateAllPublicBooksToEncryptedSync }] = await Promise.all([
        import('@/services/environment'),
        import('@/services/vaultMigration'),
      ]);
      const appService = await envConfig.getAppService().catch(() => null);
      const { migrated, failed, total, cancelled } = await migrateAllPublicBooksToEncryptedSync(
        appService,
        {
          signal: controller.signal,
          onProgress: (progress) => setMigrationProgress(progress),
        },
      );
      eventDispatcher.dispatch('toast', {
        type: failed > 0 ? 'error' : 'info',
        timeout: 3500,
        message: cancelled
          ? _('Cancelled after encrypting {{migrated}} of {{total}} book(s)', {
              migrated: String(migrated),
              total: String(total),
            })
          : failed > 0
            ? _('Encrypted {{migrated}} book(s); {{failed}} failed', {
                migrated: String(migrated),
                failed: String(failed),
              })
            : _('Encrypted {{migrated}} book(s) on server', { migrated: String(migrated) }),
      });
    } catch {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: _('Failed to encrypt existing cloud books'),
      });
    } finally {
      migrationAbortRef.current = null;
      setMigratingCloud(false);
      setMigrationProgress(null);
    }
  };

  const handleCancelCloudMigration = () => {
    migrationAbortRef.current?.abort();
  };

  return (
    <div className='space-y-6'>
      <BoxedList title={_('Account')} data-setting-id='settings.general.account'>
        {user ? (
          <>
            <div className='flex min-h-16 items-center justify-between gap-3 px-4 py-3'>
              <div className='flex min-w-0 items-center gap-3'>
                <span
                  aria-hidden='true'
                  className='eink-bordered bg-base-200 text-base-content flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold'
                >
                  {avatarInitial}
                </span>
                <div className='min-w-0'>
                  <div className='flex min-w-0 items-center gap-2'>
                    <div className='truncate font-medium' title={user.email ?? ''}>
                      {user.email || _('Signed in')}
                    </div>
                    {isAdmin && (
                      <span className='eink-bordered bg-base-200 text-base-content/75 shrink-0 rounded-full px-2 py-0.5 text-[0.75em] font-medium'>
                        {_('Admin')}
                      </span>
                    )}
                  </div>
                  <div className='text-base-content/65 truncate text-[0.85em]'>
                    {configuredEndpoint || _('Connected account')}
                  </div>
                </div>
              </div>
              <button
                type='button'
                className='btn btn-ghost btn-sm shrink-0 gap-1.5'
                onClick={() => void logout()}
              >
                <LogOut aria-hidden='true' className='h-4 w-4' />
                <span>{_('Log Out')}</span>
              </button>
            </div>

            {storage && (
              <div className='px-4 py-3'>
                <div className='flex items-center justify-between gap-2'>
                  <div className='flex min-w-0 items-center gap-2'>
                    <HardDrive
                      aria-hidden='true'
                      className='text-base-content/70 h-4 w-4 shrink-0'
                    />
                    <SettingLabel>{_('Cloud Storage')}</SettingLabel>
                  </div>
                  <div className='flex items-center gap-2'>
                    <span className='text-base-content/75 text-[0.85em] tabular-nums'>
                      {formatStorageBytes(storage.usage)} / {formatStorageBytes(storage.quota)}
                    </span>
                    <button
                      type='button'
                      className='btn btn-ghost btn-circle h-7 min-h-7 w-7 p-0'
                      title={_('Refresh storage usage')}
                      aria-label={_('Refresh storage usage')}
                      disabled={refreshingQuota}
                      onClick={() => void handleRefreshQuota()}
                    >
                      <RefreshCw
                        aria-hidden='true'
                        className={clsx('h-3.5 w-3.5', refreshingQuota && 'animate-spin')}
                      />
                    </button>
                  </div>
                </div>
                <div
                  className='eink-bordered bg-base-200 mt-2.5 h-2 w-full overflow-hidden rounded-full'
                  role='progressbar'
                  aria-label={_('Cloud Storage')}
                  aria-valuenow={Math.round(usagePercent)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={clsx(
                      'h-full rounded-full transition-colors duration-150',
                      usagePercent >= 95
                        ? 'bg-error'
                        : usagePercent >= 80
                          ? 'bg-warning'
                          : 'bg-base-content/75',
                    )}
                    style={{ width: `${Math.max(usagePercent, storage.usage > 0 ? 2 : 0)}%` }}
                  />
                </div>
                <div className='mt-1.5 flex items-center justify-between text-[0.85em]'>
                  <span
                    className={clsx(
                      usagePercent >= 90 ? 'text-error font-medium' : 'text-base-content/65',
                    )}
                  >
                    {usagePercent >= 90
                      ? _('Cloud storage is almost full.')
                      : _('Books and covers backed up to your server')}
                  </span>
                  <span className='text-base-content/65 tabular-nums'>
                    {Math.round(usagePercent)}%
                  </span>
                </div>
              </div>
            )}

            {isAdmin && adminConsoleUrl && (
              <button
                type='button'
                onClick={() => openExternalUrl(adminConsoleUrl)}
                className='hover:bg-base-200/60 flex min-h-14 w-full items-center justify-between gap-3 px-4 py-2.5 text-start transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-base-content/15'
              >
                <span className='flex min-w-0 items-center gap-2.5'>
                  <ShieldCheck
                    aria-hidden='true'
                    className='text-base-content/70 h-4 w-4 shrink-0'
                  />
                  <span className='min-w-0'>
                    <span className='block font-medium'>{_('Admin Console')}</span>
                    <span className='text-base-content/65 block truncate text-[0.85em]'>
                      {_('Manage accounts, quotas, and backups')}
                    </span>
                  </span>
                </span>
                <ExternalLink
                  aria-hidden='true'
                  className='text-base-content/50 h-4 w-4 shrink-0'
                />
              </button>
            )}

            <button
              type='button'
              onClick={handleOpenUpdateEmail}
              className='hover:bg-base-200/60 flex min-h-14 w-full items-center justify-between gap-3 px-4 text-start transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-base-content/15'
            >
              <span className='flex min-w-0 items-center gap-2.5'>
                <Mail aria-hidden='true' className='text-base-content/70 h-4 w-4 shrink-0' />
                <SettingLabel>{_('Update Email')}</SettingLabel>
              </span>
              <ChevronRight aria-hidden='true' className='text-base-content/50 h-4 w-4 shrink-0' />
            </button>

            <div>
              <button
                type='button'
                aria-expanded={passwordOpen}
                onClick={() => {
                  setPasswordOpen((open) => !open);
                  setPasswordError('');
                  setPasswordSuccess('');
                }}
                className='hover:bg-base-200/60 flex min-h-14 w-full items-center justify-between gap-3 px-4 text-start transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-base-content/15'
              >
                <span className='flex min-w-0 items-center gap-2.5'>
                  <KeyRound aria-hidden='true' className='text-base-content/70 h-4 w-4 shrink-0' />
                  <SettingLabel>{_('Change Password')}</SettingLabel>
                </span>
                <ChevronDown
                  aria-hidden='true'
                  className={clsx(
                    'text-base-content/50 h-4 w-4 shrink-0 transition-transform duration-150',
                    passwordOpen && 'rotate-180',
                  )}
                />
              </button>
              {passwordOpen && (
                <form
                  onSubmit={handleSavePassword}
                  className='bg-base-200/35 border-base-200 space-y-2 border-t px-4 py-3'
                >
                  <SettingsRow label={_('New Password')} className='!px-0'>
                    <div className='flex w-56 max-w-[60%] items-center gap-1'>
                      <SettingsInput
                        type={showPassword ? 'text' : 'password'}
                        value={newPassword}
                        autoComplete='new-password'
                        placeholder={_('At least 8 characters')}
                        aria-label={_('New Password')}
                        disabled={savingPassword}
                        className='!max-w-none flex-1 !pe-2'
                        onChange={(event) => setNewPassword(event.target.value)}
                      />
                      <button
                        type='button'
                        className='btn btn-ghost btn-circle h-8 min-h-8 w-8 shrink-0 p-0'
                        aria-label={showPassword ? _('Hide password') : _('Show password')}
                        onClick={() => setShowPassword((value) => !value)}
                      >
                        {showPassword ? (
                          <EyeOff className='h-4 w-4' />
                        ) : (
                          <Eye className='h-4 w-4' />
                        )}
                      </button>
                    </div>
                  </SettingsRow>
                  <SettingsRow label={_('Confirm Password')} className='!px-0'>
                    <SettingsInput
                      type={showPassword ? 'text' : 'password'}
                      value={confirmPassword}
                      autoComplete='new-password'
                      placeholder={_('Re-enter new password')}
                      aria-label={_('Confirm Password')}
                      disabled={savingPassword}
                      className='w-56 !max-w-[60%] !pe-2'
                      onChange={(event) => setConfirmPassword(event.target.value)}
                    />
                  </SettingsRow>
                  {passwordError && (
                    <p role='alert' className='text-error flex items-center gap-1.5 text-[0.85em]'>
                      <CircleAlert aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                      <span>{passwordError}</span>
                    </p>
                  )}
                  {passwordSuccess && (
                    <p
                      role='status'
                      className='text-success flex items-center gap-1.5 text-[0.85em]'
                    >
                      <CheckCircle2 aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                      <span>{passwordSuccess}</span>
                    </p>
                  )}
                  <div className='flex justify-end gap-2 pt-1'>
                    <button
                      type='button'
                      className='btn btn-ghost btn-sm'
                      disabled={savingPassword}
                      onClick={() => {
                        setPasswordOpen(false);
                        setNewPassword('');
                        setConfirmPassword('');
                        setPasswordError('');
                      }}
                    >
                      {_('Cancel')}
                    </button>
                    <button
                      type='submit'
                      className='btn btn-contrast btn-sm'
                      disabled={savingPassword || !newPassword || !confirmPassword}
                    >
                      {savingPassword ? _('Saving...') : _('Save')}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </>
        ) : (
          <div className='flex min-h-16 flex-wrap items-center justify-between gap-3 px-4 py-3'>
            <div className='min-w-0 flex-1'>
              <SettingLabel>{_('Sign in to sync your library')}</SettingLabel>
              <p className='text-base-content/65 mt-0.5 text-[0.85em]'>
                {_('Sync books, reading progress, bookmarks, notes, and storage quota.')}
              </p>
            </div>
            <button
              type='button'
              className='btn btn-contrast btn-sm shrink-0 gap-1.5'
              onClick={handleOpenAuth}
            >
              <LogIn aria-hidden='true' className='h-4 w-4' />
              <span>{_('Log In')}</span>
            </button>
          </div>
        )}
      </BoxedList>

      {user && (
        <BoxedList title={_('Cloud Encryption')} data-setting-id='settings.general.cloudEncryption'>
          <div className='flex min-h-16 flex-wrap items-center justify-between gap-3 px-4 py-3'>
            <div className='flex min-w-0 flex-1 items-start gap-2.5'>
              {syncKeyStatus === 'unlocked' ? (
                <ShieldCheck
                  aria-hidden='true'
                  className='text-base-content/75 mt-0.5 h-4 w-4 shrink-0'
                />
              ) : (
                <Lock aria-hidden='true' className='text-base-content/60 mt-0.5 h-4 w-4 shrink-0' />
              )}
              <div className='min-w-0 flex-1'>
                <div className='flex flex-wrap items-center gap-2'>
                  <SettingLabel>
                    {syncKeyStatus === 'unlocked'
                      ? _('End-to-end cloud encryption active')
                      : syncKeyStatus === 'needs_unlock'
                        ? _('Cloud encryption locked')
                        : _('Set up cloud encryption')}
                  </SettingLabel>
                  {storedConnection?.requireEncryptedSync && (
                    <span className='eink-bordered bg-base-200 text-base-content/75 rounded-full px-2 py-0.5 text-[0.75em]'>
                      {_('Server enforced')}
                    </span>
                  )}
                </div>
                <p className='text-base-content/65 mt-0.5 text-[0.85em]'>
                  {syncKeyStatus === 'unlocked'
                    ? _(
                        'All books, covers, progress, bookmarks, and notes are encrypted before leaving this device. Shares your single Security PIN with Privacy Mode.',
                      )
                    : _(
                        'Set or enter your Security PIN so all synced data is encrypted on your server.',
                      )}
                </p>
              </div>
            </div>
            {syncKeyStatus !== 'unlocked' && (
              <button
                type='button'
                className='btn btn-contrast btn-sm shrink-0'
                disabled={syncKeyStatus === 'loading'}
                onClick={() => {
                  if (user?.id && (syncKeyStatus === 'error' || syncKeyStatus === 'idle')) {
                    void initSyncKeyForUser(user.id);
                  }
                  setSettingsDialogOpen(false);
                  setSyncKeyPromptOpen(true);
                }}
              >
                {syncKeyStatus === 'needs_unlock'
                  ? _('Unlock')
                  : syncKeyStatus === 'error'
                    ? _('Retry')
                    : _('Set Up')}
              </button>
            )}
          </div>

          {syncKeyStatus === 'unlocked' && syncKey && (
            <>
              <SettingsRow
                label={_('Recovery Key')}
                description={_(
                  'Save offline to recover all cloud books and hidden vault if you forget your PIN.',
                )}
              >
                <div className='flex shrink-0 items-center gap-1.5'>
                  <button
                    type='button'
                    className='btn btn-ghost btn-sm eink-bordered'
                    onClick={handleToggleRevealRecoveryKey}
                  >
                    {showSyncRecoveryKey ? (
                      <EyeOff aria-hidden='true' className='h-4 w-4' />
                    ) : (
                      <Eye aria-hidden='true' className='h-4 w-4' />
                    )}
                    <span>{showSyncRecoveryKey ? _('Hide') : _('Reveal')}</span>
                  </button>
                  {formattedSyncRecoveryKey && (
                    <button
                      type='button'
                      className='btn btn-ghost btn-sm eink-bordered'
                      onClick={() => void handleCopySyncRecoveryKey()}
                    >
                      {copiedSyncRecovery ? (
                        <Check aria-hidden='true' className='h-4 w-4' />
                      ) : (
                        <Copy aria-hidden='true' className='h-4 w-4' />
                      )}
                      <span>{copiedSyncRecovery ? _('Copied') : _('Copy')}</span>
                    </button>
                  )}
                </div>
              </SettingsRow>
              {revealPinPrompt && !showSyncRecoveryKey && (
                <form
                  onSubmit={handleUnlockRecoveryKey}
                  className='bg-base-200/35 border-base-200 space-y-2 border-t px-4 py-3'
                >
                  <SettingsRow label={_('Security PIN')} className='!px-0'>
                    <SettingsInput
                      type='password'
                      value={revealPinInput}
                      maxLength={MAX_PRIVACY_PIN_LENGTH}
                      autoComplete='current-password'
                      placeholder={_('Enter PIN to reveal')}
                      aria-label={_('Security PIN')}
                      disabled={revealingRecovery}
                      className='w-56 !max-w-[60%] !pe-2'
                      onChange={(event) => {
                        setRevealPinInput(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH));
                        setRevealPinError('');
                      }}
                    />
                  </SettingsRow>
                  {revealPinError && (
                    <p role='alert' className='text-error flex items-center gap-1.5 text-[0.85em]'>
                      <CircleAlert aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                      <span>{revealPinError}</span>
                    </p>
                  )}
                  <div className='flex justify-end gap-2'>
                    <button
                      type='button'
                      className='btn btn-ghost btn-sm'
                      disabled={revealingRecovery}
                      onClick={() => {
                        setRevealPinPrompt(false);
                        setRevealPinInput('');
                        setRevealPinError('');
                      }}
                    >
                      {_('Cancel')}
                    </button>
                    <button
                      type='submit'
                      className='btn btn-contrast btn-sm'
                      disabled={revealingRecovery || !isValidPrivacyPin(revealPinInput)}
                    >
                      {revealingRecovery ? _('Working...') : _('Reveal')}
                    </button>
                  </div>
                </form>
              )}
              {showSyncRecoveryKey && formattedSyncRecoveryKey && (
                <div className='px-4 py-3'>
                  <code className='bg-base-200 eink-bordered block break-all rounded-md px-3 py-2 font-mono text-xs select-all'>
                    {formattedSyncRecoveryKey}
                  </code>
                </div>
              )}

              <div>
                <button
                  type='button'
                  aria-expanded={syncPassOpen}
                  onClick={() => {
                    setSyncPassOpen((open) => !open);
                    setSyncPassError('');
                    setSyncPassSuccess('');
                  }}
                  className='hover:bg-base-200/60 flex min-h-14 w-full items-center justify-between gap-3 px-4 text-start transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-base-content/15'
                >
                  <span className='flex min-w-0 items-center gap-2.5'>
                    <KeyRound
                      aria-hidden='true'
                      className='text-base-content/70 h-4 w-4 shrink-0'
                    />
                    <SettingLabel>{_('Change Security PIN')}</SettingLabel>
                  </span>
                  <ChevronDown
                    aria-hidden='true'
                    className={clsx(
                      'text-base-content/50 h-4 w-4 shrink-0 transition-transform duration-150',
                      syncPassOpen && 'rotate-180',
                    )}
                  />
                </button>
                {syncPassOpen && (
                  <form
                    onSubmit={handleSaveSyncPassphrase}
                    className='bg-base-200/35 border-base-200 space-y-2 border-t px-4 py-3'
                  >
                    <SettingsRow label={_('Current PIN')} className='!px-0'>
                      <SettingsInput
                        type='password'
                        value={currentSyncPass}
                        maxLength={MAX_PRIVACY_PIN_LENGTH}
                        autoComplete='current-password'
                        placeholder={_('Current PIN')}
                        aria-label={_('Current PIN')}
                        disabled={savingSyncPass}
                        className='w-56 !max-w-[60%] !pe-2'
                        onChange={(event) =>
                          setCurrentSyncPass(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH))
                        }
                      />
                    </SettingsRow>
                    <SettingsRow label={_('New PIN')} className='!px-0'>
                      <SettingsInput
                        type='password'
                        value={nextSyncPass}
                        maxLength={MAX_PRIVACY_PIN_LENGTH}
                        autoComplete='new-password'
                        placeholder={_('At least 8 characters')}
                        aria-label={_('New PIN')}
                        disabled={savingSyncPass}
                        className='w-56 !max-w-[60%] !pe-2'
                        onChange={(event) =>
                          setNextSyncPass(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH))
                        }
                      />
                    </SettingsRow>
                    <SettingsRow label={_('Confirm PIN')} className='!px-0'>
                      <SettingsInput
                        type='password'
                        value={confirmSyncPass}
                        maxLength={MAX_PRIVACY_PIN_LENGTH}
                        autoComplete='new-password'
                        placeholder={_('Re-enter PIN')}
                        aria-label={_('Confirm PIN')}
                        disabled={savingSyncPass}
                        className='w-56 !max-w-[60%] !pe-2'
                        onChange={(event) =>
                          setConfirmSyncPass(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH))
                        }
                      />
                    </SettingsRow>
                    {syncPassError && (
                      <p
                        role='alert'
                        className='text-error flex items-center gap-1.5 text-[0.85em]'
                      >
                        <CircleAlert aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                        <span>{syncPassError}</span>
                      </p>
                    )}
                    {syncPassSuccess && (
                      <p
                        role='status'
                        className='text-success flex items-center gap-1.5 text-[0.85em]'
                      >
                        <CheckCircle2 aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                        <span>{syncPassSuccess}</span>
                      </p>
                    )}
                    <div className='flex justify-end gap-2 pt-1'>
                      <button
                        type='button'
                        className='btn btn-ghost btn-sm'
                        disabled={savingSyncPass}
                        onClick={() => {
                          setSyncPassOpen(false);
                          setCurrentSyncPass('');
                          setNextSyncPass('');
                          setConfirmSyncPass('');
                          setSyncPassError('');
                        }}
                      >
                        {_('Cancel')}
                      </button>
                      <button
                        type='submit'
                        className='btn btn-contrast btn-sm'
                        disabled={
                          savingSyncPass || !currentSyncPass || !nextSyncPass || !confirmSyncPass
                        }
                      >
                        {savingSyncPass ? _('Saving...') : _('Save')}
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <SettingsRow
                label={_('Encrypt Existing Cloud Books')}
                description={_(
                  'Re-encrypt any older unencrypted cloud books and purge legacy plaintext copies on the server.',
                )}
              >
                {migratingCloud ? (
                  <button
                    type='button'
                    className='btn btn-ghost btn-sm eink-bordered shrink-0'
                    onClick={handleCancelCloudMigration}
                  >
                    {_('Cancel')}
                  </button>
                ) : (
                  <button
                    type='button'
                    className='btn btn-ghost btn-sm eink-bordered shrink-0'
                    onClick={() => void handleMigrateExistingCloudBooks()}
                  >
                    {_('Encrypt Now')}
                  </button>
                )}
              </SettingsRow>
              {migratingCloud && migrationProgress && (
                <div className='bg-base-200/35 border-base-200 space-y-1.5 border-t px-4 py-3'>
                  <div className='flex items-center justify-between gap-2 text-xs'>
                    <span className='text-base-content/75 truncate'>
                      {migrationProgress.currentTitle
                        ? _('Encrypting {{title}}...', { title: migrationProgress.currentTitle })
                        : _('Encrypting...')}
                    </span>
                    <span className='text-base-content/65 shrink-0 tabular-nums'>
                      {migrationProgress.completed} / {migrationProgress.total}
                    </span>
                  </div>
                  <div
                    className='bg-base-200 eink-bordered h-1.5 w-full overflow-hidden rounded-full'
                    role='progressbar'
                    aria-label={_('Encrypt Existing Cloud Books')}
                    aria-valuenow={
                      migrationProgress.total > 0
                        ? Math.round((migrationProgress.completed / migrationProgress.total) * 100)
                        : 0
                    }
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className='bg-base-content/75 h-full rounded-full transition-colors duration-150'
                      style={{
                        width: `${
                          migrationProgress.total > 0
                            ? Math.max(
                                4,
                                Math.round(
                                  (migrationProgress.completed / migrationProgress.total) * 100,
                                ),
                              )
                            : 10
                        }%`,
                      }}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </BoxedList>
      )}

      <BoxedList title={_('Sync Server')} data-setting-id='settings.general.server'>
        <div className='flex min-h-16 flex-wrap items-center justify-between gap-3 px-4 py-3'>
          <div className='flex min-w-0 flex-1 items-start gap-2.5'>
            <Server aria-hidden='true' className='text-base-content/70 mt-0.5 h-4 w-4 shrink-0' />
            <div className='min-w-0 flex-1'>
              <div className='flex items-center gap-2'>
                <span
                  aria-hidden='true'
                  className={clsx(
                    'h-2 w-2 shrink-0 rounded-full',
                    configuredEndpoint ? 'bg-success' : 'bg-base-content/30',
                  )}
                />
                <span className='truncate font-medium'>
                  {configuredEndpoint || _('No server configured')}
                </span>
              </div>
              {storedConnection && (
                <div className='mt-1.5 flex flex-wrap items-center gap-1.5'>
                  {storedConnection.signupEnabled === false && (
                    <span className='eink-bordered bg-base-200 text-base-content/75 rounded-full px-2 py-0.5 text-[0.8em]'>
                      {_('Admin-managed accounts')}
                    </span>
                  )}
                  {storedConnection.storageFixedQuota ? (
                    <span className='eink-bordered bg-base-200 text-base-content/75 rounded-full px-2 py-0.5 text-[0.8em] tabular-nums'>
                      {_('Base quota {{quota}}', {
                        quota: formatStorageBytes(storedConnection.storageFixedQuota),
                      })}
                    </span>
                  ) : null}
                </div>
              )}
            </div>
          </div>
          <div className='flex shrink-0 items-center gap-1.5'>
            {configuredEndpoint && (
              <button
                type='button'
                className='btn btn-ghost btn-sm gap-1.5'
                disabled={refreshingServer}
                onClick={() => void handleRefreshServerConfig()}
              >
                <RefreshCw
                  aria-hidden='true'
                  className={clsx('h-3.5 w-3.5', refreshingServer && 'animate-spin')}
                />
                <span>{_('Refresh')}</span>
              </button>
            )}
            <button type='button' className='btn btn-ghost btn-sm' onClick={handleOpenAuth}>
              {configuredEndpoint ? _('Change') : _('Connect')}
            </button>
          </div>
        </div>
      </BoxedList>
    </div>
  );
};

export default AccountSection;
