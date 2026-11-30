/**
 * windows-process-priority.test
 *
 * Which shell launches use `start` and which use the relay, the relay request,
 * and the fixed relay code run against fakes (task 1577). Nothing is spawned,
 * so it runs on every OS.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { buildWindowsShellLaunch } from '../windows-process-priority';
import {
  BOOTSTRAP_CODE,
  BOOTSTRAP_FAILURE_EXIT,
  REQUEST_CHUNK_LENGTH,
  buildBootstrapLaunch,
} from '../windows-shell-priority-bootstrap';

const COMSPEC = 'C:\\WINDOWS\\system32\\cmd.exe';
const KEYS = ['ComSpec', 'SystemRoot', 'ERRORLEVEL'] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  setEnv('ComSpec', COMSPEC);
  setEnv('SystemRoot', 'C:\\WINDOWS');
});
afterEach(() => {
  for (const key of KEYS) setEnv(key, saved[key]);
});

const PREFIX = `start "" /b /wait /belownormal ${COMSPEC} /d /s /c ^"`;
const SUFFIX = '^" & call exit %^errorlevel%';
const wrapped = (escaped: string) => `${PREFIX}${escaped}${SUFFIX}`;
const build = (command: string, options: object = { shell: true }) =>
  buildWindowsShellLaunch(command, [], { env: {}, ...options } as { shell: true });
const relayed = (launch: { file: string }) => launch.file === process.execPath;

describe('start を使う単純な形', () => {
  test.each([
    ['記号なし', 'bun run lint', 'bun run lint'],
    ['引用符', 'bunx eslint "a.ts"', 'bunx eslint ^"a.ts^"'],
    ['引用したパス', '"C:\\a b\\x.exe" --k=v,w', '^"C:\\a b\\x.exe^" --k=v,w'],
    ['非 ASCII と末尾の円記号', 'dir 日本語 C:\\', 'dir 日本語 C:\\'],
    ['空の引用', 'a ""', 'a ^"^"'],
  ])('%s', (_name, command, escaped) => {
    const options = { shell: true as const, env: {} };
    expect(buildWindowsShellLaunch(command, [], options)).toEqual({
      file: wrapped(escaped),
      args: [],
      options,
    });
  });

  test('args は空白で結合する', () => {
    expect(buildWindowsShellLaunch('bun', ['run', 'x'], { shell: true, env: {} }).file).toBe(
      wrapped('bun run x'),
    );
  });

  test('組み立て後が8100文字ちょうどは start、8101文字は中継', () => {
    const room = 8100 - wrapped('').length;
    expect(build('a'.repeat(room)).file).toHaveLength(8100);
    expect(relayed(build('a'.repeat(room + 1)))).toBe(true);
  });

  test('ComSpec が無ければ SystemRoot の標準パスを使う', () => {
    delete process.env.ComSpec;
    process.env.SystemRoot = 'D:\\Win';
    expect(build('ver').file).toContain(' D:\\Win\\System32\\cmd.exe /d /s /c ');
  });
});

describe('中継を使う形', () => {
  test.each([
    ['LF', 'echo a\necho b'],
    ['CR', 'echo a \recho b'],
    ['CRLF', 'echo a\r\necho b'],
    ['部分文字列', 'echo %PATH:~0,3%'],
    ['置換', 'echo %V:a=b%'],
    ['%VAR%', 'echo %V%'],
    ['引用内の %', 'a "%V%"'],
    ['!', 'echo !x!'],
    ['^', 'a ^"b'],
    ['&&', 'a && b'],
    ['パイプ', 'a | b'],
    ['リダイレクト', 'ver >nul'],
    ['括弧', 'a (b)'],
    ['引用内の記号', 'a "x&y"'],
    ['閉じない引用', 'a "b'],
    ['タブ', 'a\tb'],
    ['先頭の空白', ' ver'],
    ['空', ''],
  ])('%s', (_name, command) => {
    expect(relayed(build(command))).toBe(true);
  });

  test.each([
    'C:\\Program Files\\cmd.exe',
    'C:\\a&b\\cmd.exe',
    'D:\\tools\\cmd.exe',
    'cmd.exe',
    '',
  ])('標準でない ComSpec %p', (value) => {
    process.env.ComSpec = value;
    expect(relayed(build('ver'))).toBe(true);
  });

  test('文字列の shell と、大文字小文字を問わない ERRORLEVEL', () => {
    expect(relayed(build('ver', { shell: COMSPEC }))).toBe(true);
    expect(relayed(build('ver', { shell: true, env: { ErrorLevel: '9' } }))).toBe(true);
    process.env.ERRORLEVEL = '9';
    expect(relayed(buildWindowsShellLaunch('ver', [], { shell: true }))).toBe(true);
  });
});

/** Decode the request the relay will read. */
function requestOf(env: Record<string, string | undefined>) {
  const count = Number(env.RAPITAS_SHELL_BOOTSTRAP_COUNT);
  const parts = Array.from({ length: count }, (_, i) => env[`RAPITAS_SHELL_BOOTSTRAP_${i}`]!);
  return { parts, request: JSON.parse(Buffer.from(parts.join(''), 'base64').toString('utf8')) };
}

