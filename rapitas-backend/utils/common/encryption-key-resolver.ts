/**
 * Encryption Key Resolver
 *
 * Hybrid resolution chain so the master encryption key works across:
 * - Web / container deployments (env var)
 * - Tauri desktop (Tauri may inject the key via env at spawn time)
 * - Bun standalone on a desktop OS (OS keychain via @napi-rs/keyring)
 * - Headless / dev where keychain is unavailable (file under ~/.rapitas/)
 *
 * Resolution priority (first hit wins):
 *   1. process.env.ENCRYPTION_KEY                   — explicit override
 *   2. OS keychain  (service=rapitas, account=encryption-key)
 *   3. ~/.rapitas/encryption.key                    — file fallback
 *   4. Legacy file rapitas-backend/utils/.encryption-key (auto-migrated)
 *   5. Generate new key → write to (2) if available, else (3)
 *
 * When keyring-guard denies keyring access (Linux descriptor numbers at or above
 * 1024), (2) is skipped and (5) throws: the real key may live in the keychain,
 * and a second key would make existing ciphertext unreadable.
 *
 * The resolver is designed to be safe to call multiple times; it caches the
 * resolved key and the source it came from for diagnostics.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from '../../config/logger';
import { checkKeyringAccess } from './keyring-guard';

const logger = createLogger('encryption-key-resolver');

// NOTE: RAPITAS_KEYCHAIN_SERVICE allows tests (and exotic deployments) to
// route the keychain entry to a different service so they cannot collide
// with the real "rapitas" entry on a developer's machine.
const SERVICE_NAME = process.env.RAPITAS_KEYCHAIN_SERVICE || 'rapitas';
const ACCOUNT_NAME = 'encryption-key';
const KEY_LENGTH_HEX = 64;

export type KeySource = 'env' | 'keychain' | 'file' | 'legacy-file' | 'generated';

interface ResolvedKey {
  value: string;
  source: KeySource;
}

let cached: ResolvedKey | null = null;

/**
 * Lazily-loaded keyring entry. Returns null when the platform binding cannot
 * be loaded (CI, headless Linux without libsecret, unsupported arch).
 */
function tryLoadKeyring(): {
  getPassword: () => string | null;
  setPassword: (v: string) => void;
} | null {
  try {
    const mod = require('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
    const entry = new mod.Entry(SERVICE_NAME, ACCOUNT_NAME);
    return {
      getPassword: () => {
        try {
          return entry.getPassword();
        } catch {
          return null;
        }
      },
      setPassword: (v: string) => entry.setPassword(v),
    };
  } catch {
    return null;
  }
}

function userKeyFilePath(): string {
  return path.join(os.homedir(), '.rapitas', 'encryption.key');
}

function legacyKeyFilePath(): string {
  // Original location (rapitas-backend/utils/.encryption-key)
  return path.join(__dirname, '..', '.encryption-key');
}

function readKeyFromFile(p: string): string | null {
  try {
    if (!fs.existsSync(p)) return null;
    const v = fs.readFileSync(p, 'utf8').trim();
    return v.length === KEY_LENGTH_HEX ? v : null;
  } catch {
    return null;
  }
}

function writeKeyToFile(p: string, value: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, value, { mode: 0o600 });
}

/**
 * Resolve (and cache) the encryption key.
 *
 * @returns The 64-hex-char encryption key string.
 */
export function resolveEncryptionKey(): string {
  if (cached) return cached.value;

  // 1. Environment variable
  if (process.env.ENCRYPTION_KEY && process.env.ENCRYPTION_KEY.length === KEY_LENGTH_HEX) {
    cached = { value: process.env.ENCRYPTION_KEY, source: 'env' };
    return cached.value;
  }

  // NOTE: must stay synchronous up to the keyring calls; see keyring-guard.ts.
  const access = checkKeyringAccess();
  if (!access.allowed) logger.warn(access.reason);
  const keyring = access.allowed ? tryLoadKeyring() : null;

  // 2. OS keychain
  if (keyring) {
    const v = keyring.getPassword();
    if (v && v.length === KEY_LENGTH_HEX) {
      cached = { value: v, source: 'keychain' };
      return cached.value;
    }
  }

  // 3. User file fallback
  const userPath = userKeyFilePath();
  const fileKey = readKeyFromFile(userPath);
  if (fileKey) {
    // Best-effort upgrade into keychain so subsequent runs use the more
    // secure store automatically.
    if (keyring) {
      try {
        keyring.setPassword(fileKey);
        logger.info('Migrated key from user file into OS keychain');
      } catch {
        /* keep file as-is on failure */
      }
    }
    cached = { value: fileKey, source: 'file' };
    return cached.value;
  }

  // 4. Legacy file inside the repo (one-shot migration target)
  const legacyKey = readKeyFromFile(legacyKeyFilePath());
  if (legacyKey) {
    if (keyring) {
      try {
        keyring.setPassword(legacyKey);
        logger.info('Migrated legacy key into OS keychain');
      } catch {
        try {
          writeKeyToFile(userPath, legacyKey);
          logger.info('Migrated legacy key to user file');
        } catch {
          /* fall through */
        }
      }
    } else {
      try {
        writeKeyToFile(userPath, legacyKey);
        logger.info('Migrated legacy key to user file');
      } catch {
        /* fall through */
      }
    }
    cached = { value: legacyKey, source: 'legacy-file' };
    return cached.value;
  }

  // 5. Generate
  // NOTE: `cached` stays unset so a later call succeeds once descriptors are freed.
  if (!access.allowed) {
    const message = `Encryption key not found outside the OS keyring, and no new key is generated. ${access.reason}`;
    logger.error(message);
    throw new Error(message);
  }
  const generated = crypto.randomBytes(32).toString('hex');
  if (keyring) {
    try {
      keyring.setPassword(generated);
      logger.info('Generated new key and stored in OS keychain');
    } catch {
      try {
        writeKeyToFile(userPath, generated);
        logger.warn({ userPath }, 'Keychain write failed; saved key to file');
      } catch (err) {
        logger.error({ err }, 'Failed to persist generated key');
      }
    }
  } else {
    try {
      writeKeyToFile(userPath, generated);
      logger.info({ userPath }, 'Generated new key');
    } catch (err) {
      logger.error({ err }, 'Failed to persist generated key');
    }
  }
  cached = { value: generated, source: 'generated' };
  return cached.value;
}

/** Diagnostic accessor — returns where the cached key was loaded from. */
export function getKeySource(): KeySource | null {
  return cached?.source ?? null;
}

/** For tests only — wipes the cached key. Does NOT touch keychain or files. */
export function __resetKeyCache(): void {
  cached = null;
}
