/**
 * Resolved-merge verifier
 *
 * Builds the check a strategy-resolved merge must pass before it is committed:
 * the lightweight type/lint gate plus the touched test files and the test files
 * that directly import the touched files (never a directory or the whole suite).
 * Not responsible for resolving or rolling back (resolve-strategies.ts).
 */

import { posix } from 'path';
import { createLogger } from '../../../config/logger';

const log = createLogger('workflow:resolve-verify');

const BACKEND_DIR = 'rapitas-backend';
/** Test files of any project in the repo, whether or not this verifier can run them. */
const TEST_FILE = /([._](test|spec)\.[cm]?[jt]sx?|_test\.(dart|py|go)|(^|\/)test_[^/]+\.py)$/;
const JS_EXT = /\.[cm]?[jt]sx?$/;
const TEST_PATHSPECS = ['*.test.*', '*.spec.*', '*_test.*', '*_spec.*'];
// A relative, aliased or Dart package specifier after from/import/require, or on a wrapped line.
const IMPORT_PATTERN =
  '((from|import|require)[[:space:]]*[(]?[[:space:]]*|^[[:space:]]*)' +
  '[\'"`]([.]|@/|~/|package:)[^\'"`]*[\'"`]';
const TIMEOUT_MS = 5 * 60 * 1000;
const KILL_GRACE_MS = 5_000;

/** Side effects of the verifier — injectable so tests never spawn real runs. */
export interface ResolveVerifyDeps {
  /** Type/lint gate; true = open. */
  runGate: (taskId: number, cwd: string, sessionId?: number) => Promise<boolean>;
  /** `git <args>` keeping the exit code (grep: 0 = matched, 1 = none, other = error). */
  runGrep: (args: string[], cwd: string) => Promise<{ code: number; stdout: string }>;
  /** Runs backend test files (relative to rapitas-backend); must stop when `signal` aborts. */
  runTests: (backendCwd: string, files: string[], signal: AbortSignal) => Promise<boolean>;
}

const defaultDeps: ResolveVerifyDeps = {
  runGate: async (taskId, cwd, sessionId) => {
    const { runVerificationGate } = await import('../../agents/verification/verification-gate');
    return (await runVerificationGate(taskId, cwd, sessionId)).ok;
  },
  runGrep: async (args, cwd) => {
    const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'ignore' });
    const stdout = await new Response(proc.stdout).text();
    return { code: await proc.exited, stdout };
  },
  runTests: async (backendCwd, files, signal) => {
    const proc = Bun.spawn(['bun', 'test', '--isolate', ...files], {
      cwd: backendCwd,
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const stop = () => proc.kill();
    signal.addEventListener('abort', stop, { once: true });
    try {
      return (await proc.exited) === 0 && !signal.aborted;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  },
};

/**
 * Test files anywhere in the repo that directly import one of `files`. Each
 * specifier is resolved to a path, so quoting style, test suffix and directory
 * (index) imports do not matter and a same-named module elsewhere is ignored.
 *
 * @throws {Error} When git grep itself fails / grep が失敗した場合
 */
async function importingTests(
  d: ResolveVerifyDeps,
  cwd: string,
  files: string[],
): Promise<string[]> {
  if (files.length === 0) return [];
  const targets = new Set(files.map((f) => f.replace(JS_EXT, '')));
  for (const t of [...targets]) if (t.endsWith('/index')) targets.add(posix.dirname(t));
  const { code, stdout } = await d.runGrep(
    ['grep', '-z', '-o', '-I', '-E', '-e', IMPORT_PATTERN, '--', ...TEST_PATHSPECS],
    cwd,
  );
  if (code === 1) return [];
  if (code !== 0) throw new Error(`git grep exited ${code}`);
  const found = new Set<string>();
  for (const record of stdout.split('\n')) {
    const [test, match] = record.split('\0');
    const spec = match && /['"`]([^'"`]*)['"`]/.exec(match)?.[1];
    if (!spec || !TEST_FILE.test(test)) continue;
    let hit: boolean;
    if (spec.startsWith('.')) {
      const path = posix.join(posix.dirname(test), spec).replace(/\/$/, '');
      hit = targets.has(path.replace(JS_EXT, ''));
    } else {
      // Alias and Dart package roots are unknown here: match by suffix in the test's own project.
      const project = `${test.split('/')[0]}/`;
      const rest = spec.startsWith('package:')
        ? `lib/${spec.slice(spec.indexOf('/') + 1)}`
        : spec.slice(2);
      const suffix = `/${rest.replace(JS_EXT, '')}`;
      hit = [...targets].some((t) => t.startsWith(project) && t.endsWith(suffix));
    }
    if (hit) found.add(test);
  }
  return [...found];
}

/**
 * Create the verifier used after a strategy resolution.
 *
 * @param p - Task id, worktree, optional session, test-run timeout and dep overrides / 入力
 * @returns `(files) => ok`; false on any failure, exception, timeout, or a test it cannot run / 検証関数
 */
export function createResolvedVerifier(p: {
  taskId: number;
  cwd: string;
  sessionId?: number;
  timeoutMs?: number;
  deps?: Partial<ResolveVerifyDeps>;
}): (files: string[]) => Promise<boolean> {
  const d: ResolveVerifyDeps = { ...defaultDeps, ...p.deps };
  return async (files) => {
    try {
      if (!(await d.runGate(p.taskId, p.cwd, p.sessionId))) return false;
      const tests = new Set(files.filter((f) => TEST_FILE.test(f)));
      for (const t of await importingTests(d, p.cwd, files)) tests.add(t);
      const unrunnable = [...tests].filter(
        (t) => !t.startsWith(`${BACKEND_DIR}/`) || !JS_EXT.test(t),
      );
      if (unrunnable.length > 0) {
        // A test that cannot be run is not a passed test.
        log.warn({ taskId: p.taskId, unrunnable }, '[resolve-verify] cannot run these tests');
        return false;
      }
      if (tests.size === 0) return true;
      const backend = [...tests].map((t) => t.slice(BACKEND_DIR.length + 1));
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<boolean>((done) => {
        timer = setTimeout(() => {
          abort.abort();
          done(false);
        }, p.timeoutMs ?? TIMEOUT_MS);
      });
      try {
        const run = d.runTests(`${p.cwd}/${BACKEND_DIR}`, backend, abort.signal);
        const ok = await Promise.race([run, timedOut]);
        if (!abort.signal.aborted) return ok;
        // Let the killed run exit before the caller resets the tree under it (bounded wait).
        await Promise.race([run.catch(() => false), Bun.sleep(KILL_GRACE_MS)]);
        return false;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      log.warn({ taskId: p.taskId, err }, '[resolve-verify] verification could not complete');
      return false;
    }
  };
}
