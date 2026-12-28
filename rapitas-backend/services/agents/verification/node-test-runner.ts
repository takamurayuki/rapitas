/**
 * node-test-runner
 *
 * Everything specific to `node --test` files in the verification gate: which
 * files they are (`.test.cjs` / `.test.mjs` by name, `.test.js` by a direct
 * `node:test` load, TypeScript by that plus a project script), the command that runs them, the reporter flags and how the
 * TAP summary is read. Not responsible for running commands or judging a check.
 */
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import {
  comparableNames,
  UNCOMPARABLE,
  type FailedNames,
  type ReportItem,
} from './failed-item-names';
import { findScriptImports } from './node-script-tests';
import { quoteTestPaths } from './shell-safe-path';
import { resolveVerifyTestWorkers } from './test-parallelism';

const NODE_TEST_NAME_RE = /\.test\.[cm]js$/;
/** Importing one of these means the file is not a `node --test` test. */
const OTHER_RUNNERS = new Set(['bun:test', 'vitest', '@jest/globals', 'jest']);
const TYPESCRIPT_TEST_RE = /\.test\.tsx?$/;
const NODE_COMMAND_RE = /^node(?: --import [^\s"]+)* --test(?=\s|$)/;

/** TAP ends with this block; earlier `# ...` lines can be test console output. */
const TAP_SUMMARY_RE =
  /\n# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms [\d.]+\n*$/;

/**
 * Whether a test file is to be run by `node --test`. A `.test.cjs` / `.test.mjs`
 * file is, unless it imports another runner, since tests may reach `node:test`
 * through a shared helper. A `.test.js` file is shared with other runners, so it
 * is only when it loads `node:test` directly and no other runner. A TypeScript
 * file needs that and a package.json script that says how node is to run it.
 *
 * @param projectRoot - Directory `file` is relative to / 基準ディレクトリ
 * @param file - Test file / テストファイル
 * @returns False for other names and other runners. Unreadable files and syntax
 *   errors are true for `.cjs` / `.mjs` and false for `.js` / 他の名前と他ランナーは false。
 *   読めない場合と構文の誤りは .cjs・.mjs が true、.js が false
 */
export function isNodeTestFile(projectRoot: string, file: string): boolean {
  const nodeByDefault = NODE_TEST_NAME_RE.test(file);
  const typescript = TYPESCRIPT_TEST_RE.test(file);
  if (!nodeByDefault && !typescript && !file.endsWith('.test.js')) return false;
  if (typescript && findScriptImports(projectRoot, file) === null) return false;
  try {
    // NOTE: scanImports finds nothing past a `#!` line, so that line is dropped first
    // (`\s` also covers a leading byte-order mark).
    const source = readFileSync(join(projectRoot, file), 'utf8').replace(/^\s*#!.*/, '');
    // NOTE: Parsed, not regex-matched: a regex cannot tell code from comments and strings.
    const imports = new Bun.Transpiler({ loader: typescript ? 'tsx' : 'js' }).scanImports(source);
    if (imports.some(({ path }) => OTHER_RUNNERS.has(path))) return false;
    // NOTE: `require.resolve` only looks the path up; it does not load the runner.
    return (
      nodeByDefault ||
      imports.some(({ path, kind }) => path === 'node:test' && kind !== 'require-resolve')
    );
  } catch {
    // NOTE: A broken .cjs / .mjs test must fail visibly under node, never be skipped
    // silently. A .js file that cannot be read gives no evidence that it is node's.
    return nodeByDefault;
  }
}

/**
 * Builds the command that runs exactly `files` with node's test runner.
 *
 * @param files - Test files relative to the cwd / 実行対象
 * @param cores - Logical cores (defaults to this host) / 論理コア数
 * @param imports - `--import` preloads from findScriptImports / 先読みするモジュール
 * @returns Shell command / 実行コマンド
 */
export function buildNodeTestCommand(
  files: string[],
  cores?: number,
  imports: string[] = [],
): string {
  const workers = resolveVerifyTestWorkers(cores);
  const cap = workers === null ? '' : ` --test-concurrency=${workers}`;
  // NOTE: `node`, not process.execPath — in the backend that is bun.
  const preloads = imports.map((i) => ` --import ${i}`).join('');
  return `node${preloads} --test${cap} ${quoteTestPaths(files)}`;
}

/** The preloads one node test file needs; JavaScript files need none. */
function importsOf(projectRoot: string, file: string): string[] {
  return TYPESCRIPT_TEST_RE.test(file) ? (findScriptImports(projectRoot, file) ?? []) : [];
}

/**
 * Builds one command per file, as needed to read a TAP summary per file.
 *
 * @param projectRoot - Directory the files are relative to / 基準ディレクトリ
 * @param files - Files for which isNodeTestFile is true / node のテスト
 * @returns Shell commands in file order / 実行コマンド群
 */
export function buildNodeTestCommandPerFile(projectRoot: string, files: string[]): string[] {
  return files.map((f) => buildNodeTestCommand([f], undefined, importsOf(projectRoot, f)));
}

/**
 * Builds one command line for all files, joining runs that need different preloads.
 *
 * @param projectRoot - Directory the files are relative to / 基準ディレクトリ
 * @param files - Files for which isNodeTestFile is true / node のテスト
 * @param cores - Logical cores (defaults to this host) / 論理コア数
 * @returns Shell command / 実行コマンド
 */
export function buildJoinedNodeTestCommand(
  projectRoot: string,
  files: string[],
  cores?: number,
): string {
  const groups = new Map<string, { imports: string[]; files: string[] }>();
  for (const file of files) {
    const imports = importsOf(projectRoot, file);
    const key = imports.join(' ');
    const group = groups.get(key) ?? { imports, files: [] };
    group.files.push(file);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((g) => buildNodeTestCommand(g.files, cores, g.imports))
    .join(' && ');
}

/** True for commands built by buildNodeTestCommand. */
export function isNodeTestCommand(command: string): boolean {
  return NODE_COMMAND_RE.test(command);
}

/**
 * Adds a console report (spec, stdout) and a machine-readable one (TAP, file).
 *
 * @param command - Command from buildNodeTestCommand / 元のコマンド
 * @param outFile - TAP destination / TAP の出力先
 * @returns Command with reporter flags / レポーター付きコマンド
 */
export function withNodeReporter(command: string, outFile: string): string {
  // NOTE: node ignores flags placed after the file arguments, so they go first.
  return command.replace(
    NODE_COMMAND_RE,
    (start) =>
      `${start}` +
      ' --test-reporter=spec --test-reporter-destination=stdout ' +
      `--test-reporter=tap --test-reporter-destination="${outFile.replace(/\\/g, '/')}"`,
  );
}

export type NodeTapReport = { passed: number; failed: number } | { reason: string };

/** True for the TAP entry that stands for the test file itself. */
function isSelfEntry(name: string, cwd: string, file: string): boolean {
  return resolve(cwd, unescapeTap(name)) === resolve(cwd, file);
}

/** Undoes TAP's escaping of `\` and `#`. */
function unescapeTap(name: string): string {
  return name.replace(/\\([\\#])/g, '$1');
}

/**
 * Names the failed tests of ONE test file's TAP report. Which entries are not
 * test failures of their own is read from node's diagnostics, never guessed from
 * the names: a parent that failed only through its subtests (`subtestsFailed`),
 * and the file's own entry for a process-level failure (top level, `exitCode`).
 *
 * @param raw - TAP report content / レポート本文
 * @param cwd - Directory the test ran in / 実行ディレクトリ
 * @param file - The test file that was run / 実行したテストファイル
 * @returns Failed keys (parents included) and whether they can be compared / 失敗項目と比較不能の印
 */
export function parseNodeTapFailures(raw: string, cwd: string, file: string): FailedNames {
  const parents: string[] = [];
  const items: Array<
    ReportItem & { isFile: boolean; dropped: boolean; notOk: boolean; suite: boolean }
  > = [];
  /** The entry whose diagnostic block may come next. */
  let last: (typeof items)[number] | undefined;
  /** Indent of the diagnostic block being read; null outside one. */
  let block: string | null = null;
  const tap = raw.replace(/\r\n/g, '\n');
  for (const line of tap.split('\n')) {
    if (block !== null) {
      // NOTE: Exact indent only — message text inside a block is indented deeper.
      if (line === `${block}...`) block = null;
      else if (!last) continue;
      else if (line === `${block}failureType: 'subtestsFailed'`) last.failed = false;
      else if (line === `${block}type: 'suite'`) last.suite = true;
      else if (last.isFile && line.startsWith(`${block}exitCode: `)) last.dropped = true;
      continue;
    }
    const opening = line.match(/^( *)---$/);
    if (opening) {
      block = opening[1]!;
      continue;
    }
    last = undefined;
    const entry = line.match(/^( *)(# Subtest: |(?:not )?ok \d+ - )(.*)$/);
    if (!entry) continue;
    const depth = entry[1]!.length / 4;
    if (entry[2]!.startsWith('#')) {
      parents[depth] = entry[3]!;
      continue;
    }
    // A skipped / todo entry is no failure, but its path still counts.
    const name = entry[3]!.replace(/ # (TODO|SKIP)\b.*$/, '');
    const path = [...parents.slice(0, depth), name];
    last = {
      path,
      titles: path.map(unescapeTap),
      failed: entry[2]!.startsWith('not') && name === entry[3],
      notOk: entry[2]!.startsWith('not') && name === entry[3],
      suite: false,
      isFile: depth === 0 && isSelfEntry(name, cwd, file),
      dropped: false,
    };
    items.push(last);
  }
  // NOTE: The list is used only when the report is finished and accounts for every
  // entry: all of them against tests + suites, failed non-suites against fail + cancelled.
  const summary = tap.match(TAP_SUMMARY_RE);
  if (!summary) return UNCOMPARABLE;
  const [tests, , fail, cancelled] = summary.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const suites = Number(summary[0].match(/# suites (\d+)/)![1]);
  const failedTests = items.filter((item) => item.notOk && !item.suite).length;
  if (items.length !== tests + suites || failedTests !== fail + cancelled) return UNCOMPARABLE;
  return comparableNames(
    items.filter((item) => !item.dropped),
    cwd,
    file,
  );
}

/**
 * Reads the passed count from a completed TAP report of ONE test file.
 *
 * @param raw - TAP report content / レポート本文
 * @param cwd - Directory the test ran in / 実行ディレクトリ
 * @param file - The test file that was run / 実行したテストファイル
 * @returns The count, or why it cannot be trusted / 通過件数か、読めない理由
 */
export function parseNodeTapReport(raw: string, cwd: string, file: string): NodeTapReport {
  const tap = raw.replace(/\r\n/g, '\n');
  if (!tap.startsWith('TAP version 13\n')) return { reason: 'the report is not TAP output' };
  const summary = tap.match(TAP_SUMMARY_RE);
  if (!summary) return { reason: 'the report has no complete summary (the run was cut off?)' };
  const [tests, pass, fail, cancelled, skipped, todo] = summary.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (pass + fail + cancelled + skipped + todo !== tests) {
    return { reason: 'the summary counts do not add up' };
  }
  // NOTE: A file that defines no test may be reported as one passing test named
  // after the file itself; that entry is not a test case.
  const selfEntries = [...tap.matchAll(/^ok \d+ - (.*)$/gm)].filter(([, name]) =>
    isSelfEntry(name!, cwd, file),
  ).length;
  const passed = pass - selfEntries;
  if (passed < 0 || passed + fail + cancelled === 0) {
    return { reason: 'no test case was executed (no tests, or all skipped / todo)' };
  }
  return { passed, failed: fail + cancelled };
}
