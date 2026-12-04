/**
 * ci-repair-round / settle-judge: aggregate `CodeQL` case table (task 1754)
 *
 * Pins when the aggregate code-scanning row keeps a CI-repair round open. Pure:
 * imports nothing that loads prisma and never touches GitHub or the backend.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { judgeSettle, type SettleInput } from './settle-judge';

const V = 'a'.repeat(40);
const ANALYSIS = 'CodeQL Analysis (javascript)';

function reasonOf(failedChecks: string[], aggregate: string[]): string {
  const input: SettleInput = {
    task: {
      status: 'in-progress',
      workflowStatus: 'plan_approved',
      autoRunExcluded: false,
      haltReason: null,
      workflowDisabled: false,
    },
    activeWork: 0,
    inRound: true,
    verifiedHead: V,
    invalidatedBy: null,
    prHead: V,
    prHeadAfterChecks: V,
    checks: [
      { name: ANALYSIS, bucket: 'pass' },
      { name: 'Lint Code', bucket: 'pass' },
      ...aggregate.map((bucket) => ({ name: 'CodeQL', bucket })),
    ],
    failedChecks,
    gates: { required: [ANALYSIS, 'Lint Code'], conditional: [] },
    relation: 'same',
    worktree: { ok: true },
  };
  const d = judgeSettle(input);
  return d.settle ? 'settle' : d.reason;
}

describe('judgeSettle: aggregate CodeQL', () => {
  const cases: Array<[string, string[], string[], string]> = [
    ['C1 opened by CodeQL, aggregate red', ['CodeQL'], ['fail'], 'codeql_not_green'],
    ['C2 opened by CodeQL, aggregate pending', ['CodeQL'], ['pending'], 'codeql_not_green'],
    ['C3 opened by CodeQL, aggregate green', ['CodeQL'], ['pass'], 'settle'],
    ['C4 opened by another check, no aggregate row', ['Lint Code'], [], 'settle'],
    ['C5 opened by another check, aggregate red', ['Lint Code'], ['fail'], 'codeql_not_green'],
    ['C6 opened by CodeQL, aggregate not reported', ['CodeQL'], [], 'codeql_missing'],
    ['C7 opened by CodeQL, aggregate cancelled', ['CodeQL'], ['cancel'], 'codeql_not_green'],
    ['C8 opened by CodeQL, aggregate skipped', ['CodeQL'], ['skipping'], 'settle'],
    ['C9 aggregate reported twice, one red', ['CodeQL'], ['pass', 'fail'], 'codeql_not_green'],
    ['C10 CodeQL among others, not reported', ['Lint Code', 'CodeQL'], [], 'codeql_missing'],
    ['C11 no recorded failed checks, no aggregate row', [], [], 'settle'],
  ];

  test.each(cases)('%s', (_name, failedChecks, aggregate, expected) => {
    expect(reasonOf(failedChecks, aggregate)).toBe(expected);
  });

  test('the judged name is the one the CodeQL repair collector uses', () => {
    const read = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');
    const declared = "const CODEQL_CHECK_NAME = 'CodeQL';";
    expect(read('../code-scanning/collect-codeql-repair.ts')).toContain(`export ${declared}`);
    expect(read('settle-judge.ts')).toContain(declared);
  });
});
