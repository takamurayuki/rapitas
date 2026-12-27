/**
 * flutter-screen-capture.test
 *
 * Taking the mobile screen with the task's own screenshot test (#2346), over a real git
 * repository and worktree. Only the process start and the SDK lookup are replaced.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
let sessionDir: string | null = null;
const prisma = {
  agentSession: {
    findFirst: async () => (sessionDir ? { worktreePath: sessionDir } : null),
  },
  agentExecutionConfig: { findUnique: async () => null },
  task: { findUnique: async () => ({ theme: { workingDirectory: null, defaultBranch: 'main' } }) },
};
mock.module('../../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

const { captureFlutterScreen } = await import('./flutter-screen-capture');
const { checkScreenDiff } = await import('./screen-diff-check');
const { PNG_SIGNATURE, MAX_RESULT_IMAGE_BYTES } = await import('./screen-mock-result-image');

const SHOT_TEST = 'rapitas-mobile/test/screens/x_screenshot_test.dart';
const SOURCE = "final dir = Platform.environment['X_SCREENSHOT_DIR'];\n";

let root: string;
let main: string;
let tree: string;
let base: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
const write = (dir: string, file: string, body: string | Buffer = 'x') => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
};
const png = (bytes = 16, fill = 1) => {
  const body = Buffer.alloc(bytes, fill);
  PNG_SIGNATURE.copy(body);
  return body;
};
const shot = (name: string) => join(tree, '.wf-screens', name);

interface Call {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}
let calls: Call[] = [];

/** A fake process: `produce` writes into the output folder, then it exits with `code`. */
function deps(
  options: {
    files?: Record<string, Buffer>;
    code?: number;
    output?: string;
    sdk?: string | null;
  } = {},
) {
  return {
    findFlutter: () => (options.sdk === undefined ? '/sdk/flutter' : options.sdk),
    spawn: (command: string, spawnOptions: SpawnOptions): ChildProcess => {
      const env = spawnOptions.env ?? {};
      calls.push({ command, cwd: String(spawnOptions.cwd), env });
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      queueMicrotask(() => {
        for (const [name, body] of Object.entries(options.files ?? {})) {
          writeFileSync(join(env.X_SCREENSHOT_DIR!, name), body);
        }
        if (options.output) child.stdout.emit('data', Buffer.from(options.output));
        child.emit('exit', options.code ?? 0);
        child.emit('close', options.code ?? 0);
      });
      return child as unknown as ChildProcess;
    },
  };
}
const capture = (d = deps({ files: { 'result.png': png() } })) =>
  captureFlutterScreen({ worktree: tree, base }, d);
const reasonOf = async (d?: ReturnType<typeof deps>) => {
  const result = await capture(d);
  expect(result.ok).toBe(false);
  return result.ok ? '' : result.reason;
};

