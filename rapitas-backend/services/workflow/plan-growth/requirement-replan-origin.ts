/**
 * requirement-replan-origin
 *
 * Decides whether a plan's growth is only the evidence (tests, their helpers,
 * the test lists) a requirement review asked for. Not responsible for carving
 * growth out or for judging a purpose defect.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';

const log = createLogger('requirement-replan-origin');

/** Cause recorded when verify bounced the task for an unmet completion condition. */
const REQUIREMENT_REPLAN_CAUSE = 'requirement_evidence_replan';

const TEST_LISTS: ReadonlySet<string> = new Set([
  'ci-gate-tests.txt',
  'sqlite-compat-tests.txt',
  'route-regression-tests.txt',
]);

/**
 * Whether a planned file is test evidence: a test, its helper or fixture, or a
 * test list.
 *
 * @param file - Path as written in the plan. / 計画に書かれたパス
 * @returns True for evidence files. / 証拠ファイルなら true
 */
export function isEvidenceFile(file: string): boolean {
  // Windows paths are compared with `/` so the same rule covers both.
  const path = file.trim().replace(/\\/g, '/');
  const name = path.slice(path.lastIndexOf('/') + 1);
  return (
    name.includes('.test.') ||
    path.includes('/__tests__/') ||
    path.startsWith('__tests__/') ||
    path.includes('__fixtures__') ||
    path.includes('test-helper') ||
    TEST_LISTS.has(name)
  );
}

/**
 * Whether every added file is evidence for a requirement review that bounced
 * the task after its last plan approval. A product file among them means the
 * scope really grew, so it is not excused.
 *
 * NOTE: Task 1888 — verify found two unmet completion conditions and the plan
 * grew by a new test, its helper and the test list; carving those out left the
 * task without the tests that prove its own conditions.
 *
 * @param taskId - Task whose plan grew. / 対象タスク
 * @param addedFiles - Files added over the baseline. / 基準から増えたファイル
 * @returns True when the growth is requirement-replan evidence only. / 証拠のみの増分なら true
 */
export async function isRequirementEvidenceGrowth(
  taskId: number,
  addedFiles: string[],
): Promise<boolean> {
  if (addedFiles.length === 0 || !addedFiles.every(isEvidenceFile)) return false;
  try {
    const [approved, replan] = await Promise.all([
      prisma.workflowTransition.findFirst({
        where: { taskId, toStatus: 'plan_approved' },
        orderBy: { id: 'desc' },
        select: { id: true },
      }),
      prisma.workflowTransition.findFirst({
        where: { taskId, cause: REQUIREMENT_REPLAN_CAUSE },
        orderBy: { id: 'desc' },
        select: { id: true },
      }),
    ]);
    // NOTE: A replan only follows an approved plan; none approved means the replan row is unrelated.
    if (!replan || !approved) return false;
    // A replan older than the last approval was already planned past.
    return replan.id > approved.id;
  } catch (err) {
    log.warn({ err, taskId }, '[requirement-replan-origin] could not read — treating as unrelated');
    return false;
  }
}