describe('中継の起動内容', () => {
  test('固定コードとデータを分け、対象の指定は要求にそのまま入る', () => {
    const target = {
      Path: 'p',
      NODE_OPTIONS: '--x',
      BUN_FLAG: '1',
      RAPITAS_SHELL_BOOTSTRAP_0: 'x',
    };
    const options = {
      shell: 'C:\\x\\sh.exe',
      env: target,
      cwd: process.cwd(),
      argv0: 'zero',
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: 'pipe' as const,
    };
    const launch = buildBootstrapLaunch('echo "a"\nb', ['c d'], options);
    expect(launch.args).toEqual(['--no-env-file', '-e', BOOTSTRAP_CODE]);
    expect(launch.options).toMatchObject({ shell: false, windowsHide: true, stdio: 'pipe' });
    expect(launch.options).not.toHaveProperty('argv0');
    expect(launch.options).not.toHaveProperty('windowsVerbatimArguments');
    expect(launch.options.cwd).not.toBe(process.cwd());
    const env = launch.options.env as Record<string, string>;
    expect(env).toMatchObject({ Path: 'p', BUN_BE_BUN: '1' });
    expect(env).not.toHaveProperty('NODE_OPTIONS');
    expect(env).not.toHaveProperty('BUN_FLAG');
    const { request } = requestOf(env);
    expect(request).toMatchObject({ priority: 10, file: 'echo "a"\nb', args: ['c d'] });
    expect(request.options).toEqual({
      shell: 'C:\\x\\sh.exe',
      cwd: process.cwd(),
      env: target,
      windowsHide: true,
      argv0: 'zero',
      windowsVerbatimArguments: true,
    });
    expect(target).toHaveProperty('RAPITAS_SHELL_BOOTSTRAP_0', 'x'); // input is not mutated
  });

  test('中継の名前と大小文字違いの利用者変数も元の対象環境へ復元する', () => {
    const target = {
      rapitas_shell_bootstrap_count: 'user-count',
      Rapitas_Shell_Bootstrap_0: 'user-data',
      RAPITAS_SHELL_BOOTSTRAP_CUSTOM: '利用者の値',
      bun_be_bun: 'user-runtime',
    };
    const launch = buildBootstrapLaunch('ver >nul', [], { shell: true, env: target });
    const env = launch.options.env as Record<string, string>;
    expect(Object.keys(env).filter((key) => /^rapitas_shell_bootstrap_count$/i.test(key))).toEqual([
      'RAPITAS_SHELL_BOOTSTRAP_COUNT',
    ]);
    const { request } = requestOf(env);
    expect(request.options.env).toEqual(target);
    const run = runRelay(env, { get: () => 10 });
    expect(run.spawned[0]?.[2]).toMatchObject({ env: target });
  });

  test('存在しない cwd は外側に残し、起動の失敗を呼び出し元へ返す', () => {
    const launch = buildBootstrapLaunch('ver', [], { shell: true, cwd: 'Z:\\no\\such', env: {} });
    expect(launch.options.cwd).toBe('Z:\\no\\such');
  });

  test('1変数の上限を超える要求は分割し、結合すると元に戻る', () => {
    const command = 'a'.repeat(REQUEST_CHUNK_LENGTH * 2);
    const launch = buildBootstrapLaunch(command, [], { shell: true, env: {} });
    const { parts, request } = requestOf(launch.options.env as Record<string, string>);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every((p) => p.length <= REQUEST_CHUNK_LENGTH)).toBe(true);
    expect(request.file).toBe(command);
  });
});

/** Run the fixed relay code with a fake `os`, `child_process` and `process`. */
function runRelay(env: Record<string, string>, os: { set?: () => void; get: () => number }) {
  const spawned: unknown[][] = [];
  const exits: number[] = [];
  const handlers: Record<string, (value: unknown) => void> = {};
  const fakeRequire = (name: string) =>
    name === 'node:os'
      ? { setPriority: os.set ?? (() => {}), getPriority: os.get }
      : {
          spawn: (...a: unknown[]) => {
            spawned.push(a);
            return { on: (e: string, f: (v: unknown) => void) => (handlers[e] = f) };
          },
        };
  const fakeProcess = {
    env,
    exit: (code: number) => exits.push(code),
    stderr: { write: () => true },
  };
  new Function('require', 'process', BOOTSTRAP_CODE)(fakeRequire, fakeProcess);
  return { spawned, exits, handlers, env };
}

describe('固定の中継コード', () => {
  const launchEnv = (command: string) =>
    buildBootstrapLaunch(command, [], { shell: true, env: { A: '1' } }).options.env as Record<
      string,
      string
    >;

  test('優先度を確認してから元のシェルを1回起動し、終了値を返す', () => {
    const run = runRelay(launchEnv('a && b'), { get: () => 10 });
    expect(run.spawned).toHaveLength(1);
    const [file, args, options] = run.spawned[0]!;
    expect([file, args]).toEqual(['a && b', []]);
    expect(options).toMatchObject({ shell: true, stdio: 'inherit', env: { A: '1' } });
    expect(run.env.ComSpec).toBe(COMSPEC);
    run.handlers.exit!(7);
    run.handlers.exit!(null);
    expect(run.exits).toEqual([7, 1]);
  });

  test.each([
    [
      '設定が拒否',
      {
        set: () => {
          throw new Error('EPERM');
        },
        get: () => 10,
      },
    ],
    ['確認値が不一致', { get: () => 0 }],
  ])('%s: 対象は起動せず失敗で終わる', (_name, os) => {
    const run = runRelay(launchEnv('ver >nul'), os);
    expect(run.spawned).toHaveLength(0);
    expect(run.exits).toEqual([BOOTSTRAP_FAILURE_EXIT]);
  });

  test('要求が欠けていれば起動せず失敗で終わる', () => {
    const env = launchEnv('ver >nul');
    delete env.RAPITAS_SHELL_BOOTSTRAP_0;
    const run = runRelay(env, { get: () => 10 });
    expect(run.spawned).toHaveLength(0);
    expect(run.exits).toEqual([BOOTSTRAP_FAILURE_EXIT]);
  });
});
