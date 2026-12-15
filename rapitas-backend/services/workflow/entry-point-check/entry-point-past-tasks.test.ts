/**
 * entry-point-past-tasks.test
 *
 * Replays completed, never-bounced tasks (1882, 1885, 1890, 1892, 1896): the
 * plan's rows verbatim and the import / call lines of their merged tests. Pins
 * which rows this check would have returned once, so a rule change shows its
 * effect on real wording.
 *
 * NOTE: Four rows are returned. Each is a case the name match cannot see (the
 * test goes through a higher entry, or relies on a check outside the diff); no
 * phrasing is interpreted to excuse them, and each costs at most one round.
 */
import { describe, expect, test } from 'bun:test';
import { evaluateEntryRows } from './entry-point-match';

interface PastTask {
  id: number;
  entries: string[];
  tests: string[];
  returned: number[];
  unchecked: number[];
}

const PAST: PastTask[] = [
  {
    id: 1882,
    entries: [
      '`.github/workflows/test-lint.yml` の `rust-check` job、「Test the desktop dev-server scripts」',
      '同じ手順が実行する `dev-stop-ports.test.cjs` の `listener()`',
    ],
    tests: [
      'function listener(lifetimeMs = 60_000) {\nconst a = await listener();',
      "const WORKFLOW = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'test-lint.yml');",
    ],
    returned: [],
    unchecked: [],
  },
  {
    id: 1885,
    entries: [
      '`adversarial-diff-review-prompt.ts` の `buildDiffReviewPrompt` と `verifier-seat.ts` の `buildVerifierPrompt` 経由。いずれも `reviewDiffAdversarially`（`adversarial-diff-review.ts`）から呼ばれる',
      '`adversarial-diff-review.ts` の `reviewDiffAdversarially`',
      '`two-seat-jury-run.ts:261` の `runTwoSeatJury` → `askVerifier`（争点があるときだけ呼ばれる）',
      '`reviewDiffAdversarially`',
    ],
    tests: [
      "import { buildDiffReviewPrompt } from './adversarial-diff-review-prompt';\nimport { buildVerifierPrompt } from './verifier-seat';",
      "const { reviewDiffAdversarially, resetJurorHealth } = await import('./adversarial-diff-review');\nawait reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });",
    ],
    // Row 3: reached through reviewDiffAdversarially, one level above the entry written.
    returned: [2],
    unchecked: [],
  },
  {
    id: 1890,
    entries: [
      '`status-transition.ts` の `computeAndApplyStatusTransition`（`runVerifySaveGate`）',
      '同上',
      '`workflow-cli-executor-verify-gate.ts` の `resolveVerifyPhaseStatus`',
      '同上',
      '`status-transition.ts` の `runLateFailTransition`',
      '`workflow-role-prompts.ts` の verifier プロンプト',
    ],
    tests: [
      "const { computeAndApplyStatusTransition } = await import('./status-transition');",
      "const { resolveVerifyPhaseStatus } = await import('./workflow-cli-executor-verify-gate');",
      "const { runLateFailTransition } = await import('./transition');",
      "import { buildRoleTexts } from './workflow-role-prompts';",
    ],
    returned: [],
    unchecked: [1, 3],
  },
  {
    id: 1892,
    entries: [
      '`routes/workflow/index.ts` の `workflowDomainRoutes`',
      '`plan-declaration-files.routes.ts` の POST ハンドラ',
      '同じ POST ハンドラ',
      '`declaration-addition-apply.ts` の `applyDeclarationAddition`',
      '`parsePlanDeclaration`（振る舞いは不変）',
    ],
    tests: [
      "import { parsePlanDeclaration } from '../../services/workflow/plan-deviation/declaration-parser';\nconst { default: routes } = await import('./plan-declaration-files.routes');",
      "import { addFilesToDeclaration, validateAdditionPaths } from '../declaration-addition';",
    ],
    // Row 1: verified by generate:route-barrels:check, not by a test.
    // Row 4: reached through the POST route, one level above the entry written.
    returned: [0, 3],
    unchecked: [2],
  },
  {
    id: 1896,
    entries: [
      '`task-query-routes.ts` の `GET /`（全件と `since`）から `attachAutoRunCardStatus`',
      '同上',
      '同上',
      '`theme-auto-run-waits.ts` の `listAwaitingApproval`',
    ],
    tests: [
      "const { taskQueryRoutes } = await import('../../routes/tasks/core/task-query-routes');",
    ],
    // Row 4: the plan relied on an existing test the diff does not touch.
    returned: [3],
    unchecked: [1, 2],
  },
];

describe('過去の完了タスクの照合', () => {
  test.each(PAST)('task $id', ({ entries, tests, returned, unchecked }) => {
    const rows = entries.map((entry, i) => ({ component: `p${i}`, entry, test: `t${i}` }));
    const result = evaluateEntryRows(rows, tests);
    expect(result.missing).toEqual(returned.map((i) => rows[i]!));
    expect(result.unchecked).toEqual(unchecked.map((i) => rows[i]!));
  });
});
