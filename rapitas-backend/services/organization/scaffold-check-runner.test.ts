/**
 * scaffold-check-runner.test
 *
 * Pins the decision table of the install/check run. Command execution is faked, so no process
 * is started (the one exception is defaultExec, which gets a fake spawn).
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  runScaffoldCheck,
  type CommandSpec,
  type ExecResult,
  type PackageManager,
  type ScaffoldCheckDeps,
} from './scaffold-check-runner';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-run-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const ALL_SCRIPTS = { lint: 'x', typecheck: 'x', test: 'x', build: 'x' };

function project(files: Record<string, string | object>): void {
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
}

interface Harness {
  deps: ScaffoldCheckDeps;
  calls: CommandSpec[];
  probed: PackageManager[];
  probedCwd: string[];
  envs: NodeJS.ProcessEnv[];
}

function harness(
  respond: (spec: CommandSpec) => ExecResult = () => ({ exitCode: 0, output: '', timedOut: false }),
  installed = true,
): Harness {
  const h: Harness = {
    calls: [],
    probed: [],
    probedCwd: [],
    envs: [],
    deps: undefined as unknown as ScaffoldCheckDeps,
  };
  let t = 0;
  h.deps = {
    exec: async (spec, opts) => {
      h.calls.push(spec);
      h.envs.push(opts.env);
      return respond(spec);
    },
    isInstalled: async (pm, cwd) => {
      h.probed.push(pm);
      h.probedCwd.push(cwd);
      return installed;
    },
    now: () => (t += 10),
  };
  return h;
}

describe('runScaffoldCheck', () => {
  test('全て終了コード0なら passed で各手順のコマンドと所要時間を持つ', async () => {
    project({ 'package.json': { scripts: ALL_SCRIPTS }, 'bun.lock': '' });
    const h = harness();
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(rec.status).toBe('passed');
    expect(rec.steps.map((s) => s.name)).toEqual(['install', 'lint', 'typecheck', 'test', 'build']);
    expect(rec.steps.every((s) => s.status === 'passed' && s.durationMs > 0)).toBe(true);
    expect(rec.steps[0].command).toBe('bun install --ignore-scripts');
    expect(rec.steps[1].command).toBe('bun run lint');
  });

  test('途中で非0なら failed で落ちた手順・終了コード・出力末尾を持ち以降を実行しない', async () => {
    project({ 'package.json': { scripts: ALL_SCRIPTS }, 'pnpm-lock.yaml': '' });
    const h = harness((s) =>
      s.args.includes('typecheck')
        ? { exitCode: 2, output: 'TS2304 cannot find name', timedOut: false }
        : { exitCode: 0, output: '', timedOut: false },
    );
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(rec.status).toBe('failed');
    const failed = rec.steps.at(-1);
    expect(failed?.name).toBe('typecheck');
    expect(failed?.exitCode).toBe(2);
    expect(failed?.outputTail).toContain('TS2304');
    expect(h.calls.length).toBe(3); // install, lint, typecheck — test/build never run
  });

  test('package.json が無ければ not_run 理由はマニフェスト無し', async () => {
    const h = harness();
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(rec.status).toBe('not_run');
    expect(rec.reason).toBe('マニフェスト無し');
    expect(h.calls.length).toBe(0);
  });

  test('壊れた package.json は not_run', async () => {
    project({ 'package.json': '{ broken' });
    const rec = await runScaffoldCheck(dir, harness().deps);
    expect(rec.status).toBe('not_run');
    expect(rec.reason).toBe('マニフェストを読めない');
  });

  test('パッケージマネージャを決められなければ not_run', async () => {
    project({ 'package.json': { scripts: ALL_SCRIPTS } });
    const h = harness();
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(rec.status).toBe('not_run');
    expect(rec.reason).toContain('決められない');
    expect(h.calls.length).toBe(0);
  });

  test('lockfile が衝突したら not_run', async () => {
    project({ 'package.json': {}, 'bun.lock': '', 'yarn.lock': '' });
    const rec = await runScaffoldCheck(dir, harness().deps);
    expect(rec.status).toBe('not_run');
    expect(rec.reason).toContain('衝突');
  });

  test('lockfile が無くても packageManager があれば決まる', async () => {
    project({ 'package.json': { packageManager: 'pnpm@9.1.0', scripts: {} } });
    const h = harness();
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(h.probed).toEqual(['pnpm']);
    expect(rec.status).toBe('passed');
  });

  test('パッケージマネージャが未導入なら not_run で理由にその名前を含む', async () => {
    project({ 'package.json': {}, 'yarn.lock': '# yarn lockfile v1\n' });
    const h = harness(undefined, false);
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(rec.status).toBe('not_run');
    expect(rec.reason).toContain('yarn');
    expect(h.calls.length).toBe(0);
  });

  test('scripts に無い手順は skipped で passed に数えない', async () => {
    project({ 'package.json': { scripts: { lint: 'x' } }, 'package-lock.json': '' });
    const h = harness();
    const rec = await runScaffoldCheck(dir, h.deps);
    const byName = Object.fromEntries(rec.steps.map((s) => [s.name, s.status]));
    expect(byName).toEqual({
      install: 'passed',
      lint: 'passed',
      typecheck: 'skipped',
      test: 'skipped',
      build: 'skipped',
    });
    expect(h.calls.length).toBe(2);
    expect(rec.reason).toContain('skipped');
  });

  test('scripts が空でも install だけ実行し残りは skipped', async () => {
    project({ 'package.json': { scripts: {} }, 'bun.lock': '' });
    const h = harness();
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(h.calls.length).toBe(1);
    expect(rec.steps.filter((s) => s.status === 'passed').length).toBe(1);
  });

  test('上限時間を超えたら failed 理由は時間切れで以降を実行しない', async () => {
    project({ 'package.json': { scripts: ALL_SCRIPTS }, 'bun.lock': '' });
    const h = harness((s) =>
      s.args.includes('lint')
        ? { exitCode: 124, output: 'still running', timedOut: true }
        : { exitCode: 0, output: '', timedOut: false },
    );
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(rec.status).toBe('failed');
    expect(rec.reason).toBe('lint: 時間切れ');
    expect(h.calls.length).toBe(2);
  });

  test('install は --ignore-scripts を含む引数配列で実行される', async () => {
    for (const lock of ['bun.lock', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json']) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      project({ 'package.json': {}, [lock]: lock === 'yarn.lock' ? '# yarn lockfile v1\n' : '' });
      const h = harness();
      await runScaffoldCheck(dir, h.deps);
      expect(h.calls[0].args).toContain('--ignore-scripts');
      expect(h.calls[0].extraEnv).toBeUndefined();
      expect(h.calls[0].args[0]).toBe('install');
    }
  });

  test('PM の導入確認は生成プロジェクトのディレクトリで行う', async () => {
    project({ 'package.json': {}, 'bun.lock': '' });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    expect(h.probedCwd).toEqual([dir]);
  });

  test('yarn berry（packageManager yarn@4.1.0）は --ignore-scripts なしで YARN_ENABLE_SCRIPTS=false を渡して install する', async () => {
    project({ 'package.json': { packageManager: 'yarn@4.1.0' } });
    const h = harness();
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(h.calls[0].args).toEqual(['install']);
    expect(h.calls[0].extraEnv).toEqual({ YARN_ENABLE_SCRIPTS: 'false' });
    expect(rec.steps[0].command).toBe('YARN_ENABLE_SCRIPTS=false yarn install');
    expect(h.calls.slice(1).every((c) => c.extraEnv === undefined)).toBe(true);
  });

  test('yarn berry の major は 2 以上の複数桁も berry とする', async () => {
    project({ 'package.json': { packageManager: 'yarn@10.0.0' } });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    expect(h.calls[0].extraEnv).toEqual({ YARN_ENABLE_SCRIPTS: 'false' });
  });

  test('yarn berry（__metadata を持つ lock）も同じ起動になる', async () => {
    project({ 'package.json': {}, 'yarn.lock': '__metadata:\n  version: 8\n' });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    expect(h.calls[0].args).toEqual(['install']);
    expect(h.calls[0].extraEnv).toEqual({ YARN_ENABLE_SCRIPTS: 'false' });
  });

  test('yarn classic（packageManager yarn@1）は --ignore-scripts 付きの配列で install する', async () => {
    project({ 'package.json': { packageManager: 'yarn@1.22.22' } });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    expect(h.calls[0].args).toEqual(['install', '--ignore-scripts']);
    expect(h.calls[0].extraEnv).toBeUndefined();
  });

  test('yarn classic（v1 形式の lock）は --ignore-scripts 付きで install する', async () => {
    project({ 'package.json': {}, 'yarn.lock': '# yarn lockfile v1\n' });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    expect(h.calls[0].args).toEqual(['install', '--ignore-scripts']);
  });

  test('yarn の世代を決められなければ install せず not_run で理由に世代を含む', async () => {
    for (const files of [
      { 'package.json': {}, 'yarn.lock': '' },
      { 'package.json': { packageManager: 'yarn' }, 'yarn.lock': '' },
    ]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      project(files);
      const h = harness();
      const rec = await runScaffoldCheck(dir, h.deps);
      expect(rec.status).toBe('not_run');
      expect(rec.reason).toContain('世代');
      expect(h.calls.length).toBe(0);
      expect(h.probed.length).toBe(0);
    }
  });

  test('yarn.lock を読めなければ not_run で install しない（packageManager があっても）', async () => {
    for (const pmField of [undefined, 'yarn@4.1.0', 'yarn@1.22.19']) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      project({ 'package.json': pmField ? { packageManager: pmField } : {} });
      fs.mkdirSync(path.join(dir, 'yarn.lock')); // a directory: reading it throws EISDIR
      const h = harness();
      const rec = await runScaffoldCheck(dir, h.deps);
      expect(rec.status).toBe('not_run');
      expect(rec.reason).toContain('世代');
      expect(h.calls.length).toBe(0);
    }
  });

  test('世代を示さない lock の文字列（コメント内の言及など）は根拠にならない', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['コメント内の __metadata: だけ', {}, '# example: __metadata:\n'],
      ['コメント内の v1 見出しだけ', {}, '# documentation: # yarn lockfile v1\n'],
      ['行の途中の __metadata:', {}, 'foo __metadata:\n'],
      ['packageManager 無しで本物の見出し行が両方ある', {}, '# yarn lockfile v1\n__metadata:\n'],
    ];
    for (const [, manifest, lock] of cases) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      project({ 'package.json': manifest, 'yarn.lock': lock });
      const h = harness();
      const rec = await runScaffoldCheck(dir, h.deps);
      expect(rec.status).toBe('not_run');
      expect(h.calls.length).toBe(0);
    }
  });

  test('本物の __metadata: 行があればコメント内の v1 言及があっても berry とする', async () => {
    project({
      'package.json': {},
      'yarn.lock': '# note: # yarn lockfile v1\n__metadata:\n  version: 8\n',
    });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    expect(h.calls[0].extraEnv).toEqual({ YARN_ENABLE_SCRIPTS: 'false' });
  });

  test('yarn.lock が無くて packageManager が世代を示すなら、それに従う', async () => {
    project({ 'package.json': { packageManager: 'yarn@4.1.0' } });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    expect(h.calls[0].extraEnv).toEqual({ YARN_ENABLE_SCRIPTS: 'false' });
  });

  test('packageManager と lock の世代が矛盾したら not_run', async () => {
    for (const files of [
      { 'package.json': { packageManager: 'yarn@1.22.19' }, 'yarn.lock': '__metadata:\n' },
      { 'package.json': { packageManager: 'yarn@4.1.0' }, 'yarn.lock': '# yarn lockfile v1\n' },
    ]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      project(files);
      const h = harness();
      const rec = await runScaffoldCheck(dir, h.deps);
      expect(rec.status).toBe('not_run');
      expect(h.calls.length).toBe(0);
    }
  });

  test('全コマンドは文字列でなく配列の args で渡される', async () => {
    project({ 'package.json': { scripts: ALL_SCRIPTS }, 'bun.lock': '' });
    const h = harness();
    await runScaffoldCheck(dir, h.deps);
    for (const c of h.calls) {
      expect(Array.isArray(c.args)).toBe(true);
      expect(c.file).not.toContain(' ');
    }
  });

  test('exec が例外を投げても failed として記録される', async () => {
    project({ 'package.json': {}, 'bun.lock': '' });
    const h = harness();
    h.deps.exec = async () => {
      throw new Error('spawn ENOENT');
    };
    const rec = await runScaffoldCheck(dir, h.deps);
    expect(rec.status).toBe('failed');
    expect(rec.steps[0].outputTail).toContain('ENOENT');
  });
});
