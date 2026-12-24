/**
 * screen-mock-settle.test
 *
 * A task whose research says it changes a screen stops before its plan with
 * three mocks (#1913), through the existing entry settleCriteriaFromResearch
 * (called by the HTTP save and the CLI epilogue). Boundary-table rows 1, 2, 7.
 *
 * NOTE: Inputs are inline so the file also runs against the code before the
 * change: there the import of the entry still works and the verdicts differ.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Row = Record<string, unknown>;
let row: Row = {};
let claimCount = 1;
let latestPauseCause: string | null = null;
let chosenRow: Row | null = null;
let failCreate = false;
let holdReady: { reached: () => void; wait: Promise<void> } | null = null;
let findUniqueError: Error | null = null;
let splitRow: Row | null = null;
let researchFile: string | null = null;
const transitions: { cause: string; toStatus: string; metadata: Row }[] = [];
const updateMany = mock(async (_a: { data: Row }) => ({ count: claimCount }));
mock.module('../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => {
        if (findUniqueError) throw findUniqueError;
        return row;
      },
      update: async () => ({}),
      updateMany,
    },
    workflowTransition: {
      findFirst: async (a: { where: { cause?: string } }) => {
        if (a.where.cause === 'task_fit_split_applied') return splitRow;
        if (a.where.cause) return chosenRow;
        if (latestPauseCause) return { cause: latestPauseCause, metadata: '{}' };
        const last = [...transitions].reverse().find((t) => t.toStatus === 'awaiting_question');
        return last ? { cause: last.cause, metadata: JSON.stringify(last.metadata) } : null;
      },
      create: async (a: { data: { cause: string; toStatus: string; metadata: string } }) => {
        if (failCreate) throw new Error('write failed');
        const meta = JSON.parse(a.data.metadata);
        if (holdReady && meta.state === 'ready' && meta.round === 1) {
          holdReady.reached();
          await holdReady.wait;
        }
        transitions.push({
          cause: a.data.cause,
          toStatus: a.data.toStatus,
          metadata: JSON.parse(a.data.metadata),
        });
        return {};
      },
    },
  },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const written: string[] = [];
mock.module('../workflow-file-utils', () => ({
  writeWorkflowFile: async (_id: number, _type: string, body: string) => void written.push(body),
  readWorkflowFile: async () => researchFile,
}));
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
const notify = mock(async () => undefined);
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: notify,
}));
mock.module('../../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
}));
// The mode settings read the settings store, which costs seconds per call under this mock set.
mock.module('../workflow-mode-config', () => ({
  getModeSettings: async () => ({ mode: 'standard', includePlan: true }),
}));
let aiBehavior: (n: number) => Promise<{ content: string }> = async () => ({ content: '' });
const sendAIMessage = mock((_o: unknown) => aiBehavior(sendAIMessage.mock.calls.length));
// NOTE: The usage-context call (#2285) is answered apart so it shifts no call number below;
// screen-mock-usage-context.test.ts covers it.
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: (o: { messages: { content: string }[] }) =>
    o.messages[0].content.includes('```json usage-context')
      ? Promise.resolve({ content: '' })
      : sendAIMessage(o),
}));

const { settleCriteriaFromResearch } = await import('../research-criteria-review');
const { parseQuestionOptionsBlock } = await import('../question-options-parser');
const { keptPartHasScreen } = await import('./screen-mock-split-scope');

const fitBlock = (extra: string) =>
  `調査\n\`\`\`json task-fit\n{"plannedFiles":["rapitas-frontend/src/a.tsx"],"kinds":["screen"]${extra}}\n\`\`\``;
const goodMock = (n: number) =>
  '```json screen-mock\n' +
  JSON.stringify({
    summary: `案${n}の狙い`,
    html: `<!doctype html><html><body><p>案${n}</p></body></html>`,
  }) +
  '\n```';

beforeEach(() => {
  row = {
    id: 1913,
    title: '画面を変える',
    description: '説明',
    workflowStatus: 'research_done',
    acceptanceCriteria: ['条件1'],
    theme: { isDevelopment: true },
  };
  claimCount = 1;
  latestPauseCause = null;
  chosenRow = null;
  failCreate = false;
  holdReady = null;
  findUniqueError = null;
  splitRow = null;
  researchFile = null;
  written.length = 0;
  transitions.length = 0;
  for (const m of [updateMany, notify, sendAIMessage]) m.mockClear();
  aiBehavior = async (n) => ({ content: goodMock(n) });
});

describe('settleCriteriaFromResearch — screen mocks', () => {
  it('changesScreen true stops before the plan with three mocks', async () => {
    const stopped = await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'));
    expect(stopped).toBe(true);
    expect(sendAIMessage).toHaveBeenCalledTimes(3);
    expect(updateMany.mock.calls[0][0].data.workflowStatus).toBe('awaiting_question');
    const ready = transitions.filter((t) => t.cause === 'screen_mock_question').pop();
    expect(ready?.metadata.state).toBe('ready');
    expect((ready?.metadata.mocks as unknown[]).length).toBe(3);
    // The question a person sees: three mocks and 「どれも違う」, every option marked.
    const block = parseQuestionOptionsBlock(written[written.length - 1]);
    const options = block?.questions[0].options ?? [];
    expect(options.map((o) => o.key)).toEqual(['mock-1', 'mock-2', 'mock-3', 'none']);
    expect(options.every((o) => o.requiresOperatorAction === true)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('sends the screen as it is today and the task constraints to the model', async () => {
    // A real screen of this repository, so the read goes through the real path.
    const screen = 'rapitas-frontend/src/app/spec-generator/_components/result-phase.tsx';
    row.constraints = ['画面の配置・色・部品の追加はしない'];
    const md = `調査\n\`\`\`json task-fit\n{"plannedFiles":["${screen}"],"kinds":["screen"],"changesScreen":true}\n\`\`\``;
    expect(await settleCriteriaFromResearch(1913, md)).toBe(true);
    const sent = sendAIMessage.mock.calls.map(
      (c) => (c[0] as { messages: { content: string }[] }).messages[0].content,
    );
    expect(sent).toHaveLength(3);
    for (const prompt of sent) {
      expect(prompt).toContain(screen);
      expect(prompt).toContain('AGENT_TARGETS');
      expect(prompt).toContain('画面の配置・色・部品の追加はしない');
    }
  });

  // The research still says the whole task changes a screen after a split by purpose; the
  // part kept here decides (task 1965: the receiving half was asked for mocks, 2026-12-17).
  describe('after a split by purpose', () => {
    const kept = (files: unknown) => ({ metadata: JSON.stringify({ kept: { files }, moved: [] }) });
    const screenResearch = fitBlock(',"changesScreen":true');

    it('asks for no mocks when the kept part has no screen file', async () => {
      splitRow = kept(['rapitas-backend/services/workflow/screen-mock/screen-mock-answer.ts']);
      expect(await settleCriteriaFromResearch(1913, screenResearch)).toBe(false);
      expect(sendAIMessage).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('asks for no mocks after an answer either', async () => {
      const { raiseScreenMockAfterAnswer } = await import('./screen-mock-settle');
      researchFile = screenResearch;
      splitRow = kept(['rapitas-backend/routes/workflow/handlers/resume/answer-params.ts']);
      expect(await raiseScreenMockAfterAnswer(1913)).toBe(false);
      expect(sendAIMessage).not.toHaveBeenCalled();
      splitRow = null;
      expect(await raiseScreenMockAfterAnswer(1913)).toBe(true);
    });

    it('split part with src tsx raises mocks', async () => {
      splitRow = kept(['src/store/subjects.ts', 'src\\pages\\SubjectDetailPage.tsx']);
      expect(await settleCriteriaFromResearch(1913, screenResearch)).toBe(true);
      expect(sendAIMessage).toHaveBeenCalledTimes(3);
      // The entry that decides it: src/ screen files count outside rapitas-frontend/ too.
      expect(await keptPartHasScreen(1913)).toBe(true);
      splitRow = kept(['src/store/subjects.ts', 'src/pages/SubjectDetailPage.test.tsx']);
      expect(await keptPartHasScreen(1913)).toBe(false);
    });

    it.each([
      ['a screen file is kept', ['rapitas-backend/a.ts', 'rapitas-frontend/src/app/x/page.tsx']],
      ['the kept files are missing', undefined],
      ['the kept files are empty', []],
    ])('still asks when %s', async (_name, files) => {
      splitRow = kept(files);
      expect(await settleCriteriaFromResearch(1913, screenResearch)).toBe(true);
      expect(sendAIMessage).toHaveBeenCalledTimes(3);
    });

    it('still asks when the split record cannot be read', async () => {
      splitRow = { metadata: '{not json' };
      expect(await settleCriteriaFromResearch(1913, screenResearch)).toBe(true);
      expect(sendAIMessage).toHaveBeenCalledTimes(3);
    });
  });

  it('changesScreen false or missing goes on without mocks', async () => {
    for (const md of [
      fitBlock(',"changesScreen":false'),
      fitBlock(',"changesScreen":"true"'),
      fitBlock(''),
      '調査だけ。task-fit ブロックなし',
    ]) {
      expect(await settleCriteriaFromResearch(1913, md)).toBe(false);
    }
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
    expect(transitions.filter((t) => t.cause.startsWith('screen_mock'))).toHaveLength(0);
  });

  it('stops a task of a non-development theme too', async () => {
    row.theme = { isDevelopment: false };
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
  });

  it('does not ask again once a mock was chosen, or when the task is not at research_done', async () => {
    chosenRow = { id: 5 };
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(false);
    chosenRow = null;
    row.workflowStatus = 'plan_created';
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(false);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  it('second settle while generating returns true without generating', async () => {
    claimCount = 0;
    latestPauseCause = 'screen_mock_question';
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
  });

  it('generation throws leaves a failed question with regenerate', async () => {
    aiBehavior = async () => {
      throw new Error('boom');
    };
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    const failed = transitions.filter((t) => t.cause === 'screen_mock_question').pop();
    expect(failed?.metadata.state).toBe('failed');
    expect(failed?.metadata.failureReason).toBe('generation_failed');
    const options = parseQuestionOptionsBlock(written[written.length - 1])?.questions[0].options;
    expect(options?.map((o) => o.key)).toEqual(['regenerate']);
    expect(options?.[0].requiresOperatorAction).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('two valid mocks is a failure', async () => {
    // The refused mock alone is asked for again, as the fourth call, and refused again.
    aiBehavior = async (n) => ({ content: n >= 3 ? 'no fence' : goodMock(n) });
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    const last = transitions.filter((t) => t.cause === 'screen_mock_question').pop();
    expect(last?.metadata.state).toBe('failed');
    expect(last?.metadata.failureReason).toBe('invalid_mock');
    expect(last?.metadata.mocks).toEqual([]);
    expect(sendAIMessage).toHaveBeenCalledTimes(4);
  });

  it('one refused mock is written again and the round keeps the two good ones', async () => {
    aiBehavior = async (n) => ({ content: n === 2 ? 'no fence' : goodMock(n) });
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    const last = transitions.filter((t) => t.cause === 'screen_mock_question').pop();
    expect(last?.metadata.state).toBe('ready');
    expect((last?.metadata.mocks as { summary: string }[]).map((m) => m.summary)).toEqual([
      '案1の狙い',
      '案4の狙い',
      '案3の狙い',
    ]);
  });

  it('an unsafe mock is a failure', async () => {
    aiBehavior = async (n) => ({
      content:
        n === 1 || n === 4 ? goodMock(n).replace('<p>', '<script>x</script><p>') : goodMock(n),
    });
    await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'));
    expect(
      transitions.filter((t) => t.cause === 'screen_mock_question').pop()?.metadata.state,
    ).toBe('failed');
  });

  it('a generation timeout is a failure', async () => {
    const realSetTimeout = globalThis.setTimeout;
    // The 120 s cap is shortened so the test does not wait; the model never answers.
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 1)) as typeof setTimeout;
    aiBehavior = () => new Promise(() => {});
    try {
      expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    const last = transitions.filter((t) => t.cause === 'screen_mock_question').pop();
    expect(last?.metadata.failureReason).toBe('timeout');
  });

  it('stops when the task cannot be read (changesScreen true)', async () => {
    findUniqueError = new Error('db down');
    // The flag is true, so reading the task fails closed: the caller must not go on to the plan.
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  it('a failed save of the ready round leaves the generating question, not a ready one', async () => {
    aiBehavior = async (n) => {
      // The generating row is saved before generation; every later save fails.
      failCreate = true;
      return { content: goodMock(n) };
    };
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    expect(transitions.map((t) => t.metadata.state)).toEqual(['generating']);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('作成中');
  });

  it('a result of an older round is dropped when a newer round took over', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    aiBehavior = async (n) => {
      await gate;
      return { content: goodMock(n) };
    };
    const first = settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'));
    await new Promise((r) => setTimeout(r, 20));
    // The person asked for round 2 while round 1 was still generating.
    transitions.push({
      cause: 'screen_mock_question',
      toStatus: 'awaiting_question',
      metadata: { round: 2, state: 'ready', questionId: 'screen-mock-r2', mocks: [] },
    });
    release();
    expect(await first).toBe(true);
    expect(transitions.map((t) => [t.metadata.round, t.metadata.state])).toEqual([
      [1, 'generating'],
      [2, 'ready'],
    ]);
    expect(written).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('a newer round that finishes between the check and the save is not overwritten', async () => {
    let reached: () => void = () => {};
    const atSave = new Promise<void>((r) => (reached = r));
    let release: () => void = () => {};
    holdReady = { reached, wait: new Promise<void>((r) => (release = r)) };
    const { askScreenMock } = await import('./screen-mock-settle');
    const first = settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'));
    await atSave; // round 1 passed its check and waits to save
    const second = askScreenMock(
      { id: 1913, title: '画面を変える', description: '説明', acceptanceCriteria: ['条件1'] },
      { round: 2, fromStatus: 'awaiting_question', rejections: [], previous: [], researchMd: '' },
    );
    await new Promise((r) => setTimeout(r, 20));
    release();
    await Promise.all([first, second]);
    const last = transitions[transitions.length - 1];
    expect([last.metadata.round, last.metadata.state]).toEqual([2, 'ready']);
    expect(written[written.length - 1]).toContain('screen-mock-r2');
  });
});

// The design rules follow the repository the task works in (#2060).
describe('design rules of the three mocks', () => {
  const RAPITAS_RULE = 'AI-generated look';
  const projects: string[] = [];
  const project = (visual?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'mock-project-'));
    projects.push(dir);
    if (visual) {
      mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'design', 'visual.md'), visual);
    }
    return dir;
  };
  afterEach(() => {
    for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const sentPrompts = async () => {
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    const sent = sendAIMessage.mock.calls.map(
      (c) => (c[0] as { messages: { content: string }[] }).messages[0].content,
    );
    expect(sent).toHaveLength(3);
    return sent;
  };

  it('passes the rapitas rules to the three mocks of a rapitas task', async () => {
    row.workingDirectory = join(import.meta.dir, '../../../..');
    for (const prompt of await sentPrompts()) expect(prompt).toContain(RAPITAS_RULE);
  });

  it('passes the project visual.md to the three mocks', async () => {
    row.workingDirectory = project('PROJECT-VISUAL-RULE');
    for (const prompt of await sentPrompts()) {
      expect(prompt).toContain('PROJECT-VISUAL-RULE');
      expect(prompt).not.toContain(RAPITAS_RULE);
    }
  });

  it('asks to follow the existing screen style without visual.md', async () => {
    row.workingDirectory = project();
    for (const prompt of await sentPrompts()) {
      expect(prompt).toContain('このプロジェクトの既存の画面のスタイル（CSS）に合わせる');
      expect(prompt).not.toContain('## デザインの決まり');
      expect(prompt).not.toContain(RAPITAS_RULE);
    }
  });

  it('does not fall back to the rapitas rules when the task cannot be read', async () => {
    findUniqueError = new Error('db down');
    const { askScreenMock } = await import('./screen-mock-settle');
    await askScreenMock(
      { id: 1913, title: '画面を変える' },
      { round: 1, fromStatus: 'awaiting_question', rejections: [], previous: [], researchMd: '' },
    );
    const last = transitions.filter((t) => t.cause === 'screen_mock_question').pop();
    expect(last?.metadata.failureReason).toBe('generation_failed');
    expect(sendAIMessage).not.toHaveBeenCalled();
  });
});
