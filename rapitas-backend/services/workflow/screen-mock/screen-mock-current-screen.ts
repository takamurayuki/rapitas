/**
 * screen-mock-current-screen
 *
 * Reads the screen a task is about to change, as it is on the running checkout, and
 * formats it for the instruction that asks for a mock. The model that draws a mock has
 * no tools, so a screen it is not handed is a screen it invents: the three mocks of
 * task 1951 dropped the output-target picker and fixed the file name to CLAUDE.md,
 * because only the feature's name reached the model.
 * Not responsible for deciding which task needs a mock or for checking the mock html.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** Total characters of screen source handed to the model, over all files. */
export const CURRENT_SCREEN_CHARS = 24_000;
/** Most screen files read for one task. */
export const CURRENT_SCREEN_MAX_FILES = 3;

const REPO_ROOT = path.join(import.meta.dir, '../../../..');
const SCREEN_PREFIX = 'rapitas-frontend/src/';

/** One screen source handed to the model. */
export interface CurrentScreenFile {
  /** Repository-relative path, forward slashes. */
  path: string;
  source: string;
  /** True when the source was cut to fit the budget. */
  clipped: boolean;
}

/**
 * Keep the planned files that are screen sources.
 *
 * NOTE: The list comes from a model's research, so it is treated as untrusted: only
 * relative `.tsx` paths under the frontend source, with no `..` segment, are kept.
 *
 * @param plannedFiles - Paths a task plans to change / タスクが変える予定のパス
 * @returns Screen sources, first ones only, without duplicates / 画面のソース（先頭から、重複なし）
 */
export function pickScreenFiles(plannedFiles: string[]): string[] {
  const picked: string[] = [];
  for (const raw of plannedFiles) {
    const file = raw.trim().replace(/\\/g, '/');
    if (!file.startsWith(SCREEN_PREFIX) || !file.endsWith('.tsx')) continue;
    if (file.split('/').includes('..')) continue;
    if (/\.(test|spec)\.tsx$/.test(file) || file.includes('/__tests__/')) continue;
    if (!picked.includes(file)) picked.push(file);
    if (picked.length === CURRENT_SCREEN_MAX_FILES) break;
  }
  return picked;
}

/**
 * Read the screen sources a task plans to change.
 *
 * @param plannedFiles - Paths a task plans to change / タスクが変える予定のパス
 * @param repoRoot - Checkout to read from; the running one by default / 読む場所（既定は稼働中のチェックアウト）
 * @returns The sources that exist, cut at the total budget / 存在するソース（合計の上限で切る）
 */
export async function readCurrentScreen(
  plannedFiles: string[],
  repoRoot: string = REPO_ROOT,
): Promise<CurrentScreenFile[]> {
  const files: CurrentScreenFile[] = [];
  let left = CURRENT_SCREEN_CHARS;
  for (const file of pickScreenFiles(plannedFiles)) {
    if (left <= 0) break;
    let source: string;
    try {
      source = await readFile(path.join(repoRoot, file), 'utf-8');
    } catch {
      // A file the task will create has no screen to show yet.
      continue;
    }
    const clipped = source.length > left;
    files.push({ path: file, source: clipped ? source.slice(0, left) : source, clipped });
    left -= Math.min(source.length, left);
  }
  return files;
}

/** A fence longer than any backtick run in the source, so the source cannot close it. */
function fenceFor(source: string): string {
  const longest = Math.max(0, ...(source.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Format the section of the mock instruction that shows the screen as it is.
 *
 * @param files - Sources read by {@link readCurrentScreen} / 読んだソース
 * @returns The section, also when nothing was read / 節の本文（読めなかったときも返す）
 */
export function formatCurrentScreenSection(files: CurrentScreenFile[]): string {
  if (files.length === 0) {
    return `## 今の画面
今の画面のコードは渡されていない（新しく作る画面か、読めなかった）。タスクの説明と調査の抜粋にある事実だけを使う。機能やファイルの名前から、今の画面にあるはずの要素・文言・ファイル名を想像で足さない。`;
  }
  const body = files
    .map((f) => {
      const fence = fenceFor(f.source);
      const cut = f.clipped ? '（長いため途中まで）' : '';
      return `### ${f.path}${cut}\n${fence}tsx\n${f.source}\n${fence}`;
    })
    .join('\n\n');
  return `## 今の画面（モックの土台）
次は、このタスクが変える画面の今のコード。モックはこの画面を土台にして描く。
- 今の画面にある要素・選択肢・操作は、タスクが変えると書いていない限り、そのまま残す。機能やファイルの名前から画面を想像で描かない。
- 見出しやボタンの文言が翻訳の鍵（t('…')）で書かれているところは、鍵の名前から読み取れる自然な日本語にしてよい。
- ここに無い定数や実行時の値（ファイル名・選択肢の中身・件数など）は、固有の名前や数を作らず、「（出力先のファイル名）」のように置き場所として書く。
- 利用者が選べるもの（一覧を map で並べている選択肢など）を、1つの値に固定して描かない。

${body}`;
}
