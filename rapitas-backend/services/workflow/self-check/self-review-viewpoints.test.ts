/**
 * self-review-viewpoints.test (task 1586, acceptance 2)
 *
 * The related past viewpoints sit next to task 1583's scenario table — in the
 * self-review prompt and in the response — and unrelated ones do not. The rows
 * of the table and the handoff decision stay as they were.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  resetViewpointFakes,
  seedTransition,
  fakeClock,
  fakeFailure,
} from '../../self-improvement/review-viewpoints/__tests__/viewpoint-fake.fixture';

const { runSelfReviewForJob } = await import('./self-review-once');

const NOW = new Date(Date.now() - 3_600_000);
const inputs = {
  acceptanceCriteria: ['照会に失敗したら撤退する'],
  taskText: 'T',
  planContent: '## 変更予定ファイル\n\n- `services/pay/charge.ts`\n',
};

const bounce = (taskId: number, summary: string, file: string) =>
  seedTransition(
    taskId,
    'verify_repair',
    {
      reason: `差分レビュー不合格: ${summary}`,
      findings: [{ severity: 'major', summary, gating: true, evidence: `${file}:1` }],
    },
    NOW,
  );

function run(taskId: number, prompts: string[], plan: string = inputs.planContent) {
  return runSelfReviewForJob(
    taskId,
    '.',
    { ...inputs, planContent: plan },
    {
      latest: async () => null,
      append: async () => {},
      loadDiff: async () => '1|+x',
      isOff: async () => false,
      callModel: async (_model, prompt) => {
        prompts.push(prompt);
        return '{"findings":[]}';
      },
    },
  );
}

beforeEach(() => {
  resetViewpointFakes();
  fakeClock.now = NOW;
  bounce(1, '照会に失敗すると課金状態が壊れる', 'services/pay/charge.ts');
  bounce(2, '画面の一覧が0件だと落ちる', 'app/other/list.tsx');
});

describe('past viewpoints beside the scenario table', () => {
  test('the related one follows the table in the prompt and is in the response', async () => {
    const prompts: string[] = [];
    const result = await run(601, prompts);
    const [prompt] = prompts;
    const at = prompt!.indexOf('照会に失敗すると課金状態が壊れる');
    expect(at).toBeGreaterThan(prompt!.indexOf('## 場面の表'));
    expect(at).toBeLessThan(prompt!.indexOf('## 評価観点'));
    expect(prompt).not.toContain('画面の一覧が0件だと落ちる');
    expect(result.pastViewpoints).toHaveLength(1);
    expect(result.pastViewpoints![0]).toContain('照会に失敗すると課金状態が壊れる');
    // The table rows the handoff requires are unchanged: criteria × perspectives.
    expect(result.scenarioRows).toHaveLength(6);
  });

  test('nothing related adds neither the section nor the field', async () => {
    const prompts: string[] = [];
    const result = await run(602, prompts, '## 変更予定ファイル\n\n- `docs/x/readme.md`\n');
    expect(prompts[0]).not.toContain('過去に指摘された観点');
    expect(result.pastViewpoints).toBeUndefined();
  });

  test('a failed read leaves the self-review as before', async () => {
    fakeFailure.transitions = true;
    const result = await run(603, []);
    expect(result.status).toBe('ok');
    expect(result.pastViewpoints).toBeUndefined();
  });
});
