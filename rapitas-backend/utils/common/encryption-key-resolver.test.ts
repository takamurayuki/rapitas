/**
 * encryption-key-resolver tests
 *
 * Covers key resolution, and how the result of a child process is read: only the
 * marked line counts, and an unreadable run reports both streams with key values
 * redacted. Does not cover keychain failure modes (see keyring-guard tests).
 */
import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import { closeSync, mkdtempSync, openSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { KEYRING_FD_LIMIT } from './keyring-guard';
import {
  RESULT_MARK,
  readChildResult,
  spawnChild,
  type ChildResult,
  type ChildRun,
} from '../../tests/helpers/key-resolver-child';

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
const LOGGER_PATH = join(import.meta.dir, '..', '..', 'config', 'logger.ts');

/**
 * Resolve the key in a fresh process, so the keyring guard sees that process's
 * descriptors rather than the gate suite's. The child gets a throw-away home so
 * it never reads or creates the user's real key file.
 *
 * @param envKey - ENCRYPTION_KEY for the child, or undefined to unset it / 子プロセスの ENCRYPTION_KEY
 * @returns The child's result and the home it was given / 子の結果と渡したホーム
 * @throws {Error} When the child's result cannot be read / 子の結果が読めないとき
 */
function resolveInFreshProcess(
  envKey: string | undefined,
): ChildResult & { isolatedHome: string; otherLines: number } {
  // The leading newline keeps the mark at the start of a line even after unterminated output.
  const script = `const { resolveEncryptionKey, getKeySource } = await import(${JSON.stringify(RESOLVER_PATH)});
const { writeSync } = await import('fs');
const { homedir } = await import('os');
const { createLogger } = await import(${JSON.stringify(LOGGER_PATH)});
// The resolver logs only on some paths; this line makes every run exercise the shared stdout.
createLogger('key-resolver-child').info('resolving');
const key = resolveEncryptionKey();
const result = { key, source: getKeySource(), home: homedir() };
writeSync(1, '\\n' + ${JSON.stringify(RESULT_MARK)} + JSON.stringify(result) + '\\n');`;
  const isolatedHome = mkdtempSync(join(tmpdir(), 'key-resolver-'));
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    RAPITAS_KEYCHAIN_SERVICE: 'rapitas-test',
    ENCRYPTION_KEY: envKey,
    // The logger writes to stdout asynchronously and can overwrite the result line.
    LOG_LEVEL: 'silent',
  };
  if (envKey === undefined) delete env.ENCRYPTION_KEY;
  // Reproduces the gate suite's descriptor pressure in this process; the child must not see it.
  const held: number[] = [];
  try {
    if (process.platform === 'linux') {
      for (let i = 0; i < KEYRING_FD_LIMIT; i += 1) held.push(openSync('/dev/null', 'r'));
    }
    const run = spawnChild(script, env);
    const result = readChildResult(run);
    const lines = run.stdout.split('\n');
    const otherLines = lines.filter((l) => l && !l.startsWith(RESULT_MARK)).length;
    return { ...result, isolatedHome, otherLines };
  } finally {
    for (const fd of held) closeSync(fd);
    rmSync(isolatedHome, { recursive: true, force: true });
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
    const { key, source, home, isolatedHome } = resolveInFreshProcess('too-short');
    // Booleans and lengths only: a failed matcher on `key` itself would print a real key.
    expect(key === 'too-short').toBe(false);
    expect(key.length).toBe(64);
    expect(source).not.toBe('env');
    expect(home).toBe(isolatedHome);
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
    const { key, home, isolatedHome, otherLines } = resolveInFreshProcess(undefined);
    expect(/^[0-9a-f]{64}$/.test(key)).toBe(true);
    // A log line on the same stdout once overwrote the head of the result line (PR #2036 CI).
    expect(otherLines).toBe(0);
    expect(home).toBe(isolatedHome);
  });
});

// Low-entropy dummies: realistic-looking keys would trip the secret scanner.
const DUMMY_KEY = 'a'.repeat(64);
const MARKED = `${RESULT_MARK}{"key":"${DUMMY_KEY}","source":"generated"}`;
const LOG = '[2026-12-07 09:01:13.900] INFO (encryption-key-resolver): Generated new key';

