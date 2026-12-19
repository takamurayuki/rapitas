/**
 * visual-rules-task.test
 *
 * The criterion added to a not-yet-started task, and the section that sends the
 * implementer and verifier to docs/design/visual.md (task 2064).
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import {
  fakePrisma,
  installMocks,
  resetState,
  state,
  uiTask,
} from './visual-direction.test-helpers';

installMocks();
mock.module('../workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('../workflow-goal-anchor', () => ({ buildGoalAnchor: async () => '' }));

const { ensureVisualCriterion, buildVisualRulesSection } = await import('./visual-rules-task');
const { VISUAL_RULES_CRITERION } = await import('./visual-rules-project');
const { buildImplementerContext } = await import('../workflow-implementer-context');
const { buildVerifierContext } = await import('../workflow-verifier-context');

const WHOLE_SUITE = 'すべてのテストが通る';
const criteria = (): string[] => JSON.parse(state.tasks[0].acceptanceCriteria as string);
const texts = {
  researchHeader: 'R',
  planHeader: 'P',
  reviewHeader: 'Q',
  leadWithPlan: 'L',
  leadNoPlan: 'L',
  constraints: 'C',
  instruction: 'I',
  diffHeader: 'D',
};

beforeEach(() => {
  resetState();
  state.docs['design/visual.md'] = '# 見た目の決まり';
  state.tasks.push(uiTask(10, { acceptanceCriteria: JSON.stringify([WHOLE_SUITE]) }));
});

describe('ensureVisualCriterion', () => {
  it('adds the criterion only once', async () => {
    await ensureVisualCriterion(10);
    await ensureVisualCriterion(10);
    expect(criteria().filter((c) => c === VISUAL_RULES_CRITERION)).toHaveLength(1);
  });

  it('keeps existing criteria byte for byte', async () => {
    await ensureVisualCriterion(10);
    expect(criteria()).toEqual([WHOLE_SUITE, VISUAL_RULES_CRITERION]);
  });

  it('adds it to a feature task with no criteria and no workflow status', async () => {
    Object.assign(state.tasks[0], {
      title: '[F-01] ログイン',
      workflowStatus: null,
      acceptanceCriteria: null,
    });
    await ensureVisualCriterion(10);
    expect(criteria()).toEqual([VISUAL_RULES_CRITERION]);
  });

  it('leaves a started task untouched', async () => {
    state.research.push(10);
    await ensureVisualCriterion(10);
    state.research.length = 0;
    for (const over of [{ status: 'done' }, { workflowStatus: 'in_progress' }]) {
      Object.assign(state.tasks[0], { status: 'todo', workflowStatus: 'draft' }, over);
      await ensureVisualCriterion(10);
    }
    expect(criteria()).toEqual([WHOLE_SUITE]);
  });

  it('leaves other titles and projects without visual.md alone', async () => {
    state.tasks[0].title = '[ENV] 環境構築';
    await ensureVisualCriterion(10);
    state.tasks[0].title = '[UI] 一覧';
    state.docs = {};
    await ensureVisualCriterion(10);
    expect(criteria()).toEqual([WHOLE_SUITE]);
  });

  it('keeps padded and empty criteria as stored', async () => {
    const stored = ['  original wording  ', ''];
    state.tasks[0].acceptanceCriteria = JSON.stringify(stored);
    await ensureVisualCriterion(10);
    expect(criteria()).toEqual([...stored, VISUAL_RULES_CRITERION]);
  });

  it('does not write when research was saved after the first look', async () => {
    const real = fakePrisma.workflowFile.findFirst;
    fakePrisma.workflowFile.findFirst = async () => {
      // Another run saves research and moves the task right after this answer.
      state.tasks[0].workflowStatus = 'research_done';
      return null;
    };
    try {
      await expect(ensureVisualCriterion(10)).rejects.toThrow('visual criterion not saved');
    } finally {
      fakePrisma.workflowFile.findFirst = real;
    }
    expect(criteria()).toEqual([WHOLE_SUITE]);
  });

  it('holds when the criteria changed underneath', async () => {
    const real = fakePrisma.task.findUnique;
    let reads = 0;
    fakePrisma.task.findUnique = async (a) => {
      const row = await real(a);
      if (reads++ === 0) state.tasks[0].acceptanceCriteria = JSON.stringify(['人の編集']);
      return row;
    };
    try {
      await expect(ensureVisualCriterion(10)).rejects.toThrow('criteria_changed_since');
    } finally {
      fakePrisma.task.findUnique = real;
    }
    expect(criteria()).toEqual(['人の編集']);
  });

  it('holds when presence cannot be read', async () => {
    state.statError = true;
    await expect(ensureVisualCriterion(10)).rejects.toThrow();
    expect(criteria()).toEqual([WHOLE_SUITE]);
  });
});

describe('buildVisualRulesSection', () => {
  const task = { title: '[F-01] ログイン', description: null };

  it('implementer context lists visual.md', async () => {
    const ctx = await buildImplementerContext(
      10,
      task,
      'ja',
      'standard',
      'info',
      texts,
      'qf',
      'style',
    );
    expect(ctx).toContain('読む文書: `docs/design/visual.md`');
    expect(ctx).toContain('docs/design/visual.css');
  }, 30_000);

  it('verifier context lists visual.md', async () => {
    const ctx = await buildVerifierContext(
      10,
      'verifier',
      task,
      'ja',
      'standard',
      'info',
      texts,
      'style',
    );
    expect(ctx).toContain('読む文書: `docs/design/visual.md`');
  }, 30_000);

  it('is empty for other titles and for a project without visual.md', async () => {
    expect(await buildVisualRulesSection(10, '[ENV] 環境', 'implementer', 'ja')).toBe('');
    state.docs = {};
    expect(await buildVisualRulesSection(10, '[UI] 一覧', 'verifier', 'en')).toBe('');
  });
});
