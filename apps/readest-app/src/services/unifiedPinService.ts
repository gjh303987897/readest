import { pullPrivacySettings } from '@/libs/privacySync';
import { isValidPrivacyPin } from '@/services/privacyService';
import {
  deriveMasterSubkey,
  formatMasterRecoveryKey,
  formatRecoveryKey,
  parseAnyRecoveryKey,
} from '@/services/vaultCrypto';
import { usePrivacyStore } from '@/store/privacyStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';

/**
 * Coordinates the single unified Security PIN across Cloud Sync Encryption (syncKey)
 * and Privacy Mode (vaultKey) using a single HKDF master key and a single RMK1 Recovery Key.
 */
export const setupUnifiedPin = async (
  pin: string,
  options: { keepPrivacyUnlocked?: boolean } = {},
): Promise<{ recoveryKey: string }> => {
  if (!isValidPrivacyPin(pin)) {
    throw new Error('PIN must be at least 8 characters');
  }
  const keepPrivacyUnlocked = options.keepPrivacyUnlocked ?? false;
  const syncState = useSyncKeyStore.getState();
  const privacyState = usePrivacyStore.getState();

  if (syncState.userId) {
    const result = await syncState.setupPassphrase(pin, {
      masterKey: privacyState.masterKey,
      vaultKey: privacyState.vaultKey,
    });
    if (privacyState.pendingCloudRecord?.envelope) {
      await usePrivacyStore.getState().promotePendingCloudRecordWithPin(pin, keepPrivacyUnlocked);
    } else if (!privacyState.hasPin) {
      await usePrivacyStore.getState().setPin(pin, {
        masterKey: result.masterKey,
        vaultKey: result.vaultKey,
        keepUnlocked: keepPrivacyUnlocked,
      });
    }
    return { recoveryKey: result.recoveryKey };
  }

  await privacyState.setPin(pin, { keepUnlocked: true });
  const updated = usePrivacyStore.getState();
  const recoveryKey = updated.masterKey
    ? formatMasterRecoveryKey(updated.masterKey)
    : updated.vaultKey
      ? formatRecoveryKey(updated.vaultKey)
      : '';
  return { recoveryKey };
};

export const unlockUnifiedPinForCloud = async (pin: string): Promise<boolean> => {
  const unlocked = await useSyncKeyStore.getState().unlockWithPassphrase(pin);
  if (!unlocked) return false;

  const syncState = useSyncKeyStore.getState();
  const privacyState = usePrivacyStore.getState();

  if (privacyState.pendingCloudRecord?.envelope) {
    await privacyState.promotePendingCloudRecordWithPin(pin, false);
    return true;
  }

  if (!privacyState.hasPin) {
    try {
      const remotePrivacy = await pullPrivacySettings();
      if (remotePrivacy?.envelope) {
        await usePrivacyStore.getState().applyCloudRecord(remotePrivacy);
        await usePrivacyStore.getState().promotePendingCloudRecordWithPin(pin, false);
        return true;
      }
    } catch {
      // Ignore network hiccup; Privacy Mode can still initialize locally below.
    }

    const masterKey = syncState.masterKey;
    const vaultKey = masterKey ? await deriveMasterSubkey(masterKey, 'vault') : undefined;
    await usePrivacyStore.getState().setPin(pin, {
      masterKey,
      vaultKey,
      keepUnlocked: false,
    });
  }

  return true;
};

export const unlockUnifiedPinForPrivacy = async (pin: string): Promise<boolean> => {
  const unlocked = await usePrivacyStore.getState().unlock(pin);
  if (!unlocked) return false;

  const syncState = useSyncKeyStore.getState();
  if (syncState.status === 'needs_unlock') {
    await syncState.unlockWithPassphrase(pin).catch(() => false);
  }
  return true;
};

export const changeUnifiedPin = async (currentPin: string, nextPin: string): Promise<boolean> => {
  if (!isValidPrivacyPin(currentPin) || !isValidPrivacyPin(nextPin)) return false;

  const syncState = useSyncKeyStore.getState();
  const privacyState = usePrivacyStore.getState();
  const hasCloud = Boolean(
    syncState.userId && (syncState.remoteRecord?.envelope || syncState.syncKey),
  );
  const hasPrivacy = privacyState.hasPin;

  if (hasCloud) {
    const cloudOk = await syncState.changePassphrase(currentPin, nextPin);
    if (!cloudOk) return false;
  }

  if (hasPrivacy) {
    const privacyOk = await usePrivacyStore.getState().changePin(currentPin, nextPin);
    if (!privacyOk && !hasCloud) return false;
  }

  return hasCloud || hasPrivacy;
};

export const recoverUnifiedPin = async (recoveryKey: string, nextPin: string): Promise<boolean> => {
  if (!parseAnyRecoveryKey(recoveryKey) || !isValidPrivacyPin(nextPin)) return false;

  const syncState = useSyncKeyStore.getState();
  let ok = false;

  if (syncState.userId) {
    const cloudOk = await syncState.recoverWithRecoveryKey(recoveryKey, nextPin);
    if (!cloudOk) return false;
    ok = true;
  }

  const privacyState = usePrivacyStore.getState();
  if (privacyState.hasPin || privacyState.pendingCloudRecord?.envelope || !syncState.userId) {
    const privacyOk = await privacyState.resetPinWithRecoveryKey(recoveryKey, nextPin);
    if (!privacyOk && !ok) return false;
    ok = ok || privacyOk;
  } else {
    const updatedSync = useSyncKeyStore.getState();
    const vaultKey = updatedSync.masterKey
      ? await deriveMasterSubkey(updatedSync.masterKey, 'vault')
      : undefined;
    await privacyState.setPin(nextPin, {
      masterKey: updatedSync.masterKey,
      vaultKey,
      keepUnlocked: false,
    });
  }

  return ok;
};
