/**
 * flutter-screen-capture
 *
 * Takes the finished Flutter screen for the result check (#2346): runs the screenshot tests the
 * task's diff adds or changes, in the task's worktree, and puts the PNG where the image window
 * reads it. Never installs or fetches anything.
 * Not responsible for deciding when to capture (screen-mock-result-question.ts).
 */
import { execFile, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../config/logger';
import { spawnQuiet } from '../../agents/verification/quiet-verification';
import { runCmd, type CmdResult } from '../../agents/verification/verify-command-runner';
import { MAX_RESULT_IMAGE_BYTES, resultImageFile } from './screen-mock-result-image';
import { isServableResultImage } from './screen-mock-result-view';

const log = createLogger('flutter-screen-capture');

const APP_DIR = 'rapitas-mobile';
const CAPTURE_TIMEOUT_MS = 300_000;
const REASON_CHARS = 300;
const SCREENSHOT_TEST = /^rapitas-mobile\/test\/.*_screenshot_test\.dart$/;
// NOTE: The path goes into a shell command line, so only these characters are let through.
const SAFE_TEST_PATH = /^rapitas-mobile\/test\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.dart$/;
const OUTPUT_VARIABLE = /Platform\.environment\[\s*['"]([A-Z0-9_]*SCREENSHOT_DIR)['"]\s*\]/g;
// NOTE: The test is code an agent wrote, so it gets none of the backend's secrets.
const PASSED_ENV = new Set([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'FLUTTER_ROOT',
  'PUB_CACHE',
  'LANG',
]);

/** Outcome of a capture: the image is in place, or why there is none. */
export type FlutterCaptureResult = { ok: true } | { ok: false; reason: string };

/** The process start and SDK lookup, replaced by tests that run without Flutter. */
export interface FlutterCaptureDeps {
  spawn: (command: string, options: SpawnOptions) => ChildProcess;
  findFlutter: () => string | null;
}

const defaultDeps: FlutterCaptureDeps = {
  spawn: spawnQuiet,
  findFlutter: () => Bun.which('flutter'),
};

/** A failure whose message is shown to the person. */
class CaptureFailure extends Error {}

const fail = (reason: string): never => {
  throw new CaptureFailure(reason);
};

/** One line without backticks, so command output cannot open a fence in the question body. */
const oneLine = (text: string) => text.replace(/[`\s]+/g, ' ').trim();

// An argument array, never a shell string: the base and the paths come from the repository.
function git(dir: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', ...args],
      { cwd: dir, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

const statOrNull = (file: string) =>
  lstat(file).catch((err) => {
    if (isMissing(err)) return null;
    throw err;
  });

const readOrNull = (file: string) =>
  readFile(file, 'utf-8').catch((err) => {
    if (isMissing(err)) return null;
    throw err;
  });

/** Removes the earlier images, so an old or other screen is never shown as this one. */
async function clearImages(worktree: string): Promise<void> {
  const folder = path.dirname(resultImageFile(worktree, 'result')!);
  const info = await statOrNull(folder);
  if (info && (info.isSymbolicLink() || !info.isDirectory())) {
    fail('.wf-screens がリンクかフォルダでないため使えません');
  }
  for (const name of ['result', 'result-dark']) {
    await rm(resultImageFile(worktree, name)!, { force: true });
  }
}

/** The screenshot tests the diff adds or changes, relative to the app folder. */
async function screenshotTests(worktree: string, base: string): Promise<string[]> {
  const listed = [
    await git(worktree, [
      'diff',
      base,
      '--name-only',
      '--no-renames',
      '--diff-filter=d',
      '-z',
      '--',
    ]),
    await git(worktree, ['ls-files', '--others', '--exclude-standard', '-z']),
  ].flatMap((out) => out.split('\0'));
  const tests = [...new Set(listed.filter((file) => SCREENSHOT_TEST.test(file)))].sort();
  if (tests.length === 0) fail('差分に撮影の試験がありません（*_screenshot_test.dart）');
  const unsafe = tests.find((file) => !SAFE_TEST_PATH.test(file));
  if (unsafe) fail(`撮影の試験のパスに使えない文字があります: ${unsafe}`);
  return tests.map((file) => file.slice(APP_DIR.length + 1));
}

/** The variable names the tests read their output folder from. */
async function outputVariables(appDir: string, tests: string[]): Promise<string[]> {
  const names = new Set<string>();
  for (const test of tests) {
    const source = await readFile(path.join(appDir, test), 'utf-8');
    for (const match of source.matchAll(OUTPUT_VARIABLE)) names.add(match[1]);
  }
  if (names.size === 0) fail('撮影の試験が出力先の環境変数（…SCREENSHOT_DIR）を読んでいません');
  return [...names];
}

async function copyByRename(source: string, target: string): Promise<void> {
  const content = await readFile(source);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { flag: 'wx' });
  await rename(temporary, target);
}

/** A worktree has no `.dart_tool`; the main checkout's is reused when the locks are the same. */
async function prepareDependencies(worktree: string): Promise<void> {
  const appDir = path.join(worktree, APP_DIR);
  const config = path.join('.dart_tool', 'package_config.json');
  if (await statOrNull(path.join(appDir, config))) return;
  const common = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const mainApp = path.join(path.dirname(common.trim()), APP_DIR);
  if (!(await statOrNull(path.join(mainApp, config)))) {
    fail('メインに依存の設定がありません（.dart_tool/package_config.json）');
  }
  const lockOf = async (dir: string) =>
    (await readOrNull(path.join(dir, 'pubspec.lock')))?.replace(/\r\n/g, '\n');
  const own = await lockOf(appDir);
  if (own === undefined || own !== (await lockOf(mainApp))) {
    fail('pubspec.lock がメインと違うため、依存の設定を写せません');
  }
  await mkdir(path.join(appDir, '.dart_tool'), { recursive: true });
  const graph = path.join('.dart_tool', 'package_graph.json');
  if (await statOrNull(path.join(mainApp, graph))) {
    await copyByRename(path.join(mainApp, graph), path.join(appDir, graph));
  }
  // Last: its presence is what says the settings are ready.
  await copyByRename(path.join(mainApp, config), path.join(appDir, config));
}

function commandFailure(result: CmdResult): string {
  if (result.code === 124) {
    return `撮影の試験が時間切れになりました（${CAPTURE_TIMEOUT_MS / 1000}秒）`;
  }
  const tail = oneLine(`${result.stdout}\n${result.stderr}`).slice(-200);
  return `撮影の試験が失敗しました（終了コード ${result.code}）: ${tail}`;
}

async function runTests(
  appDir: string,
  tests: string[],
  variables: string[],
  output: string,
  deps: FlutterCaptureDeps,
): Promise<void> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (PASSED_ENV.has(key.toUpperCase())) env[key] = value;
  }
  for (const name of variables) env[name] = output;
  const result = await runCmd(`flutter test --no-pub ${tests.join(' ')}`, appDir, {
    heavy: true,
    timeoutMs: CAPTURE_TIMEOUT_MS,
    spawn: (command, options) => deps.spawn(command, { ...options, env }),
  });
  if (result.code !== 0) fail(commandFailure(result));
}

/** Puts one written PNG at the served path, and refuses what the window would not serve. */
async function place(worktree: string, source: string, name: 'result' | 'result-dark') {
  const info = await statOrNull(source);
  if (!info?.isFile()) return false;
  if (info.size > MAX_RESULT_IMAGE_BYTES) fail('撮影した PNG が 5MB を超えています');
  const target = resultImageFile(worktree, name)!;
  await mkdir(path.dirname(target), { recursive: true });
  await rm(target, { force: true });
  await copyFile(source, target);
  if (await isServableResultImage(worktree, name)) return true;
  await rm(target, { force: true });
  return false;
}

/** `result.png` first, else the first PNG by name; the dark view has its own name. */
async function placeImages(worktree: string, output: string): Promise<void> {
  const pngs = (await readdir(output))
    .filter((name) => /\.png$/i.test(name) && name !== 'result-dark.png')
    .sort();
  const chosen = pngs.includes('result.png') ? 'result.png' : pngs[0];
  if (!chosen || !(await place(worktree, path.join(output, chosen), 'result'))) {
    fail('撮影の試験は終わりましたが、表示できる PNG が出ませんでした');
  }
  // The dark view is optional.
  await place(worktree, path.join(output, 'result-dark.png'), 'result-dark');
}

/**
 * Capture the Flutter screen of a task.
 *
 * @param input - The task's worktree and the commit its diff is read from / worktree と差分の基点
 * @param deps - Process start and SDK lookup (tests) / 起動と SDK の検索
 * @returns Success, or the reason to show the person; never throws / 成功、または人に見せる理由
 */
export async function captureFlutterScreen(
  input: { worktree: string | null; base: string },
  deps: FlutterCaptureDeps = defaultDeps,
): Promise<FlutterCaptureResult> {
  let output: string | null = null;
  try {
    const worktree = input.worktree ?? fail('タスクの worktree がありません');
    await clearImages(worktree);
    const appDir = path.join(worktree, APP_DIR);
    const tests = await screenshotTests(worktree, input.base);
    const variables = await outputVariables(appDir, tests);
    if (!deps.findFlutter()) fail('Flutter の SDK が見つかりません');
    await prepareDependencies(worktree);
    output = await mkdtemp(path.join(tmpdir(), 'flutter-shot-'));
    await runTests(appDir, tests, variables, output, deps);
    await placeImages(worktree, output);
    return { ok: true };
  } catch (err) {
    log.warn({ err }, '[flutter-capture] the screen could not be captured');
    const reason =
      err instanceof CaptureFailure
        ? err.message
        : `撮影の準備か実行に失敗しました: ${err instanceof Error ? err.message : String(err)}`;
    return { ok: false, reason: oneLine(reason).slice(0, REASON_CHARS) };
  } finally {
    if (output) {
      await rm(output, { recursive: true, force: true }).catch((err) =>
        log.warn({ err }, '[flutter-capture] the temporary folder was not removed'),
      );
    }
  }
}
