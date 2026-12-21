/**
 * caller-names tests
 *
 * Static check that each of the five auxiliary AI call sites passes its AI_CALLER name.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('caller names', () => {
  test('purpose-defect-judge が caller を渡す', () => {
    expect(read('services/workflow/plan-growth/purpose-defect-judge.ts')).toContain(
      'caller: AI_CALLER.planGrowth',
    );
  });
  test('plan-decision-judge が caller を渡す', () => {
    expect(read('services/workflow/plan-decision/plan-decision-judge.ts')).toContain(
      'caller: AI_CALLER.planDecision',
    );
  });
  test('contradiction と sweep が caller を渡す', () => {
    expect(read('services/memory/contradiction.ts')).toContain('caller: AI_CALLER.contradiction');
    expect(read('services/memory/contradiction-sweep.ts')).toContain(
      'caller: AI_CALLER.contradiction',
    );
  });
  test('runAIReview が caller を渡す', () => {
    expect(
      read('routes/agents/execution/post-handlers/post-execution-review-helpers.ts'),
    ).toContain('caller: AI_CALLER.diffReview');
  });
});