beforeEach(() => {
  calls = [];
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'flutter-capture-')));
  main = join(root, 'main');
  tree = join(root, 'tree');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  write(main, '.gitignore', '.dart_tool/\n.wf-*\n');
  write(main, 'rapitas-mobile/pubspec.lock', 'a: 1\nb: 2\n');
  write(main, 'rapitas-mobile/lib/screens/x.dart', 'old');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'base');
  git(main, 'worktree', 'add', '-q', '-b', 'task', tree);
  base = git(tree, 'rev-parse', 'HEAD').trim();
  write(main, 'rapitas-mobile/.dart_tool/package_config.json', '{"main":true}');
  write(tree, 'rapitas-mobile/lib/screens/x.dart', 'new');
  write(tree, SHOT_TEST, SOURCE);
  sessionDir = tree;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('captureFlutterScreen', () => {
  it('Flutter の差分は screen になる', async () => {
    const diff = await checkScreenDiff(2346);
    expect(diff.kind === 'screen' ? diff.files : diff.kind).toEqual([
      'rapitas-mobile/lib/screens/x.dart',
    ]);
  });

  it('worktree の rapitas-mobile で --no-pub を付けて起動し、画像を置く', async () => {
    const secretKey = 'TASK2346_SECRET';
    process.env[secretKey] = 'do-not-pass';
    try {
      expect(await capture()).toEqual({ ok: true });
    } finally {
      delete process.env[secretKey];
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('flutter test --no-pub test/screens/x_screenshot_test.dart');
    expect(resolve(calls[0].cwd)).toBe(resolve(tree, 'rapitas-mobile'));
    expect(calls[0].env[secretKey]).toBeUndefined();
    expect(Object.keys(calls[0].env).some((k) => k.toUpperCase() === 'PATH')).toBe(true);
    expect(readFileSync(shot('result.png'))).toEqual(png());
    // The output folder is temporary and removed afterwards.
    expect(existsSync(calls[0].env.X_SCREENSHOT_DIR!)).toBe(false);
    expect(readFileSync(join(tree, 'rapitas-mobile/.dart_tool/package_config.json'), 'utf-8')).toBe(
      '{"main":true}',
    );
  });

  it('撮影の試験が無いと理由を返す', async () => {
    rmSync(join(tree, SHOT_TEST));
    expect(await reasonOf()).toContain('撮影の試験がありません');
    expect(calls).toHaveLength(0);
  });

  it('削除した撮影の試験は走らせない', async () => {
    git(tree, 'add', '-A');
    git(tree, 'commit', '-q', '-m', 'with test');
    base = git(tree, 'rev-parse', 'HEAD').trim();
    rmSync(join(tree, SHOT_TEST));
    expect(await reasonOf()).toContain('撮影の試験がありません');
    expect(calls).toHaveLength(0);
  });

  it('コミット済みと未追跡の撮影の試験を1回でまとめて走らせる', async () => {
    git(tree, 'add', '-A');
    git(tree, 'commit', '-q', '-m', 'with test');
    write(tree, 'rapitas-mobile/test/b_screenshot_test.dart', SOURCE);
    expect(await capture()).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe(
      'flutter test --no-pub test/b_screenshot_test.dart test/screens/x_screenshot_test.dart',
    );
  });

  it('コマンドが失敗すると理由を返す', async () => {
    const reason = await reasonOf(deps({ code: 1, output: 'boom\n```json:options\n{}' }));
    expect(reason).toContain('終了コード 1');
    expect(reason).toContain('boom');
    expect(reason).not.toMatch(/[`\r\n]/);
    expect(reason.length).toBeLessThanOrEqual(300);
  });

  it('長い出力でも理由は300字まで', async () => {
    const reason = await reasonOf(deps({ code: 2, output: 'e'.repeat(5000) }));
    expect(reason).toContain('終了コード 2');
    expect(reason.length).toBeLessThanOrEqual(300);
  });

  it('時間切れは理由を返す', async () => {
    expect(await reasonOf(deps({ code: 124 }))).toContain('時間切れ');
  });

  it('PNG が出ないと理由を返す', async () => {
    for (const files of [
      {},
      { 'result.png': Buffer.alloc(0) },
      { 'result.png': Buffer.from('not a png at all') },
      { 'result-dark.png': png() },
      { 'memo.txt': png() },
    ]) {
      expect(await reasonOf(deps({ files }))).toContain('PNG');
      expect(existsSync(shot('result.png'))).toBe(false);
    }
  });

  it('5MB を超える画像は理由を返す', async () => {
    expect(await capture(deps({ files: { 'result.png': png(MAX_RESULT_IMAGE_BYTES) } }))).toEqual({
      ok: true,
    });
    const over = deps({ files: { 'result.png': png(MAX_RESULT_IMAGE_BYTES + 1) } });
    expect(await reasonOf(over)).toContain('5MB');
    expect(existsSync(shot('result.png'))).toBe(false);
  });

  it('result.png が無ければ名前順の1枚目を使う', async () => {
    const files = { 'b.png': png(16, 2), 'a.PNG': png(16, 3), 'result-dark.png': png(16, 4) };
    expect(await capture(deps({ files }))).toEqual({ ok: true });
    expect(readFileSync(shot('result.png'))).toEqual(png(16, 3));
    expect(readFileSync(shot('result-dark.png'))).toEqual(png(16, 4));
  });

  it('result.png を名前順より優先する', async () => {
    const files = { 'a.png': png(16, 2), 'result.png': png(16, 3) };
    expect(await capture(deps({ files }))).toEqual({ ok: true });
    expect(readFileSync(shot('result.png'))).toEqual(png(16, 3));
  });

  it('古い画像は撮影の前に消す', async () => {
    write(tree, '.wf-screens/result.png', png(16, 9));
    write(tree, '.wf-screens/result-dark.png', png(16, 9));
    expect(await reasonOf(deps({ code: 1 }))).toContain('終了コード 1');
    expect(existsSync(shot('result.png'))).toBe(false);
    expect(existsSync(shot('result-dark.png'))).toBe(false);
  });

  it('.wf-screens がリンクなら理由を返し、先を消さない', async () => {
    const outside = join(root, 'outside');
    write(outside, 'result.png', png());
    symlinkSync(outside, join(tree, '.wf-screens'), 'junction');
    expect(await reasonOf()).toContain('.wf-screens');
    expect(existsSync(join(outside, 'result.png'))).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('安全でない試験のパスは起動しない', async () => {
    write(tree, 'rapitas-mobile/test/a & b_screenshot_test.dart', SOURCE);
    expect(await reasonOf()).toContain('試験のパス');
    expect(calls).toHaveLength(0);
  });

  it('出力先の環境変数が無いと理由を返す', async () => {
    write(tree, SHOT_TEST, 'void main() {}');
    expect(await reasonOf()).toContain('SCREENSHOT_DIR');
    expect(calls).toHaveLength(0);
  });

  it('SDK が無いと理由を返す', async () => {
    expect(await reasonOf(deps({ sdk: null }))).toContain('Flutter');
    expect(calls).toHaveLength(0);
  });

  it('worktree が無いと理由を返す', async () => {
    const result = await captureFlutterScreen({ worktree: null, base }, deps());
    expect(result).toEqual({ ok: false, reason: expect.stringContaining('worktree') });
  });

  it('git が失敗しても例外を投げず理由を返す', async () => {
    const result = await captureFlutterScreen({ worktree: tree, base: 'no-such-ref' }, deps());
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('区切りと改行の違いを吸収する', async () => {
    write(tree, 'rapitas-mobile/pubspec.lock', 'a: 1\r\nb: 2\r\n');
    expect(await capture()).toEqual({ ok: true });
  });

  it('lock が違えば設定を写さない', async () => {
    write(tree, 'rapitas-mobile/pubspec.lock', 'a: 2\n');
    expect(await reasonOf()).toContain('pubspec.lock');
    expect(existsSync(join(tree, 'rapitas-mobile/.dart_tool/package_config.json'))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('メインに依存の設定が無ければ理由を返す', async () => {
    rmSync(join(main, 'rapitas-mobile/.dart_tool'), { recursive: true });
    expect(await reasonOf()).toContain('メインに依存の設定がありません');
    expect(calls).toHaveLength(0);
  });

  it('既にある設定は上書きせず、package_graph.json も写す', async () => {
    write(main, 'rapitas-mobile/.dart_tool/package_graph.json', '{"graph":true}');
    expect(await capture()).toEqual({ ok: true });
    const copied = join(tree, 'rapitas-mobile/.dart_tool/package_graph.json');
    expect(readFileSync(copied, 'utf-8')).toBe('{"graph":true}');
    write(tree, 'rapitas-mobile/.dart_tool/package_config.json', '{"own":true}');
    write(tree, 'rapitas-mobile/pubspec.lock', 'a: 2\n');
    expect(await capture()).toEqual({ ok: true });
    expect(readFileSync(join(tree, 'rapitas-mobile/.dart_tool/package_config.json'), 'utf-8')).toBe(
      '{"own":true}',
    );
  });
});
