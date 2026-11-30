/**
 * self-check-1568.test
 *
 * Acceptance criterion 3 (task 1583): the reasons task 1568 was sent back on
 * 2026-11-27, used as input, are found by the implementer-side check.
 *
 * Source of the fixture: the task 1583 description (2026-11-27). The original
 * bounce texts are not in the repository, so the four reasons named there are
 * used verbatim. What this test can show: (1) each reason falls into the
 * perspective that probes it, (2) that perspective's row is in the
 * implementer's scenario table, (3) when the self-review returns the reason
 * as a finding, it comes back to the implementer as an unprocessed finding.
 * That a model would find it on its own cannot be reproduced in a unit test.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildScenarioRows,
  classifyPerspective,
  scenarioId,
} from '../../agents/verification/review-criteria';
import { runSelfReview } from './self-review-runner';
import { decideHandoff } from './self-check-handoff';
import { implementerSelfCheckPrompt } from '../workflow-verification-evidence-prompt';
import { PERSPECTIVE_LABELS } from '../../agents/verification/review-criteria';

const REASONS_1568 = [
  { text: '照会に失敗したときの撤退', perspective: 'read_failure' },
  { text: '二重の完了', perspective: 'duplicate' },
  { text: '共通の関数に足した切り替えを呼ぶ6経路', perspective: 'real_call' },
  { text: '所有を確かめた直後の割り込み', perspective: 'ordering' },
] as const;

const CRITERIA_1568 = ['CI 待ちに渡した項目は、もう自分のものでなければ進めず書き換えない'];

describe('task 1568 bounce reasons through the implementer-side check', () => {
  test.each(REASONS_1568)('$text → $perspective', ({ text, perspective }) => {
    expect(classifyPerspective(text)).toBe(perspective);
  });

  test("every reason's perspective has a row in the implementer's scenario table", () => {
    const ids = buildScenarioRows(CRITERIA_1568).map((r) => r.id);
    for (const r of REASONS_1568) expect(ids).toContain(scenarioId(1, r.perspective));
  });

  test("every reason's perspective is named in the implementer's self-check prompt", () => {
    const prompt = implementerSelfCheckPrompt('ja');
    for (const r of REASONS_1568) expect(prompt).toContain(PERSPECTIVE_LABELS[r.perspective].ja);
  });

  test('returned as self-review findings, they hold the handoff as unprocessed', async () => {
    const reply = JSON.stringify({
      findings: REASONS_1568.map((r, i) => ({
        severity: 'major',
        perspective: classifyPerspective(r.text),
        criterion: '受入基準1',
        summary: r.text,
        evidence: `services/workflow/x.ts:${i + 1}`,
        paths: [`services/workflow/x${i}.ts`],
      })),
    });
    const review = await runSelfReview(
      { taskTitle: '1568', acceptanceCriteria: CRITERIA_1568, diffText: '+change' },
      { isOff: async () => false, callModel: async () => reply },
    );
    expect(review.status).toBe('ok');
    const rows = review.scenarioRows.map((r) => ({ id: r.id, tests: ['x.test.ts'] }));
    const decision = decideHandoff({
      job: {
        runId: 'r',
        status: 'completed',
        ok: true,
        unverifiable: false,
        fingerprintAtFinish: 'fp',
        selfReview: review,
      },
      record: { runId: 'r', rows, dismissals: [] },
      currentFingerprint: 'fp',
      acceptanceCriteria: CRITERIA_1568,
    });
    expect(decision.ready).toBe(false);
    const blocker = decision.blockers.find((b) => b.kind === 'unprocessed_findings');
    expect(blocker?.ids).toHaveLength(REASONS_1568.length);
    for (const r of REASONS_1568) {
      expect(blocker?.ids?.some((k) => k.startsWith(`${r.perspective}|AC1|`))).toBe(true);
    }
  });
});
