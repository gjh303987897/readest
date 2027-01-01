export const VAULT_KEY_BYTES = 32;
export const VAULT_CHUNK_SIZE = 256 * 1024;
const VAULT_HEADER_SIZE = 24;
const VAULT_FILE_VERSION = 1;
const VAULT_MAGIC = [0x52, 0x56, 0x4c, 0x54] as const; // "RVLT"
const MAX_CHUNK_SIZE = 16 * 1024 * 1024;

export type VaultRecordType =
  | 'book'
  | 'config'
  | 'note'
  | 'reading-stat'
  | 'local-library'
  | 'local-config'
  | 'local-nav';

export type VaultFilePurpose = 'book' | 'cover';

export interface VaultRecordEnvelope {
  v: 1;
  alg: 'AES-256-GCM';
  iv: string;
  ct: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

export const bytesToBase64 = (bytes: Uint8Array): string => {
  const chunk = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const slice = bytes.subarray(offset, Math.min(offset + chunk, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
};

export const base64ToBytes = (value: string): Uint8Array => {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
};

const isCanonicalBase64 = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    return bytesToBase64(base64ToBytes(value)).replace(/=+$/, '') === value.replace(/=+$/, '');
  } catch {
    return false;
  }
};

export const isValidVaultKey = (value: unknown): value is string =>
  isCanonicalBase64(value) && base64ToBytes(value).length === VAULT_KEY_BYTES;

export const generateVaultKey = (): string => {
  const raw = crypto.getRandomValues(new Uint8Array(VAULT_KEY_BYTES));
  return bytesToBase64(raw);
};

export const MASTER_RECOVERY_PREFIX = 'RMK1-';

export const formatRecoveryKey = (vaultKey: string): string => {
  if (!isValidVaultKey(vaultKey)) throw new Error('Invalid vault key');
  const hex = Array.from(base64ToBytes(vaultKey), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return (hex.toUpperCase().match(/.{1,8}/g) ?? []).join('-');
};

export const formatMasterRecoveryKey = (masterKey: string): string =>
  `${MASTER_RECOVERY_PREFIX}${formatRecoveryKey(masterKey)}`;

export const parseRecoveryKey = (input: string): string | null => {
  const cleaned = input.replace(/[\s-]+/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) return null;
  const bytes = new Uint8Array(VAULT_KEY_BYTES);
  for (let i = 0; i < VAULT_KEY_BYTES; i += 1) {
    bytes[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return bytesToBase64(bytes);
};

export const parseAnyRecoveryKey = (
  input: string,
): { kind: 'master' | 'legacy'; key: string } | null => {
  const trimmed = input.trim();
  if (/^rmk1[\s-]+/i.test(trimmed)) {
    const rest = trimmed.replace(/^rmk1[\s-]+/i, '');
    const parsed = parseRecoveryKey(rest);
    return parsed ? { kind: 'master', key: parsed } : null;
  }
  const parsed = parseRecoveryKey(trimmed);
  return parsed ? { kind: 'legacy', key: parsed } : null;
};

export const deriveMasterSubkey = async (
  masterKey: string,
  scope: 'sync' | 'vault',
): Promise<string> => {
  if (!isValidVaultKey(masterKey)) throw new Error('Invalid master key');
  const master = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(base64ToBytes(masterKey)),
    'HKDF',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(textEncoder.encode('readest-master-v1')),
      info: toArrayBuffer(textEncoder.encode(`${scope}-key-v1`)),
    },
    master,
    VAULT_KEY_BYTES * 8,
  );
  return bytesToBase64(new Uint8Array(bits));
};

export const deriveHiddenCloudId = async (
  vaultKey: string,
  localBookHash: string,
): Promise<string> => {
  if (!isValidVaultKey(vaultKey) || !localBookHash) {
    throw new Error('Invalid vault key or book hash');
  }
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(base64ToBytes(vaultKey)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    hmacKey,
    toArrayBuffer(textEncoder.encode(`readest-vault-cloud-id-v1:${localBookHash.toLowerCase()}`)),
  );
  const bytes = new Uint8Array(sig).subarray(0, 16);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

export const deriveReadingStatCloudId = async (
  vaultKey: string,
  bucketId: string,
): Promise<string> => {
  if (!isValidVaultKey(vaultKey) || !bucketId) {
    throw new Error('Invalid key or reading stat bucket ID');
  }
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(base64ToBytes(vaultKey)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    hmacKey,
    toArrayBuffer(textEncoder.encode(`readest-stat-id-v1:${bucketId.toLowerCase()}`)),
  );
  const bytes = new Uint8Array(sig).subarray(0, 16);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const deriveSubkey = async (
  vaultKey: string,
  scopeId: string,
  purpose: 'record' | VaultFilePurpose,
): Promise<CryptoKey> => {
  if (!isValidVaultKey(vaultKey)) throw new Error('Invalid vault key');
  const master = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(base64ToBytes(vaultKey)),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(textEncoder.encode('readest-vault-v1')),
      info: toArrayBuffer(textEncoder.encode(`${purpose}:${scopeId.toLowerCase()}`)),
    },
    master,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

export const isVaultRecordEnvelope = (value: unknown): value is VaultRecordEnvelope => {
  if (!value || typeof value !== 'object') return false;
  const env = value as Partial<VaultRecordEnvelope>;
  return (
    env.v === 1 &&
    env.alg === 'AES-256-GCM' &&
    isCanonicalBase64(env.iv) &&
    base64ToBytes(env.iv).length === 12 &&
    isCanonicalBase64(env.ct) &&
    base64ToBytes(env.ct).length >= 16
  );
};

export const isVaultRecordEnvelopeString = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value.startsWith('{')) return false;
  try {
    return isVaultRecordEnvelope(JSON.parse(value));
  } catch {
    return false;
  }
};

export const encryptVaultJson = async <T>(
  vaultKey: string,
  scopeId: string,
  recordType: VaultRecordType,
  recordId: string,
  data: T,
): Promise<string> => {
  const key = await deriveSubkey(vaultKey, scopeId, 'record');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = textEncoder.encode(
    `readest-vault-record-v1|${recordType}|${scopeId.toLowerCase()}|${recordId}`,
  );
  const plaintext = textEncoder.encode(JSON.stringify(data));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
    key,
    toArrayBuffer(plaintext),
  );
  const envelope: VaultRecordEnvelope = {
    v: 1,
    alg: 'AES-256-GCM',
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ciphertext)),
  };
  return JSON.stringify(envelope);
};

