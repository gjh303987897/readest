'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CircleAlert,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  LockKeyhole,
  ShieldCheck,
} from 'lucide-react';

import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import {
  isValidPrivacyPin,
  MAX_PRIVACY_PIN_LENGTH,
  MIN_PRIVACY_PIN_LENGTH,
} from '@/services/privacyService';
import {
  recoverUnifiedPin,
  setupUnifiedPin,
  unlockUnifiedPinForCloud,
} from '@/services/unifiedPinService';
import { parseAnyRecoveryKey } from '@/services/vaultCrypto';
import { useSyncKeyStore } from '@/store/syncKeyStore';

const CloudEncryptionDialog = () => {
  const _ = useTranslation();
  const { status, promptOpen, setPromptOpen } = useSyncKeyStore();

  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [recoveryInput, setRecoveryInput] = useState('');
  const [createdRecoveryKey, setCreatedRecoveryKey] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const isSetup = status === 'needs_setup';
  const isOpen =
    promptOpen &&
    (status === 'needs_setup' || status === 'needs_unlock' || Boolean(createdRecoveryKey));

  useEffect(() => {
    if (!isOpen) return;
    setError('');
    setShowPin(false);
    if (!createdRecoveryKey) {
      setPin('');
      setConfirmPin('');
      setRecoveryMode(false);
      setRecoveryInput('');
      const timer = setTimeout(() => inputRef.current?.focus(), 120);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [isOpen, createdRecoveryKey]);

  const handleClose = () => {
    if (busy) return;
    setCreatedRecoveryKey('');
    setPromptOpen(false);
  };

  const handleCopy = async () => {
    if (!createdRecoveryKey) return;
    try {
      await navigator.clipboard.writeText(createdRecoveryKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError(_('Unable to copy recovery key'));
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError('');

    if (recoveryMode) {
      if (!parseAnyRecoveryKey(recoveryInput)) {
        setError(_('Invalid recovery key'));
        return;
      }
      if (!isValidPrivacyPin(pin)) {
        setError(_('PIN must be at least 8 characters'));
        return;
      }
      if (pin !== confirmPin) {
        setError(_('PINs do not match'));
        return;
      }
      setBusy(true);
      try {
        const ok = await recoverUnifiedPin(recoveryInput, pin);
        if (!ok) setError(_('Invalid recovery key'));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (isSetup) {
      if (!isValidPrivacyPin(pin)) {
        setError(_('PIN must be at least 8 characters'));
        return;
      }
      if (pin !== confirmPin) {
        setError(_('PINs do not match'));
        return;
      }
      setBusy(true);
      try {
        const { recoveryKey } = await setupUnifiedPin(pin);
        setCreatedRecoveryKey(recoveryKey);
        setPin('');
        setConfirmPin('');
      } catch (err) {
        setError(
          err instanceof Error && err.message
            ? err.message
            : _('Failed to enable cloud encryption'),
        );
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!isValidPrivacyPin(pin)) {
      setError(_('PIN must be at least 8 characters'));
      return;
    }
    setBusy(true);
    try {
      const ok = await unlockUnifiedPinForCloud(pin);
      if (!ok) {
        setError(_('Incorrect PIN'));
        setPin('');
        inputRef.current?.focus();
      }
    } finally {
      setBusy(false);
    }
  };

  const title = createdRecoveryKey
    ? _('Save Recovery Key')
    : isSetup
      ? _('Set Security PIN')
      : recoveryMode
        ? _('Recover Security PIN')
        : _('Unlock Cloud Sync');

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={title}
      boxClassName='sm:!h-auto sm:!max-w-md'
      contentClassName='!overflow-visible'
    >
      {createdRecoveryKey ? (
        <div className='flex flex-col gap-4 px-5 pb-5 pt-3'>
          <div className='flex flex-col items-center gap-2.5 text-center'>
            <div className='bg-base-200 eink-bordered flex h-11 w-11 items-center justify-center rounded-full'>
              <ShieldCheck className='h-5 w-5' />
            </div>
            <p className='text-base-content/75 text-sm leading-relaxed'>
              {_(
                'End-to-end encryption is now enabled. Save this recovery key offline — it is the only way to recover your cloud books and hidden vault if you forget your PIN.',
              )}
            </p>
          </div>
          <code className='bg-base-200 eink-bordered block break-all rounded-md px-3 py-2.5 font-mono text-xs select-all'>
            {createdRecoveryKey}
          </code>
          {error && (
            <p role='alert' className='text-error flex items-center gap-1.5 text-sm'>
              <CircleAlert aria-hidden='true' className='h-4 w-4 shrink-0' />
              <span>{error}</span>
            </p>
          )}
          <div className='flex justify-end gap-2 pt-1'>
            <button
              type='button'
              className='btn btn-ghost btn-sm eink-bordered gap-1.5'
              onClick={() => void handleCopy()}
            >
              {copied ? <Check className='h-4 w-4' /> : <Copy className='h-4 w-4' />}
              <span>{copied ? _('Copied') : _('Copy')}</span>
            </button>
            <button type='button' className='btn btn-contrast btn-sm' onClick={handleClose}>
              {_('Done')}
            </button>
          </div>
        </div>
      ) : (
        <form className='flex flex-col gap-4 px-5 pb-5 pt-3' onSubmit={handleSubmit}>
          <div className='flex flex-col items-center gap-2.5 text-center'>
            <div className='bg-base-200 eink-bordered flex h-11 w-11 items-center justify-center rounded-full'>
              {recoveryMode ? (
                <KeyRound className='h-5 w-5' />
              ) : (
                <LockKeyhole className='h-5 w-5' />
              )}
            </div>
            <p className='text-base-content/75 text-sm leading-relaxed'>
              {isSetup
                ? _(
                    'Create a single PIN (at least 8 characters, any characters allowed) to end-to-end encrypt all cloud books, progress, bookmarks, and notes — and also protect Privacy Mode hidden books. You only need to unlock once per device for normal sync.',
                  )
                : recoveryMode
                  ? _('Enter your saved recovery key and choose a new Security PIN.')
                  : _('Enter your Security PIN to decrypt and sync your library on this device.')}
            </p>
          </div>

          {recoveryMode && (
            <label className='flex flex-col gap-1'>
              <span className='text-base-content/75 text-xs font-medium'>{_('Recovery Key')}</span>
              <input
                type='text'
                value={recoveryInput}
                autoComplete='off'
                spellCheck={false}
                placeholder='RMK1-XXXXXXXX-XXXXXXXX-...'
                disabled={busy}
                className='input input-bordered eink-bordered w-full font-mono text-xs'
                onChange={(event) => {
                  setRecoveryInput(event.target.value);
                  setError('');
                }}
              />
            </label>
          )}

          <label className='flex flex-col gap-1'>
            <span className='text-base-content/75 text-xs font-medium'>
              {isSetup || recoveryMode ? _('New PIN') : _('Security PIN')}
            </span>
            <div className='flex items-center gap-1'>
              <input
                ref={inputRef}
                type={showPin ? 'text' : 'password'}
                autoComplete={isSetup || recoveryMode ? 'new-password' : 'current-password'}
                maxLength={MAX_PRIVACY_PIN_LENGTH}
                value={pin}
                placeholder={_('At least 8 characters')}
                disabled={busy}
                className='input input-bordered eink-bordered flex-1 text-sm'
                onChange={(event) => {
                  setPin(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH));
                  setError('');
                }}
              />
              <button
                type='button'
                className='btn btn-ghost btn-square h-10 min-h-10 w-10 shrink-0'
                aria-label={showPin ? _('Hide password') : _('Show password')}
                onClick={() => setShowPin((v) => !v)}
              >
                {showPin ? <EyeOff className='h-4 w-4' /> : <Eye className='h-4 w-4' />}
              </button>
            </div>
          </label>

          {(isSetup || recoveryMode) && (
            <label className='flex flex-col gap-1'>
              <span className='text-base-content/75 text-xs font-medium'>{_('Confirm PIN')}</span>
              <input
                type={showPin ? 'text' : 'password'}
                autoComplete='new-password'
                maxLength={MAX_PRIVACY_PIN_LENGTH}
                value={confirmPin}
                placeholder={_('Re-enter PIN')}
                disabled={busy}
                className='input input-bordered eink-bordered w-full text-sm'
                onChange={(event) => {
                  setConfirmPin(event.target.value.slice(0, MAX_PRIVACY_PIN_LENGTH));
                  setError('');
                }}
              />
            </label>
          )}

          {error && (
            <p role='alert' className='text-error flex items-center gap-1.5 text-sm'>
              <CircleAlert aria-hidden='true' className='h-4 w-4 shrink-0' />
              <span>{error}</span>
            </p>
          )}

          <div className='flex items-center justify-between gap-2 pt-1'>
            {!isSetup ? (
              <button
                type='button'
                className='btn btn-ghost btn-sm text-base-content/70 px-1'
                disabled={busy}
                onClick={() => {
                  setRecoveryMode((prev) => !prev);
                  setError('');
                }}
              >
                {recoveryMode ? _('Use PIN instead') : _('Forgot PIN?')}
              </button>
            ) : (
              <span />
            )}
            <div className='flex items-center gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-sm eink-bordered'
                disabled={busy}
                onClick={handleClose}
              >
                {_('Later')}
              </button>
              <button
                type='submit'
                className='btn btn-contrast btn-sm'
                disabled={
                  busy ||
                  pin.trim().length < MIN_PRIVACY_PIN_LENGTH ||
                  ((isSetup || recoveryMode) && !confirmPin)
                }
              >
                {busy
                  ? _('Working...')
                  : isSetup
                    ? _('Enable Encryption')
                    : recoveryMode
                      ? _('Reset PIN')
                      : _('Unlock')}
              </button>
            </div>
          </div>
        </form>
      )}
    </Dialog>
  );
};

export default CloudEncryptionDialog;
