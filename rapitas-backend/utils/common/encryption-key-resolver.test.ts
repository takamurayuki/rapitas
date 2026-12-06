import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import { closeSync, openSync } from 'fs';
import { join } from 'path';
import { KEYRING_FD_LIMIT } from './keyring-guard';

// CRITICAL: route any keychain interaction this file triggers into a
// throw-away service. Without this override, a test run with no
// ENCRYPTION_KEY set falls through to the REAL OS keychain entry
// (service="rapitas", account="encryption-key") that the actual running app
// uses for its master DB-encryption key — confirmed present on dev machines
// via `cmdkey /list`. On a machine where that entry does not exist (e.g. a
// fresh CI runner), the same fallthrough would instead GENERATE a brand-new
// key and persist it into the real keychain/file as a side effect of
// running tests. Matches the existing safety pattern in
// tests/utils/encryption-key-resolver.test.ts.
process.env.RAPITAS_KEYCHAIN_SERVICE = 'rapitas-test';

const { resolveEncryptionKey, getKeySource, __resetKeyCache } =
  await import('./encryption-key-resolver');

const originalKey = process.env.ENCRYPTION_KEY;
const RESOLVER_PATH = join(import.meta.dir, 'encryption-key-resolver.ts');

/**
 * Resolve the key in a fresh process, so the keyring guard sees that process's
 * descriptors rather than the gate suite's.
 *
 * @param envKey - ENCRYPTION_KEY for the child, or undefined to unset it / 子プロセスの ENCRYPTION_KEY
 * @returns The resolved key and its source / 解決したキーとその出所
 */
function resolveInFreshProcess(envKey: string | undefined): { key: string; source: string | null } {
  const script = `const { resolveEncryptionKey, getKeySource } = await import(${JSON.stringify(RESOLVER_PATH)});
const key = resolveEncryptionKey();
console.log(JSON.stringify({ key, source: getKeySource() }));`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    RAPITAS_KEYCHAIN_SERVICE: 'rapitas-test',
    ENCRYPTION_KEY: envKey,
  };
  if (envKey === undefined) delete env.ENCRYPTION_KEY;
  // Reproduces the gate suite's descriptor pressure in this process; the child must not see it.
  const held: number[] = [];
  if (process.platform === 'linux') {
    for (let i = 0; i < KEYRING_FD_LIMIT; i += 1) held.push(openSync('/dev/null', 'r'));
  }
  try {
    const run = Bun.spawnSync([process.execPath, '-e', script], { env, stderr: 'pipe' });
    expect(run.exitCode).toBe(0);
    const lines = run.stdout.toString().trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  } finally {
    for (const fd of held) closeSync(fd);
  }
}

/** Wipe any throw-away keychain entry written by the resolver during tests. */
function clearTestKeychainEntry() {
  try {
    const mod = require('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
    new mod.Entry('rapitas-test', 'encryption-key').deletePassword();
  } catch {
    /* no entry to delete / keyring unavailable on this platform */
  }
}

beforeEach(() => {
  __resetKeyCache();
});

afterEach(() => {
  if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalKey;
  __resetKeyCache();
  clearTestKeychainEntry();
});

describe('resolveEncryptionKey / getKeySource', () => {
  test('getKeySource returns null before resolveEncryptionKey has been called', () => {
    expect(getKeySource()).toBeNull();
  });

  test('resolves and reports "env" when a valid 64-char ENCRYPTION_KEY is set', () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    expect(resolveEncryptionKey()).toBe('a'.repeat(64));
    expect(getKeySource()).toBe('env');
  });

  // NOTE: The two fall-through cases run in a fresh process. In the gate suite
  // (~160 files in one process) the descriptor count passes 1024 on Linux CI,
  // the keyring guard then refuses by design, and these cases failed for
  // unrelated PRs and on develop (2026-12-06, PR #1986).
  test('ignores an ENCRYPTION_KEY of the wrong length and falls through', () => {
    const { key, source } = resolveInFreshProcess('too-short');
    expect(key).not.toBe('too-short');
    expect(key).toHaveLength(64);
    expect(source).not.toBe('env');
  });

  test('caches the resolved key across repeated calls', () => {
    process.env.ENCRYPTION_KEY = 'b'.repeat(64);
    const first = resolveEncryptionKey();
    process.env.ENCRYPTION_KEY = 'c'.repeat(64); // changing env after first resolution
    const second = resolveEncryptionKey();
    expect(second).toBe(first); // still the cached value, env change ignored
  });

  test('__resetKeyCache clears the cache so a new env value takes effect', () => {
    process.env.ENCRYPTION_KEY = 'd'.repeat(64);
    const first = resolveEncryptionKey();
    __resetKeyCache();
    process.env.ENCRYPTION_KEY = 'e'.repeat(64);
    const second = resolveEncryptionKey();
    expect(second).not.toBe(first);
    expect(second).toBe('e'.repeat(64));
  });

  test('always resolves to a 64-hex-char key even with no env override', () => {
    const { key } = resolveInFreshProcess(undefined);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});