export const decryptVaultJson = async <T>(
  vaultKey: string,
  scopeId: string,
  recordType: VaultRecordType,
  recordId: string,
  envelopeJson: string,
): Promise<T> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelopeJson);
  } catch {
    throw new Error('Invalid encrypted vault record');
  }
  if (!isVaultRecordEnvelope(parsed)) {
    throw new Error('Invalid encrypted vault record');
  }
  const key = await deriveSubkey(vaultKey, scopeId, 'record');
  const aad = textEncoder.encode(
    `readest-vault-record-v1|${recordType}|${scopeId.toLowerCase()}|${recordId}`,
  );
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(base64ToBytes(parsed.iv)),
      additionalData: toArrayBuffer(aad),
    },
    key,
    toArrayBuffer(base64ToBytes(parsed.ct)),
  );
  return JSON.parse(textDecoder.decode(plaintext)) as T;
};

export const isVaultBinary = (bytes: Uint8Array): boolean =>
  bytes.length >= VAULT_HEADER_SIZE &&
  bytes[0] === VAULT_MAGIC[0] &&
  bytes[1] === VAULT_MAGIC[1] &&
  bytes[2] === VAULT_MAGIC[2] &&
  bytes[3] === VAULT_MAGIC[3] &&
  bytes[4] === VAULT_FILE_VERSION;

const deriveChunkIv = (baseNonce: Uint8Array, chunkIndex: number, isFinal: boolean): Uint8Array => {
  const iv = new Uint8Array(baseNonce);
  if (isFinal) iv[7] = (iv[7]! ^ 0x01) & 0xff;
  iv[8] = (iv[8]! ^ ((chunkIndex >>> 24) & 0xff)) & 0xff;
  iv[9] = (iv[9]! ^ ((chunkIndex >>> 16) & 0xff)) & 0xff;
  iv[10] = (iv[10]! ^ ((chunkIndex >>> 8) & 0xff)) & 0xff;
  iv[11] = (iv[11]! ^ (chunkIndex & 0xff)) & 0xff;
  return iv;
};

