/**
 * encryption-key-resolver tests
 *
 * Covers key resolution, and how the result of a child process is read: only the
 * marked line counts, and an unreadable run reports both streams with key values
 * redacted. Does not cover keychain failure modes (see keyring-guard tests).
 */
import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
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

/** Prefix of the child's result line. */
const RESULT_MARK = 'RESOLVED_KEY_RESULT ';

/** Env var naming the file the child writes its result to. */
const RESULT_FILE_ENV = 'KEY_RESOLVER_RESULT_FILE';

/** What a finished child process left behind. */
interface ChildRun {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** Content of the child's result file, when it wrote one. */
  resultText?: string;
}

/** Payload of the marked line; `home` is the child's os.homedir(). */
interface ChildResult {
  key: string;
  source: string | null;
  home?: string;
}

/**
 * Hide key values before child output reaches a test log.
 *
 * @param text - Text that may carry a key / 鍵を含みうる文字列
 * @returns The text with key values replaced, no lines removed / 鍵の値だけ伏せた文字列
 */
function redactKeys(text: string): string {
  return (
    text
      // A `key` field cut off mid-value is shorter than 64 digits but still secret.
      .replace(/("key"\s*:\s*")[0-9a-fA-F]+/g, '$1<redacted-key>')
      .replace(/[0-9a-fA-F]{64,}/g, '<redacted-key>')
  );
}

/**
 * Read the marked result line from a child run. Not the last line: the logger
 * writes asynchronously, so a log line can be flushed after the result.
 *
 * @param run - The finished child process / 終了した子プロセス
 * @returns The payload of the first marked line / 最初の目印の行の内容
 * @throws {Error} On abnormal exit, no marked line, or a marked line that is not
 * JSON; carries both streams, redacted / 異常終了・目印なし・JSON でないとき
 */
function readChildResult(run: ChildRun): ChildResult {
  const fail = (reason: string): Error =>
    new Error(
      redactKeys(
        `${reason}\nexitCode: ${run.exitCode}\nsignal: ${run.signal}\n` +
          `--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`,
      ),
    );
  if (run.exitCode !== 0) throw fail('child exited abnormally');
  // NOTE: The result file wins over stdout — the logger shares stdout and once
  // overwrote the start of the result there (CI, 2026-12-08).
  const source = run.resultText ?? run.stdout;
  const line = source.split('\n').find((l) => l.startsWith(RESULT_MARK));
  if (!line) throw fail('no result line from the child');
  try {
    return JSON.parse(line.slice(RESULT_MARK.length));
  } catch {
    // The parser's message is dropped on purpose: it can quote part of the key.
    throw fail('result line is not JSON');
  }
}

/**
 * Run a script in a fresh Bun process and capture both streams.
 *
 * @param script - Source passed to `bun -e` / 子で実行するソース
 * @param env - The child's whole environment / 子の環境変数
 * @param resultFile - File the child may write its result to / 子が結果を書くファイル
 * @returns Exit status, output and the result file's content / 終了状態・出力・結果ファイルの内容
 */
function spawnChild(
  script: string,
  env: Record<string, string | undefined>,
  resultFile?: string,
): ChildRun {
  // NOTE: No exit-code assertion here — it failed without showing the child's
  // output. readChildResult judges the exit code and reports both streams.
  const run = Bun.spawnSync([process.execPath, '-e', script], {
    env: resultFile ? { ...env, [RESULT_FILE_ENV]: resultFile } : env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: run.exitCode,
    signal: run.signalCode ?? null,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
    resultText: resultFile && existsSync(resultFile) ? readFileSync(resultFile, 'utf8') : undefined,
  };
}

/**
 * Resolve the key in a fresh process, so the keyring guard sees that process's
 * descriptors rather than the gate suite's. The child gets a throw-away home so
 * it never reads or creates the user's real key file.
 *
 * @param envKey - ENCRYPTION_KEY for the child, or undefined to unset it / 子プロセスの ENCRYPTION_KEY
 * @returns The child's result and the home it was given / 子の結果と渡したホーム
 * @throws {Error} When the child's result cannot be read / 子の結果が読めないとき
 */
function resolveInFreshProcess(envKey: string | undefined): ChildResult & { isolatedHome: string } {
  // The result goes to its own file: stdout belongs to the resolver's logger.
  const script = `const { resolveEncryptionKey, getKeySource } = await import(${JSON.stringify(RESOLVER_PATH)});
const { writeFileSync } = await import('fs');
const { homedir } = await import('os');
const key = resolveEncryptionKey();
const result = { key, source: getKeySource(), home: homedir() };
writeFileSync(process.env.${RESULT_FILE_ENV}, ${JSON.stringify(RESULT_MARK)} + JSON.stringify(result) + '\\n');`;
  const isolatedHome = mkdtempSync(join(tmpdir(), 'key-resolver-'));
  // Outside the child's home, so the resolver never sees it as a key file.
  const resultDir = mkdtempSync(join(tmpdir(), 'key-resolver-result-'));
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    RAPITAS_KEYCHAIN_SERVICE: 'rapitas-test',
    ENCRYPTION_KEY: envKey,
  };
  if (envKey === undefined) delete env.ENCRYPTION_KEY;
  // Reproduces the gate suite's descriptor pressure in this process; the child must not see it.
  const held: number[] = [];
  try {
    if (process.platform === 'linux') {
      for (let i = 0; i < KEYRING_FD_LIMIT; i += 1) held.push(openSync('/dev/null', 'r'));
    }
    const run = spawnChild(script, env, join(resultDir, 'result.txt'));
    return { ...readChildResult(run), isolatedHome };
  } finally {
    for (const fd of held) closeSync(fd);
    rmSync(isolatedHome, { recursive: true, force: true });
    rmSync(resultDir, { recursive: true, force: true });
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
    const { key, home, isolatedHome } = resolveInFreshProcess(undefined);
    expect(/^[0-9a-f]{64}$/.test(key)).toBe(true);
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

  // The logger and the result once shared stdout; a log line then overwrote the
  // start of the result in CI (2026-12-08, PR #2036: stdout was the log line
  // followed by the tail `:"/tmp/key-resolver-…"}`). The result now has its own file.
  test('reads the result file even when stdout lost the marked line', () => {
    const clobbered = `${LOG}\n:"/tmp/key-resolver-x"}\n`;
    const run = childRun({ stdout: clobbered, resultText: `${MARKED}\n` });
    expect(readChildResult(run)).toEqual({ key: DUMMY_KEY, source: 'generated' });
  });

  test('a real child writes its result to the file and nothing marked to stdout', () => {
    const script = `const { writeFileSync } = await import('fs');
writeFileSync(process.env.${RESULT_FILE_ENV}, ${JSON.stringify(MARKED)} + '\\n');
process.stdout.write('noise only\\n');`;
    const dir = mkdtempSync(join(tmpdir(), 'key-resolver-'));
    try {
      const run = spawnChild(script, { ...process.env }, join(dir, 'result.txt'));
      expect(run.stdout.includes(RESULT_MARK)).toBe(false);
      expect(readChildResult(run)).toEqual({ key: DUMMY_KEY, source: 'generated' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
