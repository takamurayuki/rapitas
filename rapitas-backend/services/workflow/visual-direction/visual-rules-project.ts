/**
 * visual-rules-project
 *
 * Whether a generated project carries visual rules (docs/design/visual.md), the
 * completion criterion they add, and which tasks get it (task 2064). Imports no
 * database, so the payload builders can use it. Not responsible for writing the
 * criterion onto a task (visual-rules-task.ts).
 */
import { projectDocExists } from './visual-direction-presence';

/** The completion criterion of a screen or feature task in a project with visual rules. */
export const VISUAL_RULES_CRITERION =
  '色・文字・余白・角の丸み・ボタンの配置は docs/design/visual.md の決まりと CSS の変数を使う。変数のファイル以外に色の直書き（#rrggbb、rgb()、hsl()）を置かない';

/** Screen tasks and every feature task: which features change a screen is not known at filing. */
const TITLE_RE = /^\s*\[(UI|F-\d+)\]/;

/** rapitas detection; an object so tests can replace it. */
export const visualRulesRepository = {
  isRapitas: async (dir: string): Promise<boolean> => {
    // NOTE: Imported lazily — that module reaches the database at load.
    const { isRapitasRepository } = await import('../screen-mock/screen-mock-design-rules');
    return isRapitasRepository(dir);
  },
};

/**
 * Whether a task of this title receives the visual rules.
 *
 * @param title - Task title / タスク名
 * @returns True for `[UI]` and `[F-NN]` titles / 対象なら true
 */
export function isVisualRulesTaskTitle(title: string | null | undefined): boolean {
  return TITLE_RE.test(title ?? '');
}

/**
 * Whether the project in a directory has visual rules. rapitas itself never does.
 *
 * @param dir - Project or worktree directory / プロジェクトか worktree のディレクトリ
 * @param defaultBranch - Branch the documents are authoritative on / 正となるブランチ
 * @returns True when docs/design/visual.md exists / 文書があれば true
 * @throws {Error} git or the file system could not answer / 読み取りに失敗したとき
 */
export async function hasVisualRules(
  dir: string | null | undefined,
  defaultBranch?: string | null,
): Promise<boolean> {
  const root = dir?.trim();
  if (!root || (await visualRulesRepository.isRapitas(root))) return false;
  // The working tree answers without a fetch, so ask it first.
  if (await projectDocExists(root, 'design/visual.md')) return true;
  return defaultBranch?.trim() ? projectDocExists(root, 'design/visual.md', defaultBranch) : false;
}
