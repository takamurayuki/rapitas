/**
 * task-fit-wiring.test
 *
 * The parser and thresholds at their boundaries, and that the instruction and
 * the decisions actually reach the prompts — a gate the researcher is never
 * told about would pass everything (#1573).
 */
import { describe, it, expect, mock } from 'bun:test';

const none = async () => '';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config', () => ({
  prisma: { workflowTransition: { findFirst: async () => null } },
}));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
const SPLIT_META = JSON.stringify({
  kept: { title: '残す目的', scope: '残す範囲', files: ['kept.ts'] },
  moved: [{ taskId: 501, title: '移した目的', scope: '移した範囲', files: ['moved.ts'] }],
});
mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: {
      // The split context asks by cause; the answer context by toStatus.
      findFirst: async (a: { where: { cause?: string } }) =>
        a.where.cause === 'screen_mock_chosen'
          ? null
          : a.where.cause === 'task_fit_split_applied'
            ? { cause: 'task_fit_split_applied', metadata: SPLIT_META }
            : { cause: 'criteria_review_question', metadata: '{"taskFit":{}}' },
    },
  },
}));
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
mock.module('../workflow-stage-timing', () => ({
  observeWorkflowStage: (_t: number, _s: string, fn: () => unknown) => fn(),
}));
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async (_id: number, type: string) =>
    type === 'question' ? '## 回答\n自由記述の回答' : null,
}));
mock.module('../workflow-memory-context', () => ({ buildMemoryContext: none }));
mock.module('../workflow-context-snapshot', () => ({
  snapshotSection: (_t: number, _k: string, fn: () => unknown) => fn(),
}));
mock.module('../workflow-hypothesis-context', () => ({ buildHypothesisContext: none }));
mock.module('../workflow-rejected-plan-context', () => ({ buildRejectedPlanContext: none }));
mock.module('../workflow-plan-revision-context', () => ({ buildPlanRevisionContext: none }));
mock.module('../workflow-case-context', () => ({ buildCaseContext: none }));
mock.module('../../memory/playbook/playbook-inject', () => ({ buildPlaybookContext: none }));
mock.module('../phase-critic', () => ({
  buildCriticFeedback: none,
  buildCriticLessonsSection: none,
}));
mock.module('../subtask-split-policy', () => ({ buildSubtaskSplitDirective: () => '' }));
mock.module('../workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('../learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: none,
}));
mock.module('../requirement-replan-context', () => ({ buildRequirementReplanContext: none }));
mock.module('../workflow-gate-precision-context', () => ({ buildGatePrecisionContext: none }));
mock.module('../workflow-review-replan-context', () => ({ buildReviewReplanContext: none }));

const { extractTaskFit, judgeTaskFit } = await import('./task-fit');
const { taskFitQuestions } = await import('./task-fit-question');
const { buildResearcherContext } = await import('../workflow-researcher-context');
const { buildPlannerContext } = await import('../workflow-planner-context');
const { buildRoleTexts } = await import('../workflow-role-prompts');

const files = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.ts`);
const block = (value: unknown) =>
  '```json task-fit\n' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n```';
const parse = (value: object) => extractTaskFit(block({ plannedFiles: files(1), ...value }))!;
const part = (n: number) => ({ title: `t${n}`, scope: `s${n}`, acceptanceCriteria: [`c${n}`] });
const KINDS = ['api', 'screen', 'schema'];

describe('thresholds', () => {
  const cases: Array<[number, number, boolean]> = [
    [12, 3, false],
    [13, 3, true],
    [13, 2, false],
    [15, 2, false],
    [16, 0, true],
  ];
  for (const [count, kinds, stop] of cases) {
    it(`${count} files, ${kinds} kinds: stop=${stop}`, () => {
      const fit = parse({ plannedFiles: files(count), kinds: KINDS.slice(0, kinds) });
      expect(judgeTaskFit(fit).stop).toBe(stop);
    });
  }
});

