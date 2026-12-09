/**
 * requirement-replan-origin.test
 *
 * Task 1894: growth that is only the tests a requirement review asked for is
 * not counted; unrelated or product growth is kept as plan_growth_kept (task 1899). Real SQLite, through
 * evaluatePlanGrowth.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  BASE,
  GROWN,
  allowedOf,
  db,
  dispose,
  evaluatePlanGrowth,
  plan,
  resetCtl,
  seed,
  system,
} from './plan-growth-gate.test-setup';

// NOTE: Loaded after the setup's mocks — a static import can evaluate before them and keep the real client.
const { isEvidenceFile, isRequirementEvidenceGrowth } = await import('./requirement-replan-origin');

afterAll(dispose);
beforeEach(resetCtl);

const EVIDENCE = [
  'rapitas-backend/services/w/a.decisions.test.ts',
  'rapitas-backend/services/w/b.test.ts',
  'rapitas-backend/services/w/c.sqlite.test.ts',
  'rapitas-backend/services/w/test-helper-x.ts',
  'rapitas-backend/scripts/ci-gate-tests.txt',
  'rapitas-backend/scripts/sqlite-compat-tests.txt',
];

async function transition(taskId: number, cause: string, toStatus: string, createdAt?: Date) {
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'in_progress',
      toStatus,
      actor: 'system',
      cause,
      ...(createdAt ? { createdAt } : {}),
    },
  });
}
const approve = (id: number, at?: Date) => transition(id, 'auto_approve_plan', 'plan_approved', at);
const replan = (id: number, at?: Date) =>
  transition(id, 'requirement_evidence_replan', 'plan_created', at);

describe('growth made of requirement-replan evidence', () => {
  test('allows growth made only of requirement-replan evidence files', async () => {
    const id = await seed(plan([...BASE, ...EVIDENCE]));
    await approve(id);
    await replan(id);
    expect((await evaluatePlanGrowth(id, system)).verdict).toBe('pass');
    const [row] = await allowedOf(id);
    expect(JSON.parse(row.payload)).toMatchObject({ basis: 'requirement_replan_evidence' });
  });

  test('keeps growth unrelated to a requirement replan as a kept growth', async () => {
    const id = await seed(plan([...BASE, ...EVIDENCE]));
    await approve(id);
    expect((await evaluatePlanGrowth(id, system)).verdict).toBe('pass');
    const other = await seed(plan(GROWN));
    await approve(other);
    await replan(other);
    expect((await evaluatePlanGrowth(other, system)).verdict).toBe('pass');
  });

  test('keeps the growth, not as evidence, when a product file is mixed in', async () => {
    const files = [...BASE, ...EVIDENCE.slice(0, 5), 'rapitas-backend/services/w/p.ts'];
    const id = await seed(plan(files));
    await approve(id);
    await replan(id);
    expect((await evaluatePlanGrowth(id, system)).verdict).toBe('pass');
  });

  test('ignores a requirement replan older than the last approval', async () => {
    const id = await seed(plan([...BASE, ...EVIDENCE]));
    await replan(id);
    await approve(id);
    expect((await evaluatePlanGrowth(id, system)).verdict).toBe('pass');
  });

  test('orders same-instant rows by id', async () => {
    const id = await seed(plan([...BASE, ...EVIDENCE]));
    const at = new Date(5000);
    await approve(id, at);
    await replan(id, at);
    expect((await evaluatePlanGrowth(id, system)).verdict).toBe('pass');
  });
});

describe('isEvidenceFile', () => {
  test('matches evidence paths with backslashes', () => {
    expect(isEvidenceFile('rapitas-backend\\services\\w\\a.test.ts')).toBe(true);
    expect(isEvidenceFile('rapitas-backend\\scripts\\ci-gate-tests.txt')).toBe(true);
    expect(isEvidenceFile('rapitas-backend\\services\\w\\a.ts')).toBe(false);
  });
});

describe('unreadable or unapproved history', () => {
  test('does not excuse growth when no plan was ever approved', async () => {
    const id = await seed(plan([...BASE, ...EVIDENCE]));
    await replan(id);
    expect(await isRequirementEvidenceGrowth(id, EVIDENCE)).toBe(false);
  });

  test('treats growth as unrelated when the history cannot be read', async () => {
    const id = await seed(plan([...BASE, ...EVIDENCE]));
    await approve(id);
    await replan(id);
    const original = db.workflowTransition.findFirst;
    db.workflowTransition.findFirst = (() =>
      Promise.reject(new Error('db down'))) as typeof db.workflowTransition.findFirst;
    try {
      expect(await isRequirementEvidenceGrowth(id, EVIDENCE)).toBe(false);
    } finally {
      db.workflowTransition.findFirst = original;
    }
    expect(await isRequirementEvidenceGrowth(id, EVIDENCE)).toBe(true);
  });
});
