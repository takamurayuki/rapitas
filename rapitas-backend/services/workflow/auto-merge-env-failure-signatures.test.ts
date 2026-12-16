/**
 * auto-merge-env-failure-signatures テスト
 *
 * 既知の環境要因（apt-get タイムアウト）のログだけが印に当たり、
 * テスト失敗・型エラー・lint のログは当たらないことを固定する。
 */
import { describe, test, expect } from 'bun:test';
import {
  ENV_FAILURE_SIGNATURES,
  matchEnvFailureSignature,
  type EnvFailureSignature,
} from './auto-merge-env-failure-signatures';

const STEP = 'Install system dependencies';
const line = (step: string, text: string) =>
  `Build (ubuntu-latest)\t${step}\t2026-11-24T10:00:00.0000000Z ${text}`;

const APT_TIMEOUT_LOG = [
  line(STEP, 'Reading package lists...'),
  line(STEP, 'E: Failed to fetch http://archive.ubuntu.com/ubuntu/pool/main/x.deb'),
  line(STEP, 'apt-get install failed after 2 attempts.'),
  line(STEP, '##[error]Process completed with exit code 124.'),
].join('\n');

describe('matchEnvFailureSignature — 当たるログ', () => {
  test('apt-get タイムアウト（工程名 + failed after + exit code 124）は当たる', () => {
    const hit = matchEnvFailureSignature(APT_TIMEOUT_LOG);
    expect(hit?.id).toBe('apt-install-timeout');
  });
});

describe('matchEnvFailureSignature — 実工程名の接尾辞', () => {
  const ubuntu = 'Install system dependencies (Ubuntu)';
  const log = (step: string) =>
    [
      line(step, 'apt-get install failed after 2 attempts.'),
      line(step, '##[error]Process completed with exit code 124.'),
    ].join('\n');

  test('括弧つき接尾辞の実工程（tauri-build.yml）も当たる', () => {
    expect(matchEnvFailureSignature(log(ubuntu))?.id).toBe('apt-install-timeout');
  });

  test('括弧の前に空白が無くても、同名の後ろが括弧なら当たる', () => {
    expect(matchEnvFailureSignature(log('Install system dependencies(Ubuntu)'))).not.toBeNull();
  });

  test('類似名の別工程（括弧でない後置き・前置き）は当たらない', () => {
    expect(matchEnvFailureSignature(log('Install system dependencies later'))).toBeNull();
    expect(matchEnvFailureSignature(log('Do not Install system dependencies'))).toBeNull();
    expect(matchEnvFailureSignature(log('Install system dependencies (Ubuntu) extra'))).toBeNull();
  });
});

