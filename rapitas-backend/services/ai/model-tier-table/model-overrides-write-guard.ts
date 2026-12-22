/**
 * model-tier-table/model-overrides-write-guard
 *
 * Refuses writes to the production overrides files when the caller runs from a
 * working copy (`.worktrees/` or `.verification-logs/`). Not responsible for
 * guarding reads or writes to any other directory.
 */
import { resolve } from 'path';
import { createLogger } from '../../../config/logger';

const log = createLogger('model-tier-table:write-guard');

const WORKING_COPY_SEGMENTS = ['.worktrees', '.verification-logs'];

// Split on both separators; Windows paths compare without case.
function segmentsOf(path: string): string[] {
  const full = resolve(path);
  return (process.platform === 'win32' ? full.toLowerCase() : full).split(/[\\/]+/);
}

const inWorkingCopy = (segments: string[]): boolean =>
  segments.some((s) => WORKING_COPY_SEGMENTS.includes(s));

/**
 * Throw when a working copy is about to write the production data directory.
 * The module, the cwd and the entry script are all checked because a throwaway
 * script can import the primary checkout's store by absolute path.
 *
 * @param targetDir - Directory about to be written / 書き込み先
 * @param moduleDir - `import.meta.dir` of the writing module / 書き込むモジュールの場所
 * @param runtime - cwd and entry script (tests only; defaults to the process) / テスト用の差し替え
 * @throws {Error} When the target is production and a source is in a working copy / 作業用コピーから本番へ書くとき
 */
export function assertModelOverridesWritable(
  targetDir: string,
  moduleDir: string,
  runtime?: { cwd: string; entry: string },
): void {
  const target = segmentsOf(targetDir);
  // A working copy's own `.data` is not production, so it stays writable.
  // Index arithmetic: the backend's TS `lib` predates Array.prototype.at.
  const [parent, leaf] = target.slice(-2);
  const production = parent === 'rapitas-desktop' && leaf === '.data' && !inWorkingCopy(target);
  if (!production) return;
  const { cwd, entry } = runtime ?? { cwd: process.cwd(), entry: Bun.main };
  const sources = Object.entries({ module: moduleDir, cwd, entry })
    .filter(([, path]) => inWorkingCopy(segmentsOf(path)))
    .map(([name]) => name);
  if (sources.length === 0) return;
  log.error(
    { targetDir, sources },
    'model-overrides: refused a write to production data from a working copy',
  );
  throw new Error(
    `model-overrides: refused to write ${targetDir} from a working copy (${sources.join(', ')})`,
  );
}
