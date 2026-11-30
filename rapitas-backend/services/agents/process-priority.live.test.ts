/**
 * 共通ランチャーで起動した実プロセスの優先度を確認する。シェル経由は全形状の内側の
 * シェル・処理本体・孫の最初の観測、直接起動は起動関数が戻った直後の値を見る。
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'child_process';
import { spawnLowPriority, execFileLowPriority, LOW_PRIORITY } from './process-priority';
import {
  CASE_VALUE,
  RUNTIME,
  SHAPES,
  compileFixture,
  createWorkspace,
  runShape,
  type Workspace,
} from './__tests__/windows-priority-cases';
import {
  awaitSpawnIdentity,
  birthsMatch,
  normExe,
  readTable,
} from '../../../scripts/process-kill/verified-kill.cjs';

const SELF = process.pid;
const WINDOWS = process.platform === 'win32';
let originalPriority = 0;
let previousFlag: string | undefined;
let ws: Workspace;

beforeAll(() => {
  previousFlag = process.env.RAPITAS_VERIFY_QUIET;
  delete process.env.RAPITAS_VERIFY_QUIET;
  originalPriority = os.getPriority(SELF);
  if (!WINDOWS) return;
  os.setPriority(SELF, 0);
  process.env[CASE_VALUE] = 'expanded';
  ws = createWorkspace();
}, 60_000);

afterAll(() => {
  if (previousFlag === undefined) delete process.env.RAPITAS_VERIFY_QUIET;
  else process.env.RAPITAS_VERIFY_QUIET = previousFlag;
  if (!WINDOWS) return;
  os.setPriority(SELF, originalPriority);
  delete process.env[CASE_VALUE];
  ws.remove();
});

function probe(expected: number): string {
  return `const os = require('node:os');
    const deadline = Date.now() + 12000;
    const timer = setInterval(() => {
      const childNice = os.getPriority();
      if (childNice !== ${expected} && Date.now() < deadline) return;
      console.log(JSON.stringify({ childNice }));
      clearInterval(timer);
    }, 40);`.replace(/\s+/g, ' ');
}

function runSpawn(
  command: string,
  args: string[],
  shell: boolean,
  onSpawn: (pid: number) => void = () => {},
): Promise<{ childNice: number }> {
  return new Promise((resolve, reject) => {
    const child = spawnLowPriority(
      command,
      args,
      { shell, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      'RAPITAS_VERIFY_QUIET',
      { platform: process.platform },
    );
    onSpawn(child.pid as number);
    let out = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        if (code !== 0) throw new Error(`優先度の観測プロセスが終了 (${code}): ${stderr}`);
        resolve(JSON.parse(out) as { childNice: number });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function expectedChild(parent: number): number {
  return WINDOWS ? LOW_PRIORITY : Math.min(19, parent + LOW_PRIORITY);
}

describe('実プロセスの優先度', () => {
  test('直接起動の子は、起動関数が戻った直後に低優先度になっている', async () => {
    const parent = os.getPriority(SELF);
    const expected = expectedChild(parent);
    let atReturn: number | null = null;
    const seen = await runSpawn(process.execPath, ['-e', probe(expected)], false, (pid) => {
      // POSIX applies nice inside the child, so only Windows is set on return.
      if (WINDOWS) atReturn = os.getPriority(pid);
    });
    console.log('直接起動の観測', { atReturn, ...seen });
    if (WINDOWS) expect(atReturn as number | null).toBe(LOW_PRIORITY);
    expect(seen.childNice).toBe(expected);
    expect(os.getPriority(SELF)).toBe(parent);
  }, 17_000);

  test.skipIf(WINDOWS)('POSIX のシェルは親の値に10を足した優先度になる', async () => {
    const expected = expectedChild(os.getPriority(SELF));
    // 後続処理を残し、シェルが末尾コマンドへ置き換わらないようにする。
    const command = `"${process.execPath}" -e "${probe(expected)}"; exit $?`;
    expect((await runSpawn(command, [], true)).childNice).toBe(expected);
  });

  test.skipIf(!WINDOWS).each(SHAPES.map((shape) => [shape.name, shape] as const))(
    'シェル経由の最初の観測が低優先度: %s',
    async (name, shape) => {
      const parent = os.getPriority(SELF);
      // 起動後の降格は注入で抑えてあるので、生まれたときの値だけが残る。
      const res = await runShape(ws, shape.command(`${RUNTIME} observe.js 0`), { shape });
      expect(res.code).toBe(0);
      const seen = JSON.parse(res.stdout) as {
        shells: number[];
        body: number;
        grandchild: number;
      };
      console.log('最初の観測', name, JSON.stringify(seen));
      expect(seen.shells).toEqual(seen.shells.map(() => LOW_PRIORITY));
      expect([seen.body, seen.grandchild]).toEqual([LOW_PRIORITY, LOW_PRIORITY]);
      expect(os.getPriority(SELF)).toBe(parent);
    },
    30_000,
  );

  test.skipIf(!WINDOWS)(
    'コンパイル済みの実行ファイルからも、例外形状は生まれたときから低優先度',
    async () => {
      const entry = join(ws.dir, 'host.ts');
      const builder = join(import.meta.dir, 'windows-process-priority.ts').replace(/\\/g, '/');
      writeFileSync(
        entry,
        `import { spawnSync } from 'node:child_process';
import { buildWindowsShellLaunch } from ${JSON.stringify(builder)};
const launch = buildWindowsShellLaunch(process.argv[2]!, [], { shell: true, cwd: process.cwd() });
const result = spawnSync(launch.file, launch.args, { ...launch.options, stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
      );
      const host = join(ws.dir, 'host.exe');
      compileFixture(entry, host);
      const command = `ver >nul && ${RUNTIME} observe.js 4`;
      const res = spawnSync(host, [command], { cwd: ws.dir, encoding: 'utf8', windowsHide: true });
      console.log('コンパイル済み版の観測', res.stdout.trim(), res.stderr.trim());
      expect(res.status).toBe(4);
      expect(JSON.parse(res.stdout)).toEqual({
        shells: [LOW_PRIORITY],
        body: LOW_PRIORITY,
        grandchild: LOW_PRIORITY,
      });
    },
    90_000,
  );

  test.skipIf(!WINDOWS).each(SHAPES.map((shape) => [shape.name, shape] as const))(
    '形状の展開結果と終了値は元のシェル起動と一致する: %s',
    async (_name, shape) => {
      const command = shape.command(`${RUNTIME} argv.js original`);
      let original;
      process.env.RAPITAS_VERIFY_QUIET = 'off';
      try {
        original = await runShape(ws, command, { shape });
      } finally {
        delete process.env.RAPITAS_VERIFY_QUIET;
      }
      expect(await runShape(ws, command, { shape })).toEqual(original);
    },
    30_000,
  );

  // The relay exists, so a shell that cannot be created is an exit code, not a
  // spawn error; it must stay distinct from success and name the cause.
  test.skipIf(!WINDOWS)(
    'シェル自体を生成できない場合は、中継の失敗コードと理由を返す',
    async () => {
      const res = await runShape(ws, 'ver', {
        shape: {
          name: 'no-shell',
          command: (body) => body,
          options: () => ({ shell: join(ws.dir, 'no-such-shell.exe') }),
        },
      });
      expect(res.code).toBe(125);
      expect(res.stderr).toContain('[rapitas-priority]');
      expect(res.stderr).toContain('no-such-shell.exe');
      expect(res.stdout).toBe('');
    },
    20_000,
  );

  test('execFile の子も期限内に低優先度へ到達する', async () => {
    const parent = os.getPriority(SELF);
    const expected = expectedChild(parent);
    const res = await execFileLowPriority(
      process.execPath,
      ['-e', probe(expected)],
      { windowsHide: true },
      'RAPITAS_VERIFY_QUIET',
      { platform: process.platform },
    );
    expect((JSON.parse(res.stdout) as { childNice: number }).childNice).toBe(expected);
    expect(os.getPriority(SELF)).toBe(parent);
  }, 17_000);

  test.skipIf(!WINDOWS)(
    '中継の予約名と同名の利用者環境を実プロセスにも復元する',
    async () => {
      const values = {
        rapitas_shell_bootstrap_count: '利用者の件数',
        RAPITAS_SHELL_BOOTSTRAP_0: '利用者のデータ',
        Rapitas_Shell_Bootstrap_CUSTOM: 'custom',
      };
      writeFileSync(
        join(ws.dir, 'environment.js'),
        `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(values))}
        .map(key => [key, process.env[key]]))));`,
      );
      const res = await runShape(ws, `ver >nul && ${RUNTIME} environment.js`, {
        shape: {
          name: '利用者環境',
          command: (body) => body,
          options: () => ({ env: { ...process.env, ...values } }),
        },
      });
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual(values);
    },
    20_000,
  );

  // Task 1575 (Q1): the identity read at spawn is the real child's, and the
  // OS reports the same birth (within 1 s) and exe for that PID.
  test.skipIf(!WINDOWS)(
    '起動直後に読んだ身元が実プロセスの起動時刻と exe に一致する',
    async () => {
      const child = spawnLowPriority(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 4000)'],
        { stdio: 'ignore', windowsHide: true },
        'RAPITAS_VERIFY_QUIET',
        { platform: process.platform },
      );
      const closed = new Promise((r) => child.once('close', r));
      try {
        const { identity } = await awaitSpawnIdentity(child, 8_000);
        expect(identity?.pid).toBe(child.pid);
        const now = await readTable({ pids: [child.pid as number], timeoutMs: 8_000 });
        const row = now.rows.find((r) => r.pid === child.pid);
        expect(row).toBeDefined();
        expect(birthsMatch(identity!.birth, row!.birth)).toBe(true);
        expect(normExe(identity!.exe)).toBe(normExe(process.execPath));
      } finally {
        await closed;
      }
    },
    17_000,
  );

  test('優先度フラグの無効時は子の優先度を変えない', async () => {
    const parent = os.getPriority(SELF);
    process.env.RAPITAS_VERIFY_QUIET = 'off';
    try {
      const seen = await runSpawn(process.execPath, ['-e', probe(parent)], false);
      expect(seen.childNice).toBe(parent);
    } finally {
      delete process.env.RAPITAS_VERIFY_QUIET;
    }
  }, 17_000);
});
