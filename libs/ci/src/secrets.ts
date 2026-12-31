import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export interface Keyring {
  currentVersion: number;
  /** 32-byte key-encryption keys by version. */
  keys: ReadonlyMap<number, Uint8Array>;
}

export interface SecretScope {
  organizationId: string;
  projectId: string;
  key: string;
}

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  authTag: string;
  wrappedDek: string;
  kekVersion: number;
}

const seal = (key: Uint8Array, plaintext: Uint8Array, aad: Buffer) => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { data, iv, tag: cipher.getAuthTag() };
};

const open = (
  key: Uint8Array,
  { data, iv, tag }: { data: Buffer; iv: Buffer; tag: Buffer },
  aad: Buffer,
) => {
  // Without the length, a truncated tag would be accepted.
  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
};

// Binding to the scope stops a row copied to another tenant from decrypting.
const scopeAad = ({ organizationId, projectId, key }: SecretScope) =>
  Buffer.from(JSON.stringify([organizationId, projectId, key]));

const keyFor = (keyring: Keyring, version: number) => {
  const key = keyring.keys.get(version);
  if (key?.length !== KEY_BYTES) {
    throw new Error(`No ${KEY_BYTES}-byte key-encryption key v${version}`);
  }
  return key;
};

/** Reads `version:base64key` pairs. New values use the highest version. */
export const parseKeyring = (value: string): Keyring => {
  const keys = new Map<number, Uint8Array>();
  for (const pair of value.split(",")) {
    const match = /^\s*([1-9]\d*):([A-Za-z0-9+/]+=*)\s*$/.exec(pair);
    const version = Number(match?.[1]);
    const key = Buffer.from(match?.[2] ?? "", "base64");
    // The message must not quote the value: it holds keys.
    if (!match || key.length !== KEY_BYTES || keys.has(version)) {
      throw new Error(
        `Expected unique "version:base64" pairs with ${KEY_BYTES}-byte keys`,
      );
    }
    keys.set(version, key);
  }
  return { currentVersion: Math.max(...keys.keys()), keys };
};

export const encryptSecret = (
  plaintext: string,
  scope: SecretScope,
  keyring: Keyring,
): EncryptedSecret => {
  const aad = scopeAad(scope);
  const dek = randomBytes(KEY_BYTES);
  const value = seal(dek, Buffer.from(plaintext), aad);
  const wrapped = seal(keyFor(keyring, keyring.currentVersion), dek, aad);

  return {
    authTag: value.tag.toString("base64"),
    ciphertext: value.data.toString("base64"),
    iv: value.iv.toString("base64"),
    kekVersion: keyring.currentVersion,
    wrappedDek: Buffer.concat([wrapped.iv, wrapped.tag, wrapped.data]).toString(
      "base64",
    ),
  };
};

export const decryptSecret = (
  secret: EncryptedSecret,
  scope: SecretScope,
  keyring: Keyring,
): string => {
  const aad = scopeAad(scope);
  const wrapped = Buffer.from(secret.wrappedDek, "base64");
  const dek = open(
    keyFor(keyring, secret.kekVersion),
    {
      data: wrapped.subarray(IV_BYTES + TAG_BYTES),
      iv: wrapped.subarray(0, IV_BYTES),
      tag: wrapped.subarray(IV_BYTES, IV_BYTES + TAG_BYTES),
    },
    aad,
  );

  return open(
    dek,
    {
      data: Buffer.from(secret.ciphertext, "base64"),
      iv: Buffer.from(secret.iv, "base64"),
      tag: Buffer.from(secret.authTag, "base64"),
    },
    aad,
  ).toString();
};
