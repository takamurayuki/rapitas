/**
 * parallel-safety-rules.no-repo-change.test
 *
 * Task 1830 case table for the pair rule: a side declaring no repository change
 * is never refused for plan files, while a side that merely names none, a stated
 * dependency and a contradictory declaration are judged as before.
 */
import { describe, expect, test } from 'bun:test';
import {
  collectPlanFiles,
  judgePair,
  type PairContext,
  type PairSide,
} from '../parallel-safety-rules';

const FILE = 'rapitas-backend/services/alpha/a.ts';
const ANY_FILE = 'rapitas-backend/tsconfig.json';
const declared = (files: string[], mark = true) =>
  `\`\`\`json:plan-declaration\n${JSON.stringify({
    version: 1,
    files,
    ...(mark ? { repositoryChanges: 'none' } : {}),
  })}\n\`\`\`\n`;
const NO_CHANGE = declared([]);
const prose = (file: string) => `- \`${file}\`\n`;

const side = (taskId: number, plan: string | null): PairSide => ({
  taskId,
  plan,
  description: null,
});
const ctx = (over: Partial<PairContext> = {}): PairContext => ({
  requirePlans: true,
  tableLinked: false,
  incompleteTaskIds: new Set<number>(),
  ...over,
});

describe('judgePair — a plan that changes nothing', () => {
  test.each([
    ['candidate declares, running task has files', NO_CHANGE, prose(FILE)],
    ['candidate declares, running task has no plan', NO_CHANGE, null],
    ['running task declares, candidate has files', prose(FILE), NO_CHANGE],
    ['running task declares, candidate any-scoped', prose(ANY_FILE), NO_CHANGE],
    ['running task declares, candidate has no plan', null, NO_CHANGE],
    ['both declare', NO_CHANGE, NO_CHANGE],
    ['declared, prose naming the other side', prose(ANY_FILE) + NO_CHANGE, prose(FILE)],
    ['declared, prose naming the same file', prose(FILE) + NO_CHANGE, prose(FILE)],
  ])('%s → ok', (_name, candidate, active) => {
    expect(judgePair(side(20, candidate), side(10, active), ctx())).toEqual({ ok: true });
  });

  test.each([
    ['unmarked empty candidate', declared([], false), prose(FILE), 'candidate_plan_missing'],
    ['unmarked empty running task', prose(FILE), declared([], false), 'active_plan_missing'],
    ['no candidate plan', null, prose(FILE), 'candidate_plan_missing'],
    ['contradiction, same file', declared([FILE]), prose(FILE), 'file_overlap'],
    ['contradiction, no real file', declared(['verify.md']), prose(FILE), 'candidate_plan_missing'],
  ])('%s → %s', (_name, candidate, active, reason) => {
    expect(judgePair(side(20, candidate), side(10, active), ctx())).toMatchObject({
      ok: false,
      reason,
    });
  });

  test('a dependency link is still refused', () => {
    expect(
      judgePair(side(20, NO_CHANGE), side(10, prose(FILE)), ctx({ tableLinked: true })),
    ).toMatchObject({ ok: false, reason: 'dependency_link' });
  });

  test('the declared plan claims no files', () => {
    expect(collectPlanFiles(prose(ANY_FILE) + NO_CHANGE)).toEqual({
      files: [],
      patterns: [],
      ignoredPatterns: [],
    });
  });
});
