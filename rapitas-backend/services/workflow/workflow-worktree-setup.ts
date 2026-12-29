/**
 * Workflow Worktree Setup
 *
 * Runs the target worktree's own scripts/setup-worktree.cjs once before an
 * implementer / verifier is launched, so the agent does not spend a turn on it.
 * Never throws, never installs dependencies, and does nothing in repositories
 * that have no such script. Not responsible for prompt text (see
 * workflow-worktree-ready-note.ts).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:worktree-setup');

// NOTE: Same ceiling as worktree-preflight's SETUP_TIMEOUT_MS.
const SETUP_TIMEOUT_MS = 120_000;

// NOTE: auto_verifier also goes through the CLI executor and works in the worktree,
// so it needs the same preparation as the human-facing verifier.
const SETUP_ROLES: ReadonlySet<string> = new Set(['implementer', 'verifier', 'auto_verifier']);

/** Outcome of one command run. */
export type SetupRunResult = { ok: boolean; timedOut?: boolean };

/** Injectable command runner (tests avoid spawning a real process). */
export type SetupRunner = (
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<SetupRunResult>;

/** Injectable dependencies. */
export interface SetupDeps {
  runner?: SetupRunner;
  scriptExists?: (scriptPath: string) => boolean;
}

const defaultRunner: SetupRunner = (file, args, opts) =>
  new Promise((resolve) => {
    // No shell: arguments are passed as an array, so paths need no quoting.
    execFile(file, args, { cwd: opts.cwd, timeout: opts.timeoutMs, windowsHide: true }, (err) => {
      if (!err) return resolve({ ok: true });
      resolve({ ok: false, timedOut: (err as { killed?: boolean }).killed === true });
    });
  });

/**
 * Run the worktree's setup script once for an implementer or verifier.
 *
 * The script is idempotent, so it runs every time without checking whether the
 * worktree is already prepared (`--check` exits 0 even when nothing is linked).
 *
 * @param params - Worktree path and the role about to start / 作業場所と起動する役割
 * @param deps - Injectable runner and existence check / テスト用の注入
 * @returns `ready: true` only when the script ran and succeeded / 成功したときだけ ready
 */
export async function prepareWorktreeForAgent(
  params: { workdir: string | null | undefined; role: string },
  deps: SetupDeps = {},
): Promise<{ ready: boolean }> {
  const { workdir, role } = params;
  if (!workdir || !SETUP_ROLES.has(role)) return { ready: false };
  const scriptPath = path.join(workdir, 'scripts', 'setup-worktree.cjs');
  try {
    if (!(deps.scriptExists ?? existsSync)(scriptPath)) return { ready: false };
    const result = await (deps.runner ?? defaultRunner)('node', [scriptPath], {
      cwd: workdir,
      timeoutMs: SETUP_TIMEOUT_MS,
    });
    if (!result.ok) {
      log.warn(
        { workdir, timedOut: result.timedOut },
        '[worktree-setup] setup failed; agent will run it',
      );
      return { ready: false };
    }
    return { ready: true };
  } catch (err) {
    log.warn({ err, workdir }, '[worktree-setup] setup threw; agent will run it');
    return { ready: false };
  }
}
