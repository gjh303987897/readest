import {
  type EncryptedPrivacyEnvelope,
  isEncryptedPrivacyEnvelope,
  isValidPrivacyPin,
  MAX_PRIVACY_PIN_LENGTH,
  MIN_PRIVACY_PIN_LENGTH,
  type PrivacyEncryptionKdf,
} from '@/services/privacyService';
import {
  base64ToBytes,
  bytesToBase64,
  deriveMasterSubkey,
  generateVaultKey,
  isValidVaultKey,
  parseAnyRecoveryKey,
} from '@/services/vaultCrypto';

export const MIN_SYNC_PASSPHRASE_LENGTH = MIN_PRIVACY_PIN_LENGTH;
export const MAX_SYNC_PASSPHRASE_LENGTH = MAX_PRIVACY_PIN_LENGTH;

const ENCRYPTION_ITERATIONS = 600_000;
const VERIFIER_ITERATIONS = 210_000;

export interface SyncKeyVerifier {
  algorithm: 'PBKDF2-SHA-256';
  iterations: number;
  salt: string;
  digest: string;
}

export interface SyncKeyPayload {
  version: 1;
  syncKey: string;
  masterKey?: string;
  vaultKey?: string;
  verifier: SyncKeyVerifier;
}

export interface SyncKeyCloudRecord {
  envelope: EncryptedPrivacyEnvelope | null;
  updatedAt: number;
}

export interface ExistingSyncKeyMaterial {
  masterKey?: string | null;
  syncKey?: string | null;
  vaultKey?: string | null;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const constantTimeEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i]! ^ right[i]!;
  }
  return diff === 0;
};

export const isValidSyncPassphrase = (value: string): boolean => isValidPrivacyPin(value);

const isSyncKeyVerifier = (value: unknown): value is SyncKeyVerifier => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<SyncKeyVerifier>;
  return (
    v.algorithm === 'PBKDF2-SHA-256' &&
    v.iterations === VERIFIER_ITERATIONS &&
    typeof v.salt === 'string' &&
    v.salt.length > 0 &&
    typeof v.digest === 'string' &&
    v.digest.length > 0
  );
};

export const isSyncKeyPayload = (value: unknown): value is SyncKeyPayload => {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<SyncKeyPayload>;
  return (
    payload.version === 1 &&
    isValidVaultKey(payload.syncKey) &&
    (payload.masterKey === undefined || isValidVaultKey(payload.masterKey)) &&
    (payload.vaultKey === undefined || isValidVaultKey(payload.vaultKey)) &&
    isSyncKeyVerifier(payload.verifier)
  );
};

