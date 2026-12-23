/**
 * screen-mock-design-rules
 *
 * Picks the design rules a mock is drawn with from the repository the task works
 * in: rapitas's own document, the generated project's `docs/design/visual.md`, or
 * none. Not responsible for writing that document or for the prompt wording.
 */
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../../../config';
import { gitCommonDir } from '../../agents/orchestrator/git-operations/core/git-common-dir';
import { readProjectDoc } from '../../scheduling/requirements-document-reader';
import { readUxChecklist } from './ux-checklist';

// NOTE: From this file, not process.cwd(): the answer must not change with where the server started.
const RAPITAS_ROOT = path.join(import.meta.dir, '../../../..');
const DESIGN_DOC = path.join(RAPITAS_ROOT, 'docs/design/ui-design-language.md');
const DESIGN_DOC_CHARS = 12_000;
// NOTE: Rapitas's own document is longer than a project's budget; the whole of it must arrive.
const RAPITAS_DESIGN_DOC_CHARS = 24_000;

/** The rules to draw with; `designDoc: null` means the project has none. */
export type MockDesignRules =
  | { ok: true; designDoc: string | null; uxChecklist: string | null }
  | { ok: false };

/** One spelling per directory: Windows paths differ by case and short names only. */
function canonical(dir: string): string {
  let real = path.resolve(dir);
  try {
    real = realpathSync.native(real);
  } catch {
    // A missing directory keeps its resolved spelling.
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Whether a directory belongs to rapitas's own repository (also from a linked
 * worktree). When git cannot tell, only the rapitas root and below count.
 *
 * @param dir - Working directory of a task / タスクの作業場所
 * @param rapitasRoot - Override for tests / テスト用の rapitas ルート
 * @returns True for rapitas itself / rapitas 自身なら true
 */
export async function isRapitasRepository(
  dir: string,
  rapitasRoot: string = RAPITAS_ROOT,
): Promise<boolean> {
  const [own, rapitas] = await Promise.all([gitCommonDir(dir), gitCommonDir(rapitasRoot)]);
  if (own !== null && rapitas !== null) return canonical(own) === canonical(rapitas);
  const relative = path.relative(canonical(rapitasRoot), canonical(dir));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The repository a working directory belongs to, by the same decision the design
 * rules use, so notes and rules never disagree about what "the same repository" is.
 *
 * @param dir - Working directory; empty means rapitas itself / 作業場所。無指定は rapitas
 * @returns `rapitas`, the shared git dir, or the directory itself when git cannot tell / リポジトリのキー
 */
export async function mockRepositoryKey(dir: string | null | undefined): Promise<string> {
  const trimmed = dir?.trim();
  if (!trimmed || (await isRapitasRepository(trimmed))) return 'rapitas';
  return canonical((await gitCommonDir(trimmed)) ?? trimmed);
}

/**
 * Read the design rules for a task's mocks.
 *
 * @param taskId - The task / タスク
 * @returns The rules; `ok: false` only when rapitas's own document is unreadable / 決まり
 * @throws {Error} When the task cannot be read, so a project never gets rapitas's rules by accident / タスクを読めない場合
 */
export async function readMockDesignRules(taskId: number): Promise<MockDesignRules> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      workingDirectory: true,
      theme: { select: { workingDirectory: true, defaultBranch: true } },
    },
  });
  if (!task) throw new Error(`Task ${taskId} not found`);
  const dir = task.workingDirectory?.trim() || task.theme?.workingDirectory?.trim();
  // No working directory: the execution side then runs in rapitas itself.
  if (!dir || (await isRapitasRepository(dir))) {
    const uxChecklist = await readUxChecklist();
    try {
      const doc = await readFile(DESIGN_DOC, 'utf-8');
      return { ok: true, designDoc: doc.slice(0, RAPITAS_DESIGN_DOC_CHARS), uxChecklist };
    } catch {
      return { ok: false };
    }
  }
  const visual = await readProjectDoc(dir, 'design/visual.md', task.theme?.defaultBranch);
  return {
    ok: true,
    designDoc: visual?.trim() ? visual.slice(0, DESIGN_DOC_CHARS) : null,
    uxChecklist: await readUxChecklist(),
  };
}