describe('matchEnvFailureSignature — 当たらないログ', () => {
  test('テスト失敗のログは当たらない', () => {
    const log = [
      line('Run tests', '(fail) services > foo > bar'),
      line('Run tests', '3 fail'),
      line('Run tests', '##[error]Process completed with exit code 1.'),
    ].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('型エラーのログは当たらない', () => {
    const log = [
      line('Type check', "error TS2322: Type 'string' is not assignable to type 'number'."),
      line('Type check', '##[error]Process completed with exit code 2.'),
    ].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('lint のログは当たらない', () => {
    const log = [
      line('Lint', '/src/a.ts  12:3  error  no-unused-vars'),
      line('Lint', '##[error]Process completed with exit code 1.'),
    ].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('工程名が違う場合は当たらない', () => {
    const log = [
      line('Run tests', 'apt-get install failed after 2 attempts.'),
      line('Run tests', '##[error]Process completed with exit code 124.'),
    ].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('exit code が 124 以外なら当たらない', () => {
    const log = [
      line(STEP, 'apt-get install failed after 2 attempts.'),
      line(STEP, '##[error]Process completed with exit code 100.'),
    ].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('exit code 1240 のような部分一致では当たらない', () => {
    const log = [
      line(STEP, 'apt-get install failed after 2 attempts.'),
      line(STEP, '##[error]Process completed with exit code 1240.'),
    ].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('failed after が無い apt の失敗は当たらない', () => {
    const log = [
      line(STEP, 'E: Unable to locate package foo'),
      line(STEP, '##[error]Process completed with exit code 124.'),
    ].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('空ログ・空白のみは当たらない', () => {
    expect(matchEnvFailureSignature('')).toBeNull();
    expect(matchEnvFailureSignature('  \n \n')).toBeNull();
  });
});

describe('ENV_FAILURE_SIGNATURES — 拡張性', () => {
  test('一覧に別の印を渡すとその印で当たる', () => {
    const extra: EnvFailureSignature = {
      id: 'dummy',
      matches: (log) => log.includes('ECONNRESET'),
    };
    expect(matchEnvFailureSignature('npm ERR! ECONNRESET', [extra])?.id).toBe('dummy');
    expect(matchEnvFailureSignature('npm ERR! ECONNRESET')).toBeNull();
  });

  test('既定の一覧は apt の印を含む', () => {
    expect(ENV_FAILURE_SIGNATURES.map((s) => s.id)).toContain('apt-install-timeout');
  });
});

const EM = '\u2014';
const frozen = (step: string, text: string) =>
  `Frozen Install Verification\t${step}\t2026-12-16T10:00:00.0000000Z ${text}`;
const TARBALL_FOR = 'error: Fail extracting tarball for "@prisma/client"';
const TARBALL_FROM = 'error: Fail extracting tarball from @prisma/client';

describe('frozen install の tarball 展開失敗の印', () => {
  test('Backend の手順で for / from 両形の行があれば当たる', () => {
    for (const text of [TARBALL_FOR, TARBALL_FROM]) {
      const log = [
        frozen(`Backend ${EM} frozen install`, text),
        frozen(`Backend ${EM} frozen install`, 'error: install script failed'),
      ].join('\n');
      expect(matchEnvFailureSignature(log)?.id).toBe('frozen-install-tarball-extract');
    }
  });

  test('frozen install ignores the same line in another step', () => {
    const log = frozen('Run backend tests', TARBALL_FOR);
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('frozen install ignores lockfile frozen error', () => {
    const log = frozen(
      `Backend ${EM} frozen install`,
      'error: lockfile had changes, but lockfile is frozen',
    );
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test('frozen install is Backend only', () => {
    for (const step of [`Frontend ${EM} frozen install`, `Desktop ${EM} frozen install`]) {
      expect(matchEnvFailureSignature(frozen(step, TARBALL_FOR))).toBeNull();
    }
  });

  test('step name uses the em dash', () => {
    expect(matchEnvFailureSignature(frozen('Backend - frozen install', TARBALL_FOR))).toBeNull();
  });
});

const IDLE_NAME = 'a command that keeps printing is not stopped by the idle limit';
const IDLE_STEP = 'Test the root script tools (Windows)';
const win = (text: string) =>
  `Check Rust Code (Windows)\t${IDLE_STEP}\t2026-12-16T10:00:00.0000000Z ${text}`;

describe('idle テストの単独失敗の印', () => {
  test('idle signature matches a single failure in spec format', () => {
    const log = [win(`\u2716 ${IDLE_NAME} (5012ms)`), win('\u2139 fail 1')].join('\n');
    expect(matchEnvFailureSignature(log)?.id).toBe('root-script-idle-test-flake');
  });

  test('idle signature matches a single failure in TAP format', () => {
    const log = [win(`not ok 7 - ${IDLE_NAME}`), win('# fail 1')].join('\n');
    expect(matchEnvFailureSignature(log)?.id).toBe('root-script-idle-test-flake');
  });

  test('idle signature rejects fail 2 and fail 10', () => {
    for (const n of ['2', '10', '12']) {
      const log = [win(`\u2716 ${IDLE_NAME}`), win(`\u2139 fail ${n}`)].join('\n');
      expect(matchEnvFailureSignature(log)).toBeNull();
    }
  });

  test('失敗数の行が無い・別のテスト名・テスト名の行が無い場合は当たらない', () => {
    expect(matchEnvFailureSignature(win(`\u2716 ${IDLE_NAME}`))).toBeNull();
    expect(
      matchEnvFailureSignature([win('\u2716 some other test'), win('\u2139 fail 1')].join('\n')),
    ).toBeNull();
    expect(matchEnvFailureSignature(win('\u2139 fail 1'))).toBeNull();
  });

  test('同じ失敗行が重複（末尾の要約）しても当たる', () => {
    const log = [
      win(`\u2716 ${IDLE_NAME} (5012ms)`),
      win('\u2139 fail 1'),
      win('\u2716 failing tests:'),
      win(`\u2716 ${IDLE_NAME} (5012ms)`),
    ].join('\n');
    expect(matchEnvFailureSignature(log)?.id).toBe('root-script-idle-test-flake');
  });

  test('空ログは当たらない', () => {
    expect(matchEnvFailureSignature('')).toBeNull();
  });

  test.each([
    ['Linux の手順', 'Test the root script tools (Linux)'],
    ['macOS の手順', 'Test the root script tools (macOS)'],
    ['接尾辞なしの手順', 'Test the root script tools'],
  ])('idle signature is Windows only: %s', (_n, step) => {
    const l = (t: string) => `Check\t${step}\t2026-12-16T10:00:00Z ${t}`;
    const log = [l(`\u2716 ${IDLE_NAME}`), l('\u2139 fail 1')].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });

  test.each([
    ['fail 1 と fail 2 が同居', [`\u2716 ${IDLE_NAME}`, '\u2139 fail 1', '\u2139 fail 2']],
    ['別テストの失敗と fail 1', [`\u2716 ${IDLE_NAME}`, '\u2716 another test', '\u2139 fail 1']],
    ['fail 1 と fail 10 が同居', [`\u2716 ${IDLE_NAME}`, '\u2139 fail 1', '# fail 10']],
    ['別 TAP の失敗が同居', [`not ok 3 - ${IDLE_NAME}`, 'not ok 4 - other', '# fail 1']],
  ])('idle signature rejects mixed failures: %s', (_n, texts) => {
    expect(matchEnvFailureSignature(texts.map(win).join('\n'))).toBeNull();
  });

  test.each([
    [`\u2716 ${IDLE_NAME} regression (5012ms)`, '\u2139 fail 1'],
    [`not ok 7 - ${IDLE_NAME} with invalid options`, '# fail 1'],
  ])('idle signature rejects a longer test name: %s', (name, count) => {
    expect(matchEnvFailureSignature([win(name), win(count)].join('\n'))).toBeNull();
  });

  test('idle signature ignores same failure in another step', () => {
    const other = (text: string) => `Build\tRun tests\t2026-12-16T10:00:00Z ${text}`;
    const log = [other(`\u2716 ${IDLE_NAME}`), other('\u2139 fail 1')].join('\n');
    expect(matchEnvFailureSignature(log)).toBeNull();
  });
});