const buildChunkAad = (
  cloudId: string,
  purpose: VaultFilePurpose,
  chunkIndex: number,
  isFinal: boolean,
): Uint8Array => {
  const prefix = textEncoder.encode(`readest-vault-file-v1|${purpose}|${cloudId.toLowerCase()}|`);
  const aad = new Uint8Array(prefix.length + 5);
  aad.set(prefix, 0);
  const view = new DataView(aad.buffer, aad.byteOffset + prefix.length, 5);
  view.setUint32(0, chunkIndex, false);
  view.setUint8(4, isFinal ? 1 : 0);
  return aad;
};

export const encryptVaultBytes = async (
  vaultKey: string,
  cloudId: string,
  purpose: VaultFilePurpose,
  plainBytes: Uint8Array,
  chunkSize = VAULT_CHUNK_SIZE,
): Promise<Uint8Array> => {
  if (!Number.isInteger(chunkSize) || chunkSize < 1024 || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error('Invalid vault chunk size');
  }
  const key = await deriveSubkey(vaultKey, cloudId, purpose);
  const baseNonce = crypto.getRandomValues(new Uint8Array(12));
  const header = new Uint8Array(VAULT_HEADER_SIZE);
  header.set(VAULT_MAGIC, 0);
  header[4] = VAULT_FILE_VERSION;
  header[5] = 0;
  header[6] = 0;
  header[7] = 0;
  new DataView(header.buffer).setUint32(8, chunkSize, false);
  header.set(baseNonce, 12);

  const chunkCount = Math.max(1, Math.ceil(plainBytes.length / chunkSize));
  const encryptedChunks: Uint8Array[] = [];
  let totalLength = VAULT_HEADER_SIZE;

  for (let i = 0; i < chunkCount; i += 1) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, plainBytes.length);
    const slice = plainBytes.subarray(start, end);
    const isFinal = i === chunkCount - 1;
    const iv = deriveChunkIv(baseNonce, i, isFinal);
    const aad = buildChunkAad(cloudId, purpose, i, isFinal);
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        key,
        toArrayBuffer(slice),
      ),
    );
    encryptedChunks.push(encrypted);
    totalLength += 4 + encrypted.length;
  }

  const output = new Uint8Array(totalLength);
  output.set(header, 0);
  let offset = VAULT_HEADER_SIZE;
  const outView = new DataView(output.buffer);
  for (const chunk of encryptedChunks) {
    outView.setUint32(offset, chunk.length, false);
    offset += 4;
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
};

export const decryptVaultBytes = async (
  vaultKey: string,
  cloudId: string,
  purpose: VaultFilePurpose,
  cipherBytes: Uint8Array,
): Promise<Uint8Array> => {
  if (!isVaultBinary(cipherBytes)) {
    throw new Error('Invalid encrypted vault binary header');
  }
  const view = new DataView(cipherBytes.buffer, cipherBytes.byteOffset, cipherBytes.byteLength);
  const chunkSize = view.getUint32(8, false);
  if (chunkSize < 1024 || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error('Invalid encrypted vault chunk size');
  }
  const baseNonce = cipherBytes.subarray(12, 24);
  const key = await deriveSubkey(vaultKey, cloudId, purpose);

  const slices: Uint8Array[] = [];
  let offset = VAULT_HEADER_SIZE;
  while (offset < cipherBytes.length) {
    if (offset + 4 > cipherBytes.length) {
      throw new Error('Truncated encrypted vault chunk length');
    }
    const len = view.getUint32(offset, false);
    offset += 4;
    if (len < 16 || len > chunkSize + 16 || offset + len > cipherBytes.length) {
      throw new Error('Corrupted encrypted vault chunk');
    }
    slices.push(cipherBytes.subarray(offset, offset + len));
    offset += len;
  }
  if (slices.length === 0) {
    throw new Error('Empty encrypted vault file');
  }

  const decryptedChunks: Uint8Array[] = [];
  let totalPlainLength = 0;
  for (let i = 0; i < slices.length; i += 1) {
    const isFinal = i === slices.length - 1;
    const iv = deriveChunkIv(baseNonce, i, isFinal);
    const aad = buildChunkAad(cloudId, purpose, i, isFinal);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        key,
        toArrayBuffer(slices[i]!),
      ),
    );
    decryptedChunks.push(plain);
    totalPlainLength += plain.length;
  }

  const result = new Uint8Array(totalPlainLength);
  let outOffset = 0;
  for (const chunk of decryptedChunks) {
    result.set(chunk, outOffset);
    outOffset += chunk.length;
  }
  return result;
};
