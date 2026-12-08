/**
 * check-catalog/no-change-checks
 *
 * The proof a "no change needed" job carries instead of a test run (task 1781):
 * `no-change` marks that the plan declares no file AND the worktree has no
 * difference, `no-change-no-named-tests` that the plan and criteria name no
 * test. Not responsible for deciding whether a claim is accepted (see
 * workflow/verify-claim.no-change.ts).
 *
 * NOTE: Anything that cannot be read withholds the proof. This is why neither
 * parsePlanDeclaration (a broken fence reads as zero files) nor
 * getAllChangedFiles (a failed git reads as an empty diff) is used to decide.
 */
import {
  extractPlanDeclaredFiles,
  hasPlanDeclaredSection,
} from '../../../workflow/plan-declared-files';
import type { VerificationCheck } from '../verification-check-types';
import { runCmd } from '../verify-command-runner';
import { diffBaseRef } from '../verifier-changed-files';

const FENCE_MARK = '```';
const DECLARATION_CANDIDATE_RE = /`{3,}[ \t]*json:plan-declaration/gi;
// Line-anchored on both ends: a half-written fence must not read as a declaration.
const DECLARATION_RE = /^```json:plan-declaration[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/m;

type GitRunner = (command: string, cwd: string) => Promise<{ code: number; stdout: string }>;

/** What the job already knows when it asks for the proof. */
export interface NoChangeInput {
  /** Every changed path the job saw. */
  allChanged: string[];
  planContent: string | null | undefined;
  /** From namedTestMentions; null when unknown. */
  namedTests: readonly string[] | null;
  preferredBaseBranch?: string | null;
}

/**
 * Whether the plan is readable AND declares no file to change.
 *
 * NOTE: The RAW `files` value is read: a missing or non-array `files`, or
 * non-string items, all look empty after normalization.
 *
 * @param planContent - plan.md body / 計画本文
 * @returns True only for a confirmed zero; false when files are declared or the plan cannot be read / 0件と確かめられたときだけ true
 */
export function planDeclaresNoFile(planContent: string | null | undefined): boolean {
  if (!planContent?.trim()) return false;
  // An unclosed fence can hide the section that follows it.
  if ((planContent.split(FENCE_MARK).length - 1) % 2 !== 0) return false;
  const openings = [...planContent.matchAll(DECLARATION_CANDIDATE_RE)].length;
  if (openings > 1) return false;
  if (openings === 1) {
    const body = DECLARATION_RE.exec(planContent)?.[1];
    if (body === undefined) return false;
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return false;
    }
    const files = (raw as { files?: unknown } | null)?.files;
    if (!Array.isArray(files) || files.length !== 0) return false;
  } else if (!hasPlanDeclaredSection(planContent)) {
    return false;
  }
  // The prose section must agree with the fence.
  return extractPlanDeclaredFiles(planContent).length === 0;
}

/** True only when every git read succeeded and showed nothing. */
async function diffIsEmpty(
  workdir: string,
  preferredBaseBranch: string | null | undefined,
  run: GitRunner,
): Promise<boolean> {
  const base = await diffBaseRef(workdir, preferredBaseBranch);
  // 'HEAD' means no fork point was found, so committed changes would be invisible.
  if (base === 'HEAD') return false;
  const reads = [
    // No --diff-filter: a type change counts too.
    `diff --name-only ${base}`,
    `diff --cached --name-only ${base}`,
    // Committed changes that the worktree and index cancel out.
    `diff --name-only ${base} HEAD`,
    'ls-files --others --exclude-standard',
  ];
  for (const args of reads) {
    const res = await run(`git ${args}`, workdir);
    if (res.code !== 0 || res.stdout !== '') return false;
  }
  return true;
}

/**
 * The proofs for one job; empty unless both the plan and the diff are confirmed
 * to hold no change. git is only started once the plan side already holds.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param input - What the job measured / ジョブの入力
 * @param run - Command runner, replaceable to inject failures / コマンド実行（テストで差し替え）
 * @returns The proof checks, or [] / 証拠の検査。該当しなければ空
 */
export async function noChangeChecks(
  workdir: string,
  input: NoChangeInput,
  run: GitRunner = runCmd,
): Promise<VerificationCheck[]> {
  const { allChanged, planContent, namedTests, preferredBaseBranch } = input;
  if (allChanged.length > 0 || !planDeclaresNoFile(planContent)) return [];
  if (!(await diffIsEmpty(workdir, preferredBaseBranch, run))) return [];
  const proof = (name: VerificationCheck['name'], details: string): VerificationCheck => ({
    name,
    ran: true,
    ok: true,
    errorCount: 0,
    details,
  });
  const mark = proof('no-change', 'no-change: the plan declares no file and the diff is empty');
  if (namedTests === null || namedTests.length > 0) return [mark];
  return [mark, proof('no-change-no-named-tests', 'no-change-no-named-tests: no test is named')];
}
