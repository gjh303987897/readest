import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Lock,
  ShieldCheck,
  Trash2,
} from 'lucide-react';

import { useTranslation } from '@/hooks/useTranslation';
import {
  isValidPrivacyPin,
  MAX_PRIVACY_PIN_LENGTH,
  MIN_PRIVACY_PIN_LENGTH,
} from '@/services/privacyService';
import {
  formatMasterRecoveryKey,
  formatRecoveryKey,
  parseAnyRecoveryKey,
} from '@/services/vaultCrypto';
import { usePrivacyStore } from '@/store/privacyStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import type { SettingsPanelPanelProp } from './SettingsDialog';
import { BoxedList, SettingsInput, SettingsRow, Tips } from './primitives';

const AUTO_LOCK_MINUTE_OPTIONS = [0, 1, 5, 15, 30, 60] as const;

type PinField = 'current' | 'next' | 'confirm';

const PinInput = ({
  label,
  value,
  onChange,
  inputRef,
  disabled,
  error,
  onEnter,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  disabled: boolean;
  error?: string;
  onEnter: () => void;
}) => {
  const _ = useTranslation();
  const id = useId();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!value) setVisible(false);
  }, [value]);
  useEffect(() => {
    if (error && !disabled) inputRef.current?.focus();
  }, [error, disabled, inputRef]);
  const visibilityLabel = `${visible ? _('Hide password') : _('Show password')}: ${label}`;

  return (
    <SettingsRow
      label={<label htmlFor={id}>{label}</label>}
      className='flex-wrap gap-y-1 py-2 sm:flex-nowrap sm:py-0'
    >
      <div className='flex w-full min-w-0 flex-col sm:w-64 sm:max-w-[65%]'>
        <div className='hover:bg-base-200/60 focus-within:bg-base-200/60 flex min-w-0 items-center gap-1 rounded-md transition-colors'>
          <SettingsInput
            ref={inputRef}
            id={id}
            type={visible ? 'text' : 'password'}
            autoComplete='off'
            spellCheck={false}
            maxLength={MAX_PRIVACY_PIN_LENGTH}
            value={value}
            disabled={disabled}
            aria-label={label}
            aria-invalid={!!error}
            aria-describedby={error ? `${id}-error` : undefined}
            placeholder={_('At least 8 characters')}
            className='!min-w-0 !max-w-none flex-1 !pe-2 hover:!bg-transparent focus:!bg-transparent'
            onChange={(event) => onChange(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH))}
            onKeyDownCapture={(event) => {
              if (event.key === 'Enter' && !disabled) {
                event.preventDefault();
                onEnter();
              }
            }}
          />
          <button
            type='button'
            className='btn btn-ghost btn-square h-9 min-h-9 w-9 shrink-0 focus-visible:ring-2 focus-visible:ring-base-content/15'
            aria-label={visibilityLabel}
            aria-pressed={visible}
            title={visibilityLabel}
            disabled={disabled || !value}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setVisible(!visible);
              inputRef.current?.focus();
            }}
          >
            {visible ? (
              <EyeOff aria-hidden='true' className='h-4 w-4' />
            ) : (
              <Eye aria-hidden='true' className='h-4 w-4' />
            )}
          </button>
        </div>
        {error && (
          <p
            id={`${id}-error`}
            role='alert'
            className='text-error mt-1 flex items-start gap-1 text-[0.85em] leading-snug'
          >
            <CircleAlert aria-hidden='true' className='mt-0.5 h-3.5 w-3.5 shrink-0' />
            {error}
          </p>
        )}
      </div>
    </SettingsRow>
  );
};

