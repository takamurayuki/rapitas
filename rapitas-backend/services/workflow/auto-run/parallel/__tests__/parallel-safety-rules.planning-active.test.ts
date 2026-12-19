/**
 * parallel-safety-rules.planning-active.test
 *
 * Task 2052: a running task that is still researching (no plan yet, not writing
 * code) must not refuse a candidate that has a plan. Every later stage, and an
 * unreadable status, still refuses.
 */
import { describe, test, expect } from 'bun:test';
import { judgePair, type PairSide } from '../parallel-safety-rules';

const plan = (file: string) => `## 変更予定ファイル\n- \`${file}\``;
const FILE = 'rapitas-backend/services/alpha/a.ts';
const candidate: PairSide = { taskId: 20, plan: plan(FILE), description: null };
const active = (over: Partial<PairSide>): PairSide => ({
  taskId: 10,
  plan: null,
  description: null,
  ...over,
});
const judge = (a: PairSide, c: PairSide = candidate) =>
  judgePair(c, a, { requirePlans: true, tableLinked: false, incompleteTaskIds: new Set() });
const refused = { ok: false, reason: 'active_plan_missing' };

describe('judgePair — running task without a plan', () => {
  test('null status is research', () => {
    expect(judge(active({ workflowStatus: null }))).toEqual({ ok: true });
  });

  test.each([
    ['draft', 'standard'],
    ['research_done', 'standard'],
    ['research_done', null],
    ['draft', 'lightweight'],
  ])('%s (%s) is research', (workflowStatus, workflowMode) => {
    expect(judge(active({ workflowStatus, workflowMode }))).toEqual({ ok: true });
  });

  test('unreadable status refuses', () => {
    expect(judge(active({}))).toMatchObject(refused);
    expect(judge(active({ workflowStatus: null }))).toEqual({ ok: true });
  });

  test('lightweight research_done refuses', () => {
    const at = (workflowMode: string) =>
      judge(active({ workflowStatus: 'research_done', workflowMode }));
    expect(at('lightweight')).toMatchObject(refused);
    expect(at('standard')).toEqual({ ok: true });
  });

  test('later statuses refuse', () => {
    for (const workflowStatus of [
      'plan_created',
      'plan_approved',
      'in_progress',
      'awaiting_question',
      'verify_done',
    ]) {
      expect(judge(active({ workflowStatus }))).toMatchObject(refused);
    }
    expect(judge(active({ workflowStatus: 'research_done' }))).toEqual({ ok: true });
  });

  test('planless candidate unchanged', () => {
    const bare: PairSide = { taskId: 20, plan: null, description: null };
    expect(judge(active({ workflowStatus: 'draft' }), bare)).toMatchObject({
      ok: false,
      reason: 'candidate_plan_missing',
    });
  });

  test('planned running task with a shared file still refuses as file_overlap', () => {
    expect(judge(active({ plan: plan(FILE), workflowStatus: 'draft' }))).toMatchObject({
      ok: false,
      reason: 'file_overlap',
    });
  });
});
