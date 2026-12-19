/**
 * ci-only-checks/color-literal-check
 *
 * In a project with visual rules (docs/design/visual.md), fails the verification
 * when the change adds a color outside the CSS variables (task 2064). Text
 * search only: not responsible for judging how a screen looks.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasVisualRules } from '../../../workflow/visual-direction/visual-rules-project';
import { timeCheck } from '../check-timing';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { diffBaseRef } from '../verifier-changed-files';
import { findColorLiterals, isColorScanTarget } from './color-literal-scan';
import { collectAddedLineNumbers } from './diff-added-lines';

const GUIDE = [
  '色は docs/design/visual.css の CSS の変数を var(--…) で使ってください。',
  '色でない文字列（要素の id `#add` など）も一致することがあります。',
  'その場合は変数のファイルに移すか、16進の形にならない名前にしてください。',
].join('\n');

const check = (
  result: Pick<VerificationCheck, 'ran' | 'ok' | 'errorCount' | 'details'> &
    Partial<VerificationCheck>,
): VerificationCheck => ({
  ...result,
  name: 'color-literal',
  details: result.details.slice(0, MAX_DETAIL_CHARS),
});

const cannotRun = (err: unknown): VerificationCheck =>
  check({
    ran: false,
    ok: false,
    errorCount: 0,
    unverifiable: true,
    details: `色の直書きを検査できませんでした\n${String(err)}`,
  });

/**
 * Search the added lines for colors written directly.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @param addedLines - Added-line source, replaced only by tests / テストで差し替える照会
 * @returns The check; unverifiable when the change cannot be read / 読めなければ unverifiable
 */
export async function colorLiteralCheck(
  workdir: string,
  preferredBaseBranch?: string | null,
  addedLines: typeof collectAddedLineNumbers = collectAddedLineNumbers,
): Promise<VerificationCheck> {
  const found: { file: string; text: string }[] = [];
  try {
    const added = await addedLines(workdir, await diffBaseRef(workdir, preferredBaseBranch));
    for (const [file, lines] of added) {
      // Other entries may not be readable files at all (a submodule is a directory).
      if (!isColorScanTarget(file)) continue;
      // Read the whole file: comments and template strings span unchanged lines.
      const content = readFileSync(join(workdir, file), 'utf8');
      for (const { line, endLine = line, value } of findColorLiterals(file, content)) {
        // A function written over several lines counts when any of them was added.
        const touched = [...lines].some((added) => added >= line && added <= endLine);
        if (touched) found.push({ file, text: `${file}:${line} ${value}` });
      }
    }
  } catch (err) {
    return cannotRun(err);
  }
  if (found.length === 0) {
    return check({ ran: true, ok: true, errorCount: 0, details: '色の直書きの追加はありません' });
  }
  return check({
    ran: true,
    ok: false,
    errorCount: found.length,
    failureFiles: [...new Set(found.map((f) => f.file))],
    // NOTE: The guide comes first so truncation never drops it.
    details: ['変数のファイル以外に色の直書きがあります', GUIDE, ...found.map((f) => f.text)].join(
      '\n',
    ),
  });
}

/**
 * Run the check where it applies.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @returns null for a project without visual rules, so nothing is recorded / 対象外は null
 */
export async function colorLiteralGate(
  workdir: string,
  preferredBaseBranch?: string | null,
): Promise<VerificationCheck | null> {
  try {
    if (!(await hasVisualRules(workdir, preferredBaseBranch))) return null;
  } catch (err) {
    return cannotRun(err);
  }
  return timeCheck('color-literal', () => colorLiteralCheck(workdir, preferredBaseBranch));
}