const PrivacyPanel: React.FC<SettingsPanelPanelProp> = ({ onRegisterReset }) => {
  const _ = useTranslation();
  const {
    hasPin,
    isUnlocked,
    isCloudUnlockRequired,
    hiddenBookHashes,
    biometricEnabled,
    autoLockMinutes = 15,
    lockOnBackground = true,
    vaultKey,
    masterKey,
    setPin,
    changePin,
    resetPinWithRecoveryKey,
    removePin,
    unlock,
    unlockWithBiometric,
    lock,
    setBiometricEnabled,
    setAutoLockMinutes,
    setLockOnBackground,
  } = usePrivacyStore();
  const [currentPin, setCurrentPin] = useState('');
  const [nextPin, setNextPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [pinErrors, setPinErrors] = useState<Partial<Record<PinField, string>>>({});
  const [showRecoveryKey, setShowRecoveryKey] = useState(false);
  const [copiedRecoveryKey, setCopiedRecoveryKey] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recoveryInput, setRecoveryInput] = useState('');
  const [recoveryPin, setRecoveryPin] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const currentPinRef = useRef<HTMLInputElement>(null);
  const nextPinRef = useRef<HTMLInputElement>(null);
  const confirmPinRef = useRef<HTMLInputElement>(null);

  const formattedRecoveryKey = useMemo(() => {
    try {
      if (masterKey) return formatMasterRecoveryKey(masterKey);
      if (vaultKey) return formatRecoveryKey(vaultKey);
      return '';
    } catch {
      return '';
    }
  }, [masterKey, vaultKey]);

  const showPinError = (field: PinField, message: string) => {
    setStatus('');
    setPinErrors({ [field]: message });
  };

  useEffect(() => {
    onRegisterReset(() => {});
    // Register once when the panel mounts; the parent callback is recreated on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Check if biometric is available
    const checkBiometric = async () => {
      try {
        const { biometricService } = await import('@/services/biometricService');
        const available = await biometricService.isAvailable();
        setBiometricAvailable(available);
      } catch {
        setBiometricAvailable(false);
      }
    };
    void checkBiometric();
  }, []);

  const clearFields = () => {
    setCurrentPin('');
    setNextPin('');
    setConfirmPin('');
    setPinErrors({});
  };

  const savePin = async () => {
    if (busy) return;
    if (hasPin && !isValidPrivacyPin(currentPin)) {
      showPinError('current', _('PIN must be at least 8 characters'));
      return;
    }
    if (!isValidPrivacyPin(nextPin)) {
      showPinError('next', _('PIN must be at least 8 characters'));
      return;
    }
    if (nextPin !== confirmPin) {
      showPinError('confirm', _('PINs do not match'));
      return;
    }
    setBusy(true);
    try {
      let accepted = true;
      const syncState = useSyncKeyStore.getState();
      if (hasPin) {
        accepted = await changePin(currentPin, nextPin);
        if (
          accepted &&
          syncState.userId &&
          (syncState.remoteRecord?.envelope || syncState.syncKey)
        ) {
          await syncState.changePassphrase(currentPin, nextPin).catch(() => false);
        }
      } else {
        await setPin(nextPin);
        if (syncState.userId && syncState.status === 'needs_setup') {
          const updatedPrivacy = usePrivacyStore.getState();
          await syncState
            .setupPassphrase(nextPin, {
              masterKey: updatedPrivacy.masterKey,
              vaultKey: updatedPrivacy.vaultKey,
            })
            .catch(() => {});
        }
      }
      if (accepted) {
        setStatus(_('Privacy PIN saved'));
        clearFields();
      } else showPinError('current', _('Incorrect PIN'));
    } catch {
      setStatus(_('Failed to save privacy PIN'));
    } finally {
      setBusy(false);
    }
  };

  const disablePrivacyMode = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (hiddenBookHashes.length > 0) {
        const unlocked = isUnlocked && vaultKey ? true : await unlock(currentPin);
        if (!unlocked) {
          showPinError('current', _('Incorrect PIN'));
          return;
        }
        const [{ default: envConfig }, { migrateAllBooksFromVault }] = await Promise.all([
          import('@/services/environment'),
          import('@/services/vaultMigration'),
        ]);
        const appService = await envConfig.getAppService().catch(() => null);
        const isLoggedIn =
          typeof localStorage !== 'undefined' && Boolean(localStorage.getItem('token'));
        await migrateAllBooksFromVault({ appService, isLoggedIn });
      }
      const accepted = await removePin(currentPin);
      if (accepted) {
        setStatus(_('Privacy mode disabled'));
        clearFields();
      } else showPinError('current', _('Incorrect PIN'));
    } catch {
      setStatus(_('Failed to disable Privacy Mode'));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyRecoveryKey = async () => {
    if (!formattedRecoveryKey) return;
    try {
      await navigator.clipboard.writeText(formattedRecoveryKey);
      setCopiedRecoveryKey(true);
      setTimeout(() => setCopiedRecoveryKey(false), 2000);
    } catch {
      setStatus(_('Unable to copy recovery key'));
    }
  };

  const handleRecoverWithKey = async () => {
    if (busy || typeof resetPinWithRecoveryKey !== 'function') return;
    setRecoveryError('');
    if (!parseAnyRecoveryKey(recoveryInput)) {
      setRecoveryError(_('Invalid recovery key'));
      return;
    }
    if (!isValidPrivacyPin(recoveryPin)) {
      setRecoveryError(_('PIN must be at least 8 characters'));
      return;
    }
    setBusy(true);
    try {
      const ok = await resetPinWithRecoveryKey(recoveryInput, recoveryPin);
      if (ok) {
        const syncState = useSyncKeyStore.getState();
        if (syncState.userId) {
          await syncState.recoverWithRecoveryKey(recoveryInput, recoveryPin).catch(() => false);
        }
        setRecoveryOpen(false);
        setRecoveryInput('');
        setRecoveryPin('');
        setStatus(_('Privacy PIN reset with recovery key'));
      } else {
        setRecoveryError(_('Invalid recovery key'));
      }
    } catch {
      setRecoveryError(_('Failed to reset privacy PIN'));
    } finally {
      setBusy(false);
    }
  };

  const unlockPrivacyMode = async () => {
    if (busy) return;
    if (!isValidPrivacyPin(currentPin)) {
      showPinError('current', _('PIN must be at least 8 characters'));
      return;
    }
    setBusy(true);
    const accepted = await unlock(currentPin);
    if (accepted && useSyncKeyStore.getState().status === 'needs_unlock') {
      await useSyncKeyStore
        .getState()
        .unlockWithPassphrase(currentPin)
        .catch(() => false);
    }
    setBusy(false);
    if (accepted) {
      setStatus(_('Privacy mode unlocked'));
      setCurrentPin('');
      setPinErrors({});
    } else showPinError('current', _('Incorrect PIN'));
  };

  const toggleBiometric = () => {
    setBiometricEnabled(!biometricEnabled);
    setStatus(!biometricEnabled ? _('Biometric unlock enabled') : _('Biometric unlock disabled'));
  };

  const updatePin = (setter: (value: string) => void, value: string) => {
    setter(value);
    setStatus('');
    setPinErrors({});
  };

  return (
    <div className='my-4 space-y-6'>
      <div>
        <h2 className='mb-1.5 text-lg font-semibold tracking-tight'>{_('Privacy')}</h2>
        <p className='text-base-content/70 text-sm leading-relaxed'>
          {_('Hide selected books and require a PIN before showing their related data.')}
        </p>
      </div>

      <BoxedList title={_('Privacy Mode')}>
        <SettingsRow
          label={hasPin ? _('Privacy mode enabled') : _('Set privacy PIN')}
          description={
            isCloudUnlockRequired
              ? _('Synced privacy settings require your PIN before books can be shown')
              : hasPin
                ? isUnlocked
                  ? _('{{count}} hidden book(s)', { count: hiddenBookHashes.length })
                  : _('Hidden books are not shown while privacy mode is locked')
                : _(
                    'Use at least 8 characters (letters, digits, or symbols). Shared with Cloud Encryption when signed in.',
                  )
          }
        >
          {hasPin ? <ShieldCheck className='h-5 w-5' /> : <Lock className='h-5 w-5 opacity-60' />}
        </SettingsRow>
        {hasPin && (
          <PinInput
            label={_('Current PIN')}
            value={currentPin}
            onChange={(value) => updatePin(setCurrentPin, value)}
            inputRef={currentPinRef}
            disabled={busy}
            error={pinErrors.current}
            onEnter={() => (isUnlocked ? nextPinRef.current?.focus() : void unlockPrivacyMode())}
          />
        )}
        {hasPin && (!isUnlocked || !vaultKey) && (
          <>
            <SettingsRow
              label={
                isUnlocked && !vaultKey
                  ? _('Unlock Encrypted Vault with PIN')
                  : _('Unlock Privacy Mode')
              }
              description={
                isUnlocked && !vaultKey
                  ? _(
                      'Biometric unlock only grants quick view access. Enter your Security PIN to decrypt hidden books.',
                    )
                  : undefined
              }
            >
              <button
                type='button'
                className='btn btn-contrast btn-sm'
                disabled={busy || currentPin.length < MIN_PRIVACY_PIN_LENGTH}
                onClick={() => void unlockPrivacyMode()}
              >
                <ShieldCheck className='h-4 w-4' />
                {_('Unlock')}
              </button>
            </SettingsRow>
            {!isUnlocked && biometricAvailable && biometricEnabled && (
              <SettingsRow label={_('Unlock with Biometric')}>
                <button
                  type='button'
                  className='btn btn-contrast btn-sm'
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    const success = await unlockWithBiometric();
                    setBusy(false);
                    setStatus(
                      success ? _('Privacy mode unlocked') : _('Biometric authentication failed'),
                    );
                  }}
                >
                  <Fingerprint className='h-4 w-4' />
                  {_('Unlock')}
                </button>
              </SettingsRow>
            )}
          </>
        )}
        {!isCloudUnlockRequired && (
          <>
            <PinInput
              label={hasPin ? _('New PIN') : _('PIN')}
              value={nextPin}
              onChange={(value) => updatePin(setNextPin, value)}
              inputRef={nextPinRef}
              disabled={busy}
              error={pinErrors.next}
              onEnter={() => confirmPinRef.current?.focus()}
            />
            <PinInput
              label={_('Confirm PIN')}
              value={confirmPin}
              onChange={(value) => updatePin(setConfirmPin, value)}
              inputRef={confirmPinRef}
              disabled={busy}
              error={pinErrors.confirm}
              onEnter={() => void savePin()}
            />
            <SettingsRow label={hasPin ? _('Change PIN') : _('Enable Privacy Mode')}>
              <button
                type='button'
                className='btn btn-contrast btn-sm'
                disabled={busy}
                onClick={() => void savePin()}
              >
                <ShieldCheck className='h-4 w-4' />
                {_('Save')}
              </button>
            </SettingsRow>
          </>
        )}
        {hasPin && isUnlocked && (
          <SettingsRow label={_('Lock Privacy Mode')}>
            <button type='button' className='btn btn-ghost btn-sm eink-bordered' onClick={lock}>
              <Lock className='h-4 w-4' />
              {_('Lock')}
            </button>
          </SettingsRow>
        )}
        {hasPin && (
          <>
            <SettingsRow
              label={_('Auto-Lock After Inactivity')}
              description={_(
                'Automatically lock Privacy Mode when no reading or input activity is detected.',
              )}
            >
              <select
                aria-label={_('Auto-Lock After Inactivity')}
                value={String(autoLockMinutes)}
                onChange={(event) => setAutoLockMinutes?.(Number(event.target.value))}
                className='select select-bordered select-sm bg-base-100 eink-bordered min-w-28 text-sm'
              >
                {AUTO_LOCK_MINUTE_OPTIONS.map((mins) => (
                  <option key={mins} value={String(mins)}>
                    {mins === 0
                      ? _('Never')
                      : _('{{count}} minute(s)', { count: String(mins) })}
                  </option>
                ))}
              </select>
            </SettingsRow>
            <SettingsRow
              label={_('Lock When Window Hidden')}
              description={_(
                'Immediately lock Privacy Mode when switching tabs or minimizing the window.',
              )}
            >
              <input
                type='checkbox'
                className='toggle toggle-sm'
                checked={Boolean(lockOnBackground)}
                onChange={(event) => setLockOnBackground?.(event.target.checked)}
                aria-label={_('Lock When Window Hidden')}
              />
            </SettingsRow>
          </>
        )}
        {hasPin && biometricAvailable && (
          <SettingsRow
            label={_('Biometric Unlock')}
            description={_(
              'Quick view unlock using fingerprint or face recognition; Security PIN is still required to decrypt encrypted hidden books.',
            )}
          >
            <label className='swap swap-flip'>
              <input
                type='checkbox'
                checked={biometricEnabled}
                onChange={toggleBiometric}
                aria-label={_('Toggle biometric unlock')}
              />
              <Fingerprint
                className={`swap-on h-5 w-5 ${biometricEnabled ? 'text-success' : ''}`}
              />
              <Fingerprint className='swap-off h-5 w-5 opacity-40' />
            </label>
          </SettingsRow>
        )}
        {hasPin && !isCloudUnlockRequired && (
          <SettingsRow label={_('Disable Privacy Mode')}>
            <button
              type='button'
              className='btn btn-ghost btn-sm text-error eink-bordered'
              disabled={busy || currentPin.length < MIN_PRIVACY_PIN_LENGTH}
              onClick={() => void disablePrivacyMode()}
            >
              <Trash2 className='h-4 w-4' />
              {_('Disable')}
            </button>
          </SettingsRow>
        )}
      </BoxedList>

      {hasPin && isUnlocked && formattedRecoveryKey && (
        <BoxedList title={_('Encrypted Vault')}>
          <SettingsRow
            label={_('Recovery Key')}
            description={_(
              'Save this key offline to restore access to encrypted hidden books if you forget your PIN.',
            )}
          >
            <div className='flex shrink-0 items-center gap-1.5'>
              <button
                type='button'
                className='btn btn-ghost btn-sm eink-bordered'
                onClick={() => setShowRecoveryKey((prev) => !prev)}
              >
                {showRecoveryKey ? (
                  <EyeOff aria-hidden='true' className='h-4 w-4' />
                ) : (
                  <Eye aria-hidden='true' className='h-4 w-4' />
                )}
                <span>{showRecoveryKey ? _('Hide') : _('Reveal')}</span>
              </button>
              <button
                type='button'
                className='btn btn-ghost btn-sm eink-bordered'
                onClick={() => void handleCopyRecoveryKey()}
              >
                {copiedRecoveryKey ? (
                  <Check aria-hidden='true' className='h-4 w-4' />
                ) : (
                  <Copy aria-hidden='true' className='h-4 w-4' />
                )}
                <span>{copiedRecoveryKey ? _('Copied') : _('Copy')}</span>
              </button>
            </div>
          </SettingsRow>
          {showRecoveryKey && (
            <div className='px-4 py-3'>
              <code className='bg-base-200 eink-bordered block break-all rounded-md px-3 py-2 font-mono text-xs select-all'>
                {formattedRecoveryKey}
              </code>
            </div>
          )}
        </BoxedList>
      )}

      {hasPin && !isUnlocked && typeof resetPinWithRecoveryKey === 'function' && (
        <BoxedList title={_('Vault Recovery')}>
          <div>
            <button
              type='button'
              aria-expanded={recoveryOpen}
              onClick={() => {
                setRecoveryOpen((open) => !open);
                setRecoveryError('');
              }}
              className='hover:bg-base-200/60 flex min-h-14 w-full items-center justify-between gap-3 px-4 text-start transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-base-content/15'
            >
              <span className='flex min-w-0 items-center gap-2.5'>
                <KeyRound aria-hidden='true' className='text-base-content/70 h-4 w-4 shrink-0' />
                <span className='font-medium'>{_('Reset PIN with Recovery Key')}</span>
              </span>
              <ChevronDown
                aria-hidden='true'
                className={`text-base-content/50 h-4 w-4 shrink-0 transition-transform duration-150 ${recoveryOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {recoveryOpen && (
              <div className='bg-base-200/35 border-base-200 space-y-2 border-t px-4 py-3'>
                <SettingsRow label={_('Recovery Key')} className='!px-0'>
                  <SettingsInput
                    type='text'
                    value={recoveryInput}
                    autoComplete='off'
                    spellCheck={false}
                    placeholder='RMK1-XXXXXXXX-XXXXXXXX-...'
                    aria-label={_('Recovery Key')}
                    disabled={busy}
                    className='w-64 !max-w-[65%] !pe-2 font-mono text-xs'
                    onChange={(event) => {
                      setRecoveryInput(event.target.value);
                      setRecoveryError('');
                    }}
                  />
                </SettingsRow>
                <SettingsRow label={_('Replacement PIN')} className='!px-0'>
                  <SettingsInput
                    type='password'
                    maxLength={MAX_PRIVACY_PIN_LENGTH}
                    value={recoveryPin}
                    placeholder={_('At least 8 characters')}
                    aria-label={_('Replacement PIN')}
                    disabled={busy}
                    className='w-56 !max-w-[60%] !pe-2'
                    onChange={(event) => {
                      setRecoveryPin(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH));
                      setRecoveryError('');
                    }}
                  />
                </SettingsRow>
                {recoveryError && (
                  <p role='alert' className='text-error flex items-center gap-1.5 text-[0.85em]'>
                    <CircleAlert aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                    <span>{recoveryError}</span>
                  </p>
                )}
                <div className='flex justify-end gap-2 pt-1'>
                  <button
                    type='button'
                    className='btn btn-contrast btn-sm'
                    disabled={
                      busy || !recoveryInput.trim() || recoveryPin.length < MIN_PRIVACY_PIN_LENGTH
                    }
                    onClick={() => void handleRecoverWithKey()}
                  >
                    {_('Reset PIN')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </BoxedList>
      )}

      {status && (
        <p role='status' className='text-center text-sm'>
          {status}
        </p>
      )}
      <Tips>
        {_(
          'Hidden books, covers, reading progress, bookmarks, and annotations are end-to-end encrypted on this device and in the cloud using your vault key.',
        )}
      </Tips>
    </div>
  );
};

export default PrivacyPanel;
