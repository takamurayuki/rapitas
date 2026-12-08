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

/** Prefix of the child's result line; the resolver's log lines share its stdout. */
const RESULT_MARK = 'RESOLVED_KEY_RESULT ';

/**
 * Read the marked result line from the child's stdout. Not the last line: the
 * logger writes asynchronously, so a log line can be flushed after the result.
 *
 * @param stdout - The child's whole stdout / 子プロセスの標準出力
 * @returns The resolved key and its source / 解決したキーとその出所
 * @throws {Error} When no result line was printed / 結果の行が無いとき
 */
function readChildResult(stdout: string): { key: string; source: string | null } {
  const line = stdout.split('\n').find((l) => l.startsWith(RESULT_MARK));
  if (!line) throw new Error(`no result line in child stdout:\n${stdout}`);
  return JSON.parse(line.slice(RESULT_MARK.length));
}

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
console.log(${JSON.stringify(RESULT_MARK)} + JSON.stringify({ key, source: getKeySource() }));`;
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
    return readChildResult(run.stdout.toString());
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

  test('the child result is read even when a log line is flushed after it', () => {
    // The logger writes asynchronously, so "Generated new key" can land after the
    // result; reading the last line then failed in CI with "Expected ']'" (2026-12-07).
    const stdout = [
      `${RESULT_MARK}{"key":"${'a'.repeat(64)}","source":"generated"}`,
      '[2026-12-07 09:01:13.900] INFO (encryption-key-resolver): Generated new key',
      '',
    ].join('\n');
    expect(readChildResult(stdout)).toEqual({ key: 'a'.repeat(64), source: 'generated' });
  });

  test('always resolves to a 64-hex-char key even with no env override', () => {
    const { key } = resolveInFreshProcess(undefined);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});