describe('the block', () => {
  it('is unreadable when broken, absent or without files', () => {
    expect(extractTaskFit('# 調査')).toBeNull();
    expect(extractTaskFit(block('{oops'))).toBeNull();
    expect(extractTaskFit(block({ plannedFiles: [] }))).toBeNull();
  });

  it('takes the last block and drops unknown kinds and repeated files', () => {
    const md = `${block({ plannedFiles: ['example'] })}\n${block({
      plannedFiles: ['a', 'a'],
      kinds: ['api', 'api', 'magic'],
    })}`;
    expect(extractTaskFit(md)).toMatchObject({ plannedFiles: ['a'], kinds: ['api'] });
  });

  it('keeps a decision with fewer than two options as free text', () => {
    const fit = parse({
      openDecisions: [
        { summary: 'x', options: [{ key: 'A', label: 'a' }], recommended: 'A' },
        '文字列だけの判断',
      ],
    });
    expect(fit.openDecisions.map((d) => [d.options.length, d.recommended])).toEqual([
      [0, ''],
      [0, ''],
    ]);
    expect(judgeTaskFit(fit).stop).toBe(true);
    for (const q of taskFitQuestions(fit, judgeTaskFit(fit)).questions) {
      expect(q).toMatchObject({ freeTextRequired: true });
    }
  });

  it('uses at most four options', () => {
    const options = ['A', 'B', 'C', 'D', 'E'].map((key) => ({ key, label: key }));
    expect(
      parse({ openDecisions: [{ summary: 'x', options }] }).openDecisions[0].options,
    ).toHaveLength(4);
  });

  it('rejects a split of one part or with a part lacking criteria', () => {
    expect(parse({ split: [part(1)] }).split).toEqual([]);
    expect(parse({ split: [part(1), { title: 't', scope: 's' }] }).split).toEqual([]);
  });

  it('folds surplus parts into the fifth without losing criteria', () => {
    const split = parse({ split: [1, 2, 3, 4, 5, 6, 7].map(part) }).split;
    expect(split).toHaveLength(5);
    expect(split[4]).toMatchObject({
      scope: 's5 / s6 / s7',
      acceptanceCriteria: ['c5', 'c6', 'c7'],
    });
  });

  it('reads purposes, the indivisible reason and the mechanical change', () => {
    const fit = parse({
      purposes: [{ id: 'p', title: 't', scope: 's', files: ['a.ts'], acceptanceCriteria: ['c'] }],
      indivisibleReason: '一緒でないと動かない',
      mechanicalChange: { reason: '同じ条件を当てる' },
    });
    expect(fit.purposes.map((p) => p.id)).toEqual(['p']);
    expect(fit.indivisibleReason).toBe('一緒でないと動かない');
    expect(fit.mechanicalChange).toEqual({ reason: '同じ条件を当てる' });
    expect(parse({}).purposes).toEqual([]);
    expect(parse({}).mechanicalChange).toBeNull();
  });

  it('asks how to split in free text when a large task has no valid split', () => {
    const fit = parse({ plannedFiles: files(20) });
    expect(taskFitQuestions(fit, judgeTaskFit(fit)).questions[0]).toMatchObject({
      id: 'split',
      freeTextRequired: true,
      options: [],
    });
  });
});

type PlannerTextsArg = Parameters<typeof buildPlannerContext>[5];
const task = { title: 't', description: null };

describe('wiring', () => {
  for (const language of ['ja', 'en'] as const) {
    it(`tells the researcher to report size and design (${language})`, async () => {
      const ctx = await buildResearcherContext(
        7,
        task,
        language,
        'lightweight',
        'INFO',
        buildRoleTexts(7, task, language).researcher,
        'Q',
        'STYLE',
      );
      expect(ctx).toContain('```json task-fit');
      expect(ctx).toContain('## 決めていない設計');
      expect(ctx).toContain('"purposes"');
      expect(ctx).toContain('indivisibleReason');
      expect(ctx).toContain('mechanicalChange');
    });

    // Task 2059: the instruction has to reach the role that writes the question.
    it(`tells the researcher to attach criteriaChanges (${language})`, async () => {
      const texts = buildRoleTexts(7, task, language);
      const ctx = await buildResearcherContext(
        7,
        task,
        language,
        'lightweight',
        'INFO',
        texts.researcher,
        texts.questionFormat,
        'STYLE',
      );
      expect(ctx).toContain('"criteriaChanges"');
    });
  }

  it('gives the planner the free-text answer', async () => {
    const texts = {
      researchHeader: 'R',
      instruction: 'I',
      premortem: 'P',
      selfContainment: 'S',
    } as PlannerTextsArg;
    const ctx = await buildPlannerContext(7, task, 'ja', 'standard', 'INFO', texts, 'Q', 'STYLE');
    expect(ctx).toContain('自由記述の回答');
  });

  it('tells the planner what the split kept and moved', async () => {
    const texts = {
      researchHeader: 'RESEARCH_HEADER',
      instruction: 'I',
      premortem: 'P',
      selfContainment: 'S',
    } as PlannerTextsArg;
    const ctx = await buildPlannerContext(7, task, 'ja', 'standard', 'INFO', texts, 'Q', 'STYLE');
    expect(ctx).toContain('## このタスクの範囲（調査後の自動分割）');
    expect(ctx).toContain('#501');
    expect(ctx).toContain('moved.ts');
    expect(ctx).toContain('kept.ts');
  });

  it('carries decisions in the description into every role’s task info', () => {
    const description = '## 決定事項（調査の判定）\n- 誰が書くか: 監視役';
    const { taskInfo } = buildRoleTexts(7, { title: 't', description }, 'ja');
    expect(taskInfo).toContain('- 誰が書くか: 監視役');
  });
});
