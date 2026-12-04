/**
 * plan-question-block-record tests
 *
 * What is recorded when the question budget blocks a task (the three states of
 * the implementation changes) and when the resume section is shown.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildPlanQuestionBlockSection,
  collectPlanQuestionBlockRecord,
  type BlockRecordProbes,
  type PlanQuestionBlockRecord,
} from './plan-question-block-record';

const probes = (over: Partial<BlockRecordProbes> = {}): BlockRecordProbes => ({
  latestWorktree: async () => '/wt/task-1',
  baseBranch: async () => 'develop',
  usable: async () => true,
  resolveBase: async () => 'abc123',
  diff: async () => [{ filename: 'src/a.ts' }, { filename: 'src/b.ts' }],
  ...over,
});

const collect = (over: Partial<BlockRecordProbes> = {}, question = '# 質問', timeoutMs?: number) =>
  collectPlanQuestionBlockRecord(1537, question, probes(over), timeoutMs);

describe('collectPlanQuestionBlockRecord', () => {
  test('lists the changed files and the worktree', async () => {
    expect(await collect()).toEqual({
      pendingQuestion: '# 質問',
      implementationChanges: {
        status: 'listed',
        files: ['src/a.ts', 'src/b.ts'],
        totalFiles: 2,
        worktreePath: '/wt/task-1',
      },
    });
  });

  test('an empty diff is "none"', async () => {
    const r = await collect({ diff: async () => [] });
    expect(r.implementationChanges).toMatchObject({ status: 'none', files: [], totalFiles: 0 });
  });

  const fail = async (): Promise<never> => {
    throw new Error('boom');
  };
  test.each<[string, Partial<BlockRecordProbes>]>([
    ['no worktree record', { latestWorktree: async () => null }],
    ['a failed session read', { latestWorktree: fail }],
    ['an unusable worktree', { usable: async () => false }],
    ['no base ref', { resolveBase: async () => null }],
    ['a failed diff', { diff: fail }],
  ])('%s is "unknown" with a note, never "no changes"', async (_name, over) => {
    const r = await collect(over);
    expect(r.implementationChanges.status).toBe('unknown');
    expect(r.implementationChanges.note).toBeTruthy();
    expect(r.pendingQuestion).toBe('# 質問');
  });

  test('a probe that hangs times out as "unknown"', async () => {
    const r = await collect({ diff: () => new Promise(() => {}) }, '# 質問', 5);
    expect(r.implementationChanges).toMatchObject({
      status: 'unknown',
      worktreePath: '/wt/task-1',
    });
  });

  test('keeps exactly 100 files and 6000 characters, and says when it cut', async () => {
    const files = (n: number) => async () =>
      Array.from({ length: n }, (_, i) => ({ filename: `f${i}.ts` }));
    const atLimit = await collect({ diff: files(100) }, 'q'.repeat(6000));
    expect(atLimit.implementationChanges.files).toHaveLength(100);
    expect(atLimit.pendingQuestion).toBe('q'.repeat(6000));
    const over = await collect({ diff: files(101) }, 'q'.repeat(6001));
    expect(over.implementationChanges.files).toHaveLength(100);
    expect(over.implementationChanges.totalFiles).toBe(101);
    expect(over.pendingQuestion).toContain('全6001字');
  });
});

const record: PlanQuestionBlockRecord = {
  pendingQuestion: '# 質問\n```json:options\n{}\n```',
  implementationChanges: {
    status: 'listed',
    files: ['src/a.ts'],
    totalFiles: 3,
    worktreePath: '/wt/task-1',
  },
};
const row = (cause: string, metadata: unknown) => ({
  findLatest: async () => ({ cause, metadata: JSON.stringify(metadata) }),
});

describe('buildPlanQuestionBlockSection', () => {
  test.each(['ja', 'en'] as const)('shows the question and the files (%s)', async (language) => {
    const section = await buildPlanQuestionBlockSection(
      1537,
      language,
      row('plan_question_budget_exhausted', { axis: 'agent', ...record }),
    );
    expect(section).toContain('~~~~');
    expect(section).toContain('```json:options');
    expect(section).toContain('src/a.ts');
    expect(section).toContain('/wt/task-1');
    expect(section).toContain('agent');
    expect(section).toContain(language === 'ja' ? '全3件' : '3 in total');
  });

  test.each([
    ['unknown', '確認できませんでした', 'could not be checked'],
    ['none', '変更はありませんでした', 'There were no changes'],
  ] as const)('says so when the changes are %s', async (status, ja, en) => {
    const deps = row('operator_action_wait_exhausted', {
      axis: 'operator',
      pendingQuestion: 'Q',
      implementationChanges: { status, files: [], totalFiles: 0, worktreePath: null },
    });
    expect(await buildPlanQuestionBlockSection(1, 'ja', deps)).toContain(ja);
    expect(await buildPlanQuestionBlockSection(1, 'en', deps)).toContain(en);
  });

  test.each<[string, { cause: string; metadata: string | null } | null]>([
    ['no row', null],
    ['a later release', { cause: 'file_saved:verify', metadata: '{}' }],
    [
      'a stop recorded before this change',
      { cause: 'plan_question_budget_exhausted', metadata: '{}' },
    ],
    ['no metadata', { cause: 'plan_question_budget_exhausted', metadata: null }],
    ['broken metadata', { cause: 'plan_question_budget_exhausted', metadata: '{' }],
  ])('is empty with %s', async (_name, latest) => {
    expect(await buildPlanQuestionBlockSection(1, 'ja', { findLatest: async () => latest })).toBe(
      '',
    );
  });

  test('is empty when the history cannot be read', async () => {
    const deps = {
      findLatest: async (): Promise<never> => {
        throw new Error('db down');
      },
    };
    expect(await buildPlanQuestionBlockSection(1, 'ja', deps)).toBe('');
  });
});
