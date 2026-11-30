/**
 * process-priority.shell-compat.live.test
 *
 * Real Windows round-trips through the shared launcher. Every expectation must
 * hold both before and after the launcher change, so only its public API is
 * used (task 1577). The ownership cases of the stop helper run on every OS.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { killProcessTree } from '../verification/verify-command-runner';
import {
  escapeWindowsShellArg,
  escapeWindowsShellArgForTarget,
} from '../../../utils/common/windows-shell-escape';
import {
  CASE_VALUE,
  EXIT_CASES,
  isAlive as alive,
  missingCwdShape,
  RUNTIME,
  SHAPES,
  createWorkspace,
  runShape,
  startTree,
  waitFor,
  type Workspace,
} from './windows-priority-cases';
import {
  fakeHold,
  fakeOwnedTree,
  stopOwnedTree,
  type FakeRow,
  type HeldProcess,
  type Notice,
  type OwnedTree,
} from './windows-priority-process-fixture';

const WINDOWS = process.platform === 'win32';
const saved: Record<string, string | undefined> = {};
let ws: Workspace;

beforeAll(() => {
  if (!WINDOWS) return;
  for (const key of ['RAPITAS_VERIFY_QUIET', 'RAPITAS_KILL_AUDIT_DIR', CASE_VALUE]) {
    saved[key] = process.env[key];
  }
  delete process.env.RAPITAS_VERIFY_QUIET;
  ws = createWorkspace();
  process.env.RAPITAS_KILL_AUDIT_DIR = ws.dir;
  process.env[CASE_VALUE] = 'expanded';
}, 60_000);

afterAll(() => {
  if (!WINDOWS) return;
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  ws.remove();
});

const run = (command: string, input?: string) => runShape(ws, command, { input });

async function argvOf(command: string): Promise<string[]> {
  const res = await run(command);
  expect(res.code).toBe(0);
  return JSON.parse(res.stdout) as string[];
}

describe.skipIf(!WINDOWS)('シェル経由の起動の互換性', () => {
  test.each(EXIT_CASES)(
    '終了コード: %s',
    async (_name, command, expected) => {
      expect((await run(command)).code).toBe(expected);
    },
    20_000,
  );

  test.each(SHAPES.map((shape) => [shape.name, shape] as const))(
    '形状ごとの終了コードと出力: %s',
    async (_name, shape) => {
      const res = await runShape(ws, shape.command(`${RUNTIME} observe.js 3`), { shape });
      expect(res.code).toBe(3);
      const lines = res.stdout.trim().split(/\r?\n/);
      expect(lines).toHaveLength(1);
      expect(Object.keys(JSON.parse(lines[0]!))).toEqual(['shells', 'body', 'grandchild']);
    },
    30_000,
  );

  test.each([
    ['通常形状', `${RUNTIME} echo.js`],
    ['例外形状', `ver >nul && ${RUNTIME} echo.js`],
  ])(
    'stdin と stderr: %s で日本語を含む約100KBが往復し一致する',
    async (_name, command) => {
      const input = '日本語の入力 stdin 往復 & | < > ^ %PATH% !\n'.repeat(1800);
      expect(Buffer.byteLength(input)).toBeGreaterThan(90_000);
      const res = await run(command, input);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(input);
      expect(res.stderr).toBe('echo-stderr 日本語\n');
    },
    30_000,
  );

  test('引数: 空白・引用符・末尾の円記号・記号をエスケープして渡す', async () => {
    const args = [
      'with space',
      'qu"ote',
      'trail\\',
      '& | < > ^ % ! ( ) , ; =',
      `%${CASE_VALUE}%`,
      '%RAPITAS_CASE_UNDEFINED%',
      '100%',
      '日本語 引数',
      '',
    ];
    // One cmd.exe parse reaches a native executable, hence one caret layer.
    const escaped = args.map((a) => escapeWindowsShellArgForTarget(process.execPath, a));
    expect(await argvOf(`${RUNTIME} argv.js ${escaped.join(' ')}`)).toEqual(args);
  }, 20_000);

  test('引数: 引用符の中の記号と、定義済み・未定義の %VAR%', async () => {
    const command = `${RUNTIME} argv.js "a b" "x&y|z<w>v" "c^d" "(e),;=" "%${CASE_VALUE}%" "%RAPITAS_CASE_UNDEFINED%" "50%" "!x!"`;
    expect(await argvOf(command)).toEqual([
      'a b',
      'x&y|z<w>v',
      'c^d',
      '(e),;=',
      'expanded',
      '%RAPITAS_CASE_UNDEFINED%',
      '50%',
      '!x!',
    ]);
  }, 20_000);

  test('引数: 引用符の外の ^ と %VAR%、単純な引数と引用だけの通常形状', async () => {
    expect(await argvOf(`${RUNTIME} argv.js a^&b %${CASE_VALUE}% %errorlevel%`)).toEqual([
      'a&b',
      'expanded',
      '0',
    ]);
    expect(await argvOf(`${RUNTIME} argv.js --k=v,w "a b" x"y z" "末尾\\\\" ""`)).toEqual([
      '--k=v,w',
      'a b',
      'xy z',
      '末尾\\',
      '',
    ]);
  }, 20_000);

  test('シェル構文: &&・パイプ・リダイレクト', async () => {
    const res = await run(
      `echo first> out.txt && type out.txt && echo second| ${RUNTIME} echo.js && ${RUNTIME} exit.js 0`,
    );
    expect(res.code).toBe(0);
    expect(res.stdout.replace(/[ \r]/g, '')).toBe('first\nsecond\n');
    expect(readFileSync(join(ws.dir, 'out.txt'), 'utf8')).toMatch(/^first ?\r\n$/);
  }, 20_000);

  test('シェル構文: chcp と .cmd シム向けの二重エスケープ引数 (Codex 形式)', async () => {
    const args = ['a b', 'x&y', 'qu"ote', '%PATH%', '(p)^!'];
    const escaped = args.map((a) => escapeWindowsShellArg(a, true)).join(' ');
    const command = `chcp 65001 >nul && "${join(ws.dir, 'shim.cmd')}" ${escaped}`;
    expect(await argvOf(command)).toEqual(args);
  }, 20_000);

  test('.cmd: 終了して close が届き、exit /b の値が伝わる', async () => {
    const ok = await run(`"${join(ws.dir, 'ok.cmd')}" one`);
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim()).toBe('from-cmd one');
    expect((await run(`"${join(ws.dir, 'fail.cmd')}"`)).code).toBe(5);
  }, 20_000);

  test('例外形状でも cwd の .env と bunfig は読まれず、中継用の変数は渡らない', async () => {
    writeFileSync(join(ws.dir, '.env'), 'RAPITAS_CASE_DOTENV=leaked\n');
    writeFileSync(join(ws.dir, 'preload.js'), "require('node:fs').writeFileSync('preloaded','x');");
    writeFileSync(join(ws.dir, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
    try {
      const res = await run(
        'set RAPITAS_CASE_DOTENV & set RAPITAS_SHELL_BOOTSTRAP & set BUN_BE_BUN & ver >nul',
      );
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe('');
      expect(existsSync(join(ws.dir, 'preloaded'))).toBe(false);
    } finally {
      for (const name of ['.env', 'preload.js', 'bunfig.toml'])
        writeFileSync(join(ws.dir, name), '');
    }
  }, 30_000);

  test.each([
    ['通常形状', 'ver'],
    ['例外形状', 'ver >nul'],
  ])(
    '存在しない cwd は起動の失敗になる: %s',
    async (_name, command) => {
      const shape = missingCwdShape(join(ws.dir, 'missing'));
      const outcome = await runShape(ws, command, { shape }).then(
        (res) => `exit ${res.code}`,
        (err: NodeJS.ErrnoException) => err.code,
      );
      expect(outcome).toBe('ENOENT');
    },
    20_000,
  );

  test('同時に起動した2つの例外形状で引数が混ざらない', async () => {
    const [a, b] = await Promise.all(
      ['first', 'second'].map((word) => argvOf(`ver >nul && ${RUNTIME} argv.js ${word}`)),
    );
    expect([a, b]).toEqual([['first'], ['second']]);
  }, 30_000);

  test.each([
    ['通常形状', undefined],
    ['例外形状', SHAPES.find((s) => s.name === '制御演算子とリダイレクト')],
  ])(
    '停止（身元照合の killProcessTree）: %s で子孫まで消える',
    async (_name, shape) => {
      const { child, closed, notices } = await startTree(ws, shape);
      expect(notices.map((n) => alive(n.pid))).toEqual([true, true]);
      killProcessTree(child);
      expect(await waitFor(() => notices.every((n) => !alive(n.pid)), 20_000)).toBe(true);
      await closed;
    },
    45_000,
  );

  test.each(SHAPES.map((shape) => [shape.name, shape] as const))(
    '停止（所有確認した木へ taskkill /T を1回）: %s',
    async (name, shape) => {
      const { closed, notices, tree } = await startTree(ws, shape);
      const outcome = await stopOwnedTree(tree, notices);
      console.log('taskkill /T', name, JSON.stringify(outcome));
      // A refusal is never retried: the fixtures end by themselves.
      expect(outcome).toMatchObject({ called: true, exitCode: 0, allExited: true });
      expect(Date.now() - tree.spawnedAt).toBeLessThan(40_000);
      await closed;
    },
    90_000,
  );
});

describe('所有確認が食い違う場合は停止を呼ばない', () => {
  const { born, tree, notices, table } = fakeOwnedTree();

  async function attempt(
    hold: (pid: number) => HeldProcess | null,
    seen: Notice[] = notices,
    expected: OwnedTree = tree,
  ) {
    let calls = 0;
    const outcome = await stopOwnedTree(expected, seen, {
      hold,
      kill: () => ((calls += 1), 0),
    });
    return { calls, reason: outcome.reason };
  }

  test.each([
    ['古いトークン', 'token-mismatch', { seen: [notices[0]!, { ...notices[1]!, token: 'old' }] }],
    ['通知不足', 'missing-notice', { seen: [notices[0]!] }],
    ['実行ファイル不一致', 'root-exe-mismatch', { rows: { ...table, 10: [1, born, 'x.exe'] } }],
    [
      '作成時刻の不一致',
      'root-birth-mismatch',
      { rows: { ...table, 10: [1, born - 99, 'cmd.exe'] } },
    ],
    ['親子関係の不一致', 'parent-mismatch', { rows: { ...table, 12: [99, born + 20, 'bun.exe'] } }],
    ['子が親より古い', 'birth-order', { rows: { ...table, 11: [10, born - 1, 'bun.exe'] } }],
    ['ルートが開けない', 'root-unavailable', { rows: { 11: table[11], 12: table[12] } }],
  ])('%s', async (_name, reason, input) => {
    const given = input as { seen?: Notice[]; rows?: Record<number, FakeRow> };
    expect(await attempt(fakeHold(given.rows ?? table), given.seen)).toEqual({ calls: 0, reason });
  });

  test('確認の直後に終了したプロセスがあれば呼ばない', async () => {
    const hold = fakeHold(table, (pid) => pid !== 12);
    expect(await attempt(hold)).toEqual({ calls: 0, reason: 'exited-before-stop' });
  });

  test('すべて一致すればルートに1回だけ呼ぶ', async () => {
    let running = true;
    let targets: number[] = [];
    const outcome = await stopOwnedTree(tree, notices, {
      hold: fakeHold(table, () => running),
      kill: (pid) => {
        targets = [...targets, pid];
        running = false;
        return 0;
      },
    });
    expect(targets).toEqual([10]);
    expect(outcome).toMatchObject({ called: true, exitCode: 0, allExited: true });
  });
});