/** A clean exit with empty streams, overridden per case. */
function childRun(overrides: Partial<ChildRun>): ChildRun {
  return { exitCode: 0, signal: null, stdout: '', stderr: '', ...overrides };
}

/** The failure message of a run that must not be readable. */
function failureOf(run: ChildRun): string {
  try {
    readChildResult(run);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('readChildResult did not fail');
}

describe('reading the child result', () => {
  // The logger writes asynchronously, so a log line can land after the result;
  // reading the last line then failed in CI with "Expected ']'" (2026-12-07).
  test.each([
    ['mark only', `${MARKED}\n`],
    ['log before', `${LOG}\n${MARKED}\n`],
    ['log after', `${MARKED}\n${LOG}\n`],
    ['log both', `${LOG}\n${MARKED}\n${LOG}\n`],
    ['bracket-like noise', `[warn\n{not json\n${MARKED}\n[1,\n{\n`],
    ['CRLF', `${LOG}\r\n${MARKED}\r\n${LOG}\r\n`],
    ['first of two marks', `${MARKED}\n${RESULT_MARK}{"key":"second","source":"env"}\n`],
  ])('reads only the marked line: %s', (_name, stdout) => {
    expect(readChildResult(childRun({ stdout }))).toEqual({ key: DUMMY_KEY, source: 'generated' });
  });

  const noMark = `${LOG}\nsecond log line\n`;
  const marked = `${LOG}\n${RESULT_MARK}{"source":"env"}\n`;
  const stderr = 'warning: first\nwarning: second\n';
  test.each<[string, Partial<ChildRun>]>([
    ['empty output', {}],
    ['no marked line', { stdout: noMark, stderr }],
    ['truncated JSON', { stdout: `${LOG}\n${RESULT_MARK}{"source":"gen\n${LOG}\n`, stderr }],
    ['non-zero exit with a mark', { exitCode: 3, stdout: marked, stderr }],
    ['killed by signal', { exitCode: null, signal: 'SIGKILL', stdout: marked, stderr }],
  ])('fails with both streams: %s', (_name, overrides) => {
    const run = childRun(overrides);
    const message = failureOf(run);
    expect(message).toContain(`exitCode: ${run.exitCode}\nsignal: ${run.signal}\n`);
    expect(message).toContain(`--- stdout ---\n${run.stdout}`);
    expect(message).toContain(`--- stderr ---\n${run.stderr}`);
  });

  const upper = 'A1'.repeat(32);
  const short = 'b'.repeat(63);
  test.each<[string, Partial<ChildRun>, string[], string[]]>([
    ['63 hex', { stdout: `seen ${short}\n` }, [], [`seen ${short}`]],
    ['64 hex', { stdout: `seen ${DUMMY_KEY}\n` }, [DUMMY_KEY], ['seen <redacted-key>']],
    ['65 hex', { stderr: `seen ${'c'.repeat(65)}\n` }, ['c'.repeat(8)], ['seen <redacted-key>']],
    ['uppercase hex', { stderr: `seen ${upper}\n` }, [upper], ['seen <redacted-key>']],
    [
      'truncated key field',
      { stdout: `${RESULT_MARK}{"key":"${'d'.repeat(20)}` },
      ['d'.repeat(20)],
      [`${RESULT_MARK}{"key":"<redacted-key>`],
    ],
    [
      'both streams',
      { exitCode: 1, stdout: `${LOG}\n${MARKED}\n`, stderr: `at ${upper}\ntrace kept\n` },
      [DUMMY_KEY, upper],
      [LOG, '"source":"generated"', 'at <redacted-key>\ntrace kept'],
    ],
  ])('redacts key values: %s', (_name, overrides, hidden, kept) => {
    const message = failureOf(childRun(overrides));
    for (const value of hidden) expect(message).not.toContain(value);
    for (const text of kept) expect(message).toContain(text);
  });

  test('a child that exits non-zero fails with its stdout and stderr', () => {
    const script = `const { writeSync } = await import('fs');
writeSync(1, 'child stdout line\\n');
writeSync(2, 'child stderr line ' + 'e'.repeat(64) + '\\n');
process.exit(3);`;
    const message = failureOf(spawnChild(script, { ...process.env }));
    expect(message).toContain('exitCode: 3');
    expect(message).toContain('child stdout line');
    expect(message).toContain('child stderr line <redacted-key>');
  });
});
