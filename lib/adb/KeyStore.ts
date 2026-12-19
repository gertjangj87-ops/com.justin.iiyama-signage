import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AdbCredentialStore, AdbPrivateKey } from '@yume-chan/adb' with { 'resolution-mode': 'import' };

export interface KeyStorageAdapter {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface KeyStoreOptions {
  /** Primary key/value storage (e.g. `this.homey.settings`). */
  storage?: KeyStorageAdapter;
  /** Settings key name used inside `storage`. */
  storageKey?: string;
  /** Optional fallback file path (e.g. `/userdata/adb_rsa_key.pkcs8`). */
  fallbackFilePath?: string;
  /** Identifier appended to the ADB public key shown on Android prompt. */
  keyName?: string;
  /** Optional logger callback. */
  log?: (...args: unknown[]) => void;
}

const DEFAULT_STORAGE_KEY = 'adb_rsa_private_key_pkcs8_b64';
const DEFAULT_KEY_NAME = 'homey@iiyama-signage';
const ASN1_SEQUENCE_TAG = 0x30;

/**
 * Persistent RSA 2048-bit PKCS #8 key store compatible with `@yume-chan/adb`'s `AdbCredentialStore`.
 *
 * Persists the private key in Homey's `homey.settings` (with optional file fallback such as `/userdata/`)
 * so the user only needs to accept the Android "Allow USB debugging?" dialog once.
 */
export class KeyStore implements AdbCredentialStore {
  private readonly storage?: KeyStorageAdapter;
  private readonly storageKey: string;
  private readonly fallbackFilePath?: string;
  private readonly keyName: string;
  private readonly log: (...args: unknown[]) => void;
  private cachedKey: AdbPrivateKey | null = null;

  constructor(options: KeyStoreOptions = {}) {
    this.storage = options.storage;
    this.storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    this.fallbackFilePath = options.fallbackFilePath;
    this.keyName = options.keyName ?? DEFAULT_KEY_NAME;
    this.log = options.log ?? (() => undefined);
  }

  /**
   * Load the persisted RSA private key if one exists.
   */
  public loadKey(): AdbPrivateKey | null {
    if (this.cachedKey) {
      return this.cachedKey;
    }

    // 1. Try primary key/value storage (Homey settings)
    if (this.storage) {
      try {
        const stored = this.storage.get(this.storageKey);
        if (typeof stored === 'string' && stored.length > 0) {
          const parsed = this.decodeBase64Key(stored);
          if (parsed) {
            this.cachedKey = parsed;
            return parsed;
          }
          this.log('KeyStore: stored key in settings was invalid; ignoring.');
        }
      } catch (err) {
        this.log('KeyStore: failed to read key from settings:', err);
      }
    }

    // 2. Try optional filesystem fallback (e.g. /userdata/)
    if (this.fallbackFilePath) {
      try {
        if (existsSync(this.fallbackFilePath)) {
          const raw = readFileSync(this.fallbackFilePath, 'utf8').trim();
          const parsed = this.decodeBase64Key(raw);
          if (parsed) {
            this.cachedKey = parsed;
            // Re-sync into primary settings if available
            this.persistToSettings(raw);
            return parsed;
          }
          this.log('KeyStore: stored key in fallback file was invalid; ignoring.');
        }
      } catch (err) {
        this.log('KeyStore: failed to read key from fallback file:', err);
      }
    }

    return null;
  }

  /**
   * Return the persisted key, or generate and persist a new 2048-bit RSA keypair if none exists.
   */
  public ensureKey(): AdbPrivateKey {
    const existing = this.loadKey();
    if (existing) {
      return existing;
    }
    return this.generateKey();
  }

  /**
   * Implements `AdbCredentialStore.generateKey()`.
   * Generates a 2048-bit RSA key (exponent 65537) in PKCS #8 DER format and persists it.
   */
  public generateKey(): AdbPrivateKey {
    this.log('KeyStore: generating new 2048-bit RSA ADB keypair...');

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
      privateKeyEncoding: {
        type: 'pkcs8',
        format: 'der',
      },
      publicKeyEncoding: {
        type: 'spki',
        format: 'der',
      },
    });

    const derBytes = new Uint8Array(privateKey.buffer, privateKey.byteOffset, privateKey.byteLength);
    const keyCopy = new Uint8Array(derBytes.byteLength);
    keyCopy.set(derBytes);

    const encoded = Buffer.from(keyCopy).toString('base64');
    this.persistToSettings(encoded);
    this.persistToFile(encoded);

    const key: AdbPrivateKey = {
      buffer: keyCopy,
      name: this.keyName,
    };

    this.cachedKey = key;
    this.log('KeyStore: new RSA keypair persisted.');
    return key;
  }

  /**
   * Implements `AdbCredentialStore.iterateKeys()`.
   * Yields the stored RSA private key if present; returns an empty iterable before first generation.
   */
  public *iterateKeys(): Iterable<AdbPrivateKey> {
    const existing = this.loadKey();
    if (existing) {
      yield existing;
    }
  }

  /**
   * Clear in-memory cache (primarily for testing).
   */
  public clearCache(): void {
    this.cachedKey = null;
  }

  private decodeBase64Key(encoded: string): AdbPrivateKey | null {
    try {
      const buf = Buffer.from(encoded, 'base64');
      // Minimal structural check: PKCS #8 2048-bit RSA DER starts with ASN.1 SEQUENCE (0x30) and is > 1000 bytes
      if (buf.byteLength < 512 || buf[0] !== ASN1_SEQUENCE_TAG) {
        return null;
      }
      const bytes = new Uint8Array(buf.byteLength);
      bytes.set(buf);
      return {
        buffer: bytes,
        name: this.keyName,
      };
    } catch {
      return null;
    }
  }

  private persistToSettings(encoded: string): void {
    if (!this.storage) {
      return;
    }
    try {
      this.storage.set(this.storageKey, encoded);
    } catch (err) {
      this.log('KeyStore: failed to persist key to settings:', err);
    }
  }

  private persistToFile(encoded: string): void {
    if (!this.fallbackFilePath) {
      return;
    }
    try {
      const dir = dirname(this.fallbackFilePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      writeFileSync(this.fallbackFilePath, encoded, { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      this.log('KeyStore: failed to persist key to fallback file:', err);
    }
  }
}