const deriveBits = async (passphrase: string, salt: Uint8Array, iterations: number) => {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(textEncoder.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toArrayBuffer(salt), iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
};

const deriveWrapKey = async (passphrase: string, kdf: PrivacyEncryptionKdf): Promise<CryptoKey> => {
  const material = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(textEncoder.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(base64ToBytes(kdf.salt)),
      iterations: kdf.iterations,
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

const createVerifier = async (passphrase: string): Promise<SyncKeyVerifier> => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const digest = await deriveBits(passphrase, salt, VERIFIER_ITERATIONS);
  return {
    algorithm: 'PBKDF2-SHA-256',
    iterations: VERIFIER_ITERATIONS,
    salt: bytesToBase64(salt),
    digest: bytesToBase64(digest),
  };
};

const verifyVerifier = async (passphrase: string, verifier: SyncKeyVerifier): Promise<boolean> => {
  try {
    const actual = await deriveBits(passphrase, base64ToBytes(verifier.salt), verifier.iterations);
    return constantTimeEqual(actual, base64ToBytes(verifier.digest));
  } catch {
    return false;
  }
};

export const createWrappedSyncKey = async (
  passphrase: string,
  existing?: string | ExistingSyncKeyMaterial,
): Promise<{
  envelope: EncryptedPrivacyEnvelope;
  syncKey: string;
  masterKey?: string;
  vaultKey?: string;
}> => {
  if (!isValidSyncPassphrase(passphrase)) {
    throw new Error('PIN must be at least 8 characters');
  }

  const normalized: ExistingSyncKeyMaterial =
    typeof existing === 'string' ? { syncKey: existing } : (existing ?? {});

  let masterKey: string | undefined =
    normalized.masterKey && isValidVaultKey(normalized.masterKey)
      ? normalized.masterKey
      : undefined;
  let syncKey: string | undefined =
    normalized.syncKey && isValidVaultKey(normalized.syncKey) ? normalized.syncKey : undefined;
  let vaultKey: string | undefined =
    normalized.vaultKey && isValidVaultKey(normalized.vaultKey) ? normalized.vaultKey : undefined;

  if (!masterKey && !syncKey) {
    masterKey = generateVaultKey();
  }
  if (masterKey) {
    syncKey ??= await deriveMasterSubkey(masterKey, 'sync');
    vaultKey ??= await deriveMasterSubkey(masterKey, 'vault');
  }
  if (!syncKey) {
    syncKey = generateVaultKey();
  }

  const verifier = await createVerifier(passphrase);
  const payload: SyncKeyPayload = {
    version: 1,
    syncKey,
    ...(masterKey ? { masterKey } : {}),
    ...(vaultKey ? { vaultKey } : {}),
    verifier,
  };
  const kdf: PrivacyEncryptionKdf = {
    algorithm: 'PBKDF2-SHA-256',
    iterations: ENCRYPTION_ITERATIONS,
    salt: bytesToBase64(crypto.getRandomValues(new Uint8Array(16))),
  };
  const wrapKey = await deriveWrapKey(passphrase, kdf);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    wrapKey,
    toArrayBuffer(textEncoder.encode(JSON.stringify(payload))),
  );
  const envelope: EncryptedPrivacyEnvelope = {
    version: 1,
    algorithm: 'AES-GCM',
    kdf,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
  return { envelope, syncKey, masterKey, vaultKey };
};

export const unwrapSyncKey = async (
  passphrase: string,
  envelope: EncryptedPrivacyEnvelope,
): Promise<{
  syncKey: string;
  masterKey?: string;
  vaultKey?: string;
  payload: SyncKeyPayload;
}> => {
  if (!isValidSyncPassphrase(passphrase) || !isEncryptedPrivacyEnvelope(envelope)) {
    throw new Error('Invalid sync encryption envelope or PIN');
  }
  const wrapKey = await deriveWrapKey(passphrase, envelope.kdf);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(base64ToBytes(envelope.iv)) },
    wrapKey,
    toArrayBuffer(base64ToBytes(envelope.ciphertext)),
  );
  const payload = JSON.parse(textDecoder.decode(plaintext)) as unknown;
  if (!isSyncKeyPayload(payload)) {
    throw new Error('Invalid sync encryption key payload');
  }
  if (!(await verifyVerifier(passphrase, payload.verifier))) {
    throw new Error('Incorrect PIN');
  }
  return {
    syncKey: payload.syncKey,
    masterKey: payload.masterKey,
    vaultKey: payload.vaultKey,
    payload,
  };
};

export const rewrapSyncKeyWithRecoveryKey = async (
  recoveryKey: string,
  nextPassphrase: string,
): Promise<{
  envelope: EncryptedPrivacyEnvelope;
  syncKey: string;
  masterKey?: string;
  vaultKey?: string;
}> => {
  const parsed = parseAnyRecoveryKey(recoveryKey);
  if (!parsed) {
    throw new Error('Invalid recovery key');
  }
  if (parsed.kind === 'master') {
    return createWrappedSyncKey(nextPassphrase, { masterKey: parsed.key });
  }
  return createWrappedSyncKey(nextPassphrase, { syncKey: parsed.key });
};
