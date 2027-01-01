import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Fingerprint, LockKeyhole } from 'lucide-react';

import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import { MAX_PRIVACY_PIN_LENGTH, MIN_PRIVACY_PIN_LENGTH } from '@/services/privacyService';
import { unlockUnifiedPinForPrivacy } from '@/services/unifiedPinService';
import { usePrivacyStore } from '@/store/privacyStore';

interface PrivacyUnlockDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onUnlocked?: () => void;
  requirePin?: boolean;
}

const PrivacyUnlockDialog: React.FC<PrivacyUnlockDialogProps> = ({
  isOpen,
  onClose,
  onUnlocked,
  requirePin = false,
}) => {
  const _ = useTranslation();
  const unlockWithBiometric = usePrivacyStore((state) => state.unlockWithBiometric);
  const biometricEnabled = usePrivacyStore((state) => state.biometricEnabled);
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setPin('');
    setShowPin(false);
    setError('');
    const timer = setTimeout(() => inputRef.current?.focus(), 120);
    return () => clearTimeout(timer);
  }, [isOpen]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const accepted = await unlockUnifiedPinForPrivacy(pin);
    setBusy(false);
    if (!accepted) {
      setError(_('Incorrect PIN'));
      setPin('');
      inputRef.current?.focus();
      return;
    }
    onUnlocked?.();
    onClose();
  };

  const handleBiometricUnlock = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const accepted = await unlockWithBiometric();
      setBusy(false);
      if (!accepted) {
        setError(_('Biometric authentication failed'));
        return;
      }
      onUnlocked?.();
      onClose();
    } catch (_error) {
      setBusy(false);
      setError(_('Biometric authentication failed'));
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={_('Unlock Privacy Mode')}
      boxClassName='sm:!h-auto sm:!max-w-sm'
      contentClassName='!overflow-visible'
    >
      <form className='flex flex-col gap-5 px-5 pb-5 pt-3' onSubmit={handleSubmit}>
        <div className='flex flex-col items-center gap-3 text-center'>
          <div className='bg-base-200 eink-bordered flex h-11 w-11 items-center justify-center rounded-full'>
            <LockKeyhole className='h-5 w-5' />
          </div>
          <p className='text-base-content/70 text-sm'>{_('Enter your Security PIN')}</p>
        </div>
        <div className='flex items-center gap-1'>
          <input
            ref={inputRef}
            type={showPin ? 'text' : 'password'}
            autoComplete='current-password'
            value={pin}
            maxLength={MAX_PRIVACY_PIN_LENGTH}
            placeholder={_('At least 8 characters')}
            aria-label={_('Privacy PIN')}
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
        {error && <p className='text-error text-center text-sm'>{error}</p>}
        <div className='flex justify-end gap-2'>
          {biometricEnabled && !requirePin && (
            <button
              type='button'
              className='btn btn-ghost eink-bordered'
              disabled={busy}
              onClick={() => void handleBiometricUnlock()}
            >
              <Fingerprint className='h-4 w-4' />
              {_('Biometric')}
            </button>
          )}
          <button type='button' className='btn btn-ghost eink-bordered' onClick={onClose}>
            {_('Cancel')}
          </button>
          <button
            type='submit'
            className='btn btn-contrast'
            disabled={pin.trim().length < MIN_PRIVACY_PIN_LENGTH || busy}
          >
            {_('Unlock')}
          </button>
        </div>
      </form>
    </Dialog>
  );
};

export default PrivacyUnlockDialog;
