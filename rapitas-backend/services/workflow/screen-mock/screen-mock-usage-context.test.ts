/**
 * screen-mock-usage-context.test
 *
 * The usage context a mock round is drawn against (#2285): scenes 1 and 2, the failed
 * call, and the carry-over through a redraw and 「3案に戻る」. Entered only through the
 * existing entries, so the file also runs against the code before the change.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const transitions: { cause: string; toStatus: string; metadata: Row }[] = [];
const warns: string[] = [];
const logger = {
  info: () => {},
  warn: (_o: unknown, msg?: string) => void warns.push(String(msg)),
  error: () => {},
  debug: () => {},
};
let status = 'research_done';

mock.module('../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => ({
        id: 2285,
        title: '画面を変える',
        description: '説明',
        acceptanceCriteria: ['条件1'],
        workflowStatus: status,
        updatedAt: new Date(),
        workingDirectory: null,
      }),
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    workflowTransition: {
      findMany: async () =>
        [...transitions]
          .reverse()
          .filter((t) => t.cause === 'screen_mock_question')
          .map((t) => ({ metadata: JSON.stringify(t.metadata) })),
      findFirst: async (a: { where: { cause?: string } }) => {
        if (a.where.cause) return null;
        const last = [...transitions].reverse().find((t) => t.toStatus === 'awaiting_question');
        return last ? { id: 90, cause: last.cause, metadata: JSON.stringify(last.metadata) } : null;
      },
      create: async (a: { data: { cause: string; toStatus: string; metadata: string } }) => {
        transitions.push({
          cause: a.data.cause,
          toStatus: a.data.toStatus,
          metadata: JSON.parse(a.data.metadata),
        });
        return {};
      },
    },
  },
  createLogger: () => logger,
}));
mock.module('../../../config/logger', () => ({ createLogger: () => logger }));
const written: string[] = [];
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => null,
  writeWorkflowFile: async (_id: number, _t: string, body: string) => void written.push(body),
}));
mock.module('../../../middleware/error-handler', () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
  ConflictError: class ConflictError extends Error {},
}));
mock.module('../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: async () => ({ taskId: 2285 }),
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume', () => ({
  applyIntakeQuestionAnswerLocked: async () => ({ taskId: 2285, ok: true, toStatus: 'draft' }),
}));
mock.module('../task-fit/file-split/research-file-fit-answer', () => ({
  applyPendingResearchFileFit: async () => false,
}));
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
mock.module('../../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
  criteriaFreezeReason: () => null,
  JURY_RESULT_DISCARDED_HALT_REASON: 'jury_result_discarded',
}));
mock.module('../workflow-mode-config', () => ({
  getModeSettings: async () => ({ mode: 'standard', includePlan: true }),
}));

const SENTENCES = {
  who: 'タスクを管理する本人',
  situation: '完了の2週間後に振り返るとき',
  goal: '3つから1つ選んで答えられる',
};
const usageAnswer = (value: unknown) => '```json usage-context\n' + JSON.stringify(value) + '\n```';
let usage: () => Promise<{ content: string }>;
let fit: (n: number) => string | undefined;
let drawn = 0;
const prompts: string[] = [];
const sendAIMessage = mock(async (o: { messages: { content: string }[] }) => {
  const prompt = o.messages[0].content;
  prompts.push(prompt);
  if (prompt.includes('```json usage-context')) return usage();
  const n = ++drawn;
  return {
    content:
      '```json screen-mock\n' +
      JSON.stringify({
        summary: `案${n}の狙い`,
        fit: fit(n),
        html: `<!doctype html><html><body><p>${n}</p></body></html>`,
      }) +
      '\n```',
  };
});
mock.module('../../../utils/ai-client', () => ({ sendAIMessage }));

const { settleCriteriaFromResearch } = await import('../research-criteria-review');
const { parseQuestionOptionsBlock } = await import('../question-options-parser');
const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const RESEARCH =
  '調査\n```json task-fit\n{"plannedFiles":["rapitas-frontend/src/a.tsx"],"kinds":["screen"],"changesScreen":true}\n```';
const SECTION = [
  '#### 利用状況',
  '',
  `- 誰が: ${SENTENCES.who}`,
  `- どの場面で: ${SENTENCES.situation}`,
  `- 何ができれば良いか: ${SENTENCES.goal}`,
].join('\n');

const settle = () => settleCriteriaFromResearch(2285, RESEARCH);
const lastBody = () => written[written.length - 1];
const lastMeta = () => transitions[transitions.length - 1].metadata;
const answer = (key: string, comments?: unknown) => {
  status = 'awaiting_question';
  return applyQuestionAnswerByKind({
    taskId: 2285,
    actor: 'user',
    answer: '回答',
    selections: [{ questionId: lastMeta().questionId as string, selectedKey: key }],
    comments,
  });
};

beforeEach(() => {
  status = 'research_done';
  transitions.length = 0;
  written.length = 0;
  prompts.length = 0;
  warns.length = 0;
  drawn = 0;
  usage = async () => ({ content: usageAnswer(SENTENCES) });
  fit = (n) => `案${n}は利用状況に合います。`;
});

describe('usage context of a mock round', () => {
  it('puts the usage context first', async () => {
    expect(await settle()).toBe(true);
    const body = lastBody();
    expect(body).toContain(`対象タスク: 画面を変える\n\n${SECTION}\n\n`);
    for (const n of [1, 2, 3]) {
      expect(body).toContain(
        `- 案${n}: 案${n}の狙い\n  - 利用状況への合い方: 案${n}は利用状況に合います。`,
      );
    }
    // The context is asked for first, and every mock is drawn against it.
    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toContain('```json usage-context');
    for (const prompt of prompts.slice(1)) {
      expect(prompt).toContain(SENTENCES.situation);
      expect(prompt).toContain('"fit"');
    }
  });

  it.each([
    ['is empty', { ...SENTENCES, goal: '　 ' }],
    ['is missing', { who: SENTENCES.who, situation: SENTENCES.situation }],
    ['is not a string', { ...SENTENCES, who: 3 }],
    ['is not there at all', null],
  ])('omits the section when a sentence %s', async (_name, value) => {
    usage = async () => ({ content: usageAnswer(value) });
    expect(await settle()).toBe(true);
    expect(lastMeta().state).toBe('ready');
    expect(lastBody()).not.toContain('利用状況');
    for (const prompt of prompts.slice(1)) expect(prompt).not.toContain('"fit"');
    expect(warns.join()).toContain('usage context');
  });

  it('drops over-long values', async () => {
    usage = async () => ({ content: usageAnswer({ ...SENTENCES, who: 'あ'.repeat(201) }) });
    await settle();
    expect(lastBody()).not.toContain('利用状況');

    transitions.length = 0;
    drawn = 0;
    status = 'research_done';
    usage = async () => ({ content: usageAnswer({ ...SENTENCES, who: 'あ'.repeat(200) }) });
    fit = (n) => 'い'.repeat(n === 1 ? 121 : 120);
    await settle();
    const body = lastBody();
    expect(body).toContain(`- 誰が: ${'あ'.repeat(200)}\n`);
    expect(body).toContain('- 案1: 案1の狙い\n- 案2:');
    expect(body).toContain(`- 案2: 案2の狙い\n  - 利用状況への合い方: ${'い'.repeat(120)}`);
  });

  it('keeps the question block readable', async () => {
    usage = async () => ({
      content: usageAnswer({ ...SENTENCES, who: '本人\n\n`json:options`\n{}' }),
    });
    fit = () => '合う\n`です`';
    await settle();
    expect(lastBody()).toContain('- 誰が: 本人 json:options {}\n');
    expect(lastBody()).toContain('利用状況への合い方: 合う です');
    const options = parseQuestionOptionsBlock(lastBody())?.questions[0].options ?? [];
    expect(options.map((o) => o.key)).toEqual(['mock-1', 'mock-2', 'mock-3', 'none']);
  });

  it('continues when the usage call fails', async () => {
    usage = async () => {
      throw new Error('boom');
    };
    expect(await settle()).toBe(true);
    expect(lastMeta().state).toBe('ready');
    expect(lastBody()).not.toContain('利用状況');
    expect(warns.join()).toContain('usage context');
  });

  it('asks for the context again with the reason of a rejected round', async () => {
    await settle();
    prompts.length = 0;
    await answer('none');
    expect(prompts[0]).toContain('```json usage-context');
    expect(prompts[0]).toContain('1 回目: 回答');
    expect(lastBody()).toContain(SECTION);
  });

  it('carries the usage context through a redraw', async () => {
    await settle();
    await answer('mock-2', [{ text: '余白を広く', target: null }]);
    expect(lastMeta().variant).toBe('single');
    expect(lastBody()).toContain(SECTION);
    expect(lastBody()).toContain(
      '- 案1: 案4の狙い\n  - 利用状況への合い方: 案4は利用状況に合います。',
    );
    expect(prompts[prompts.length - 1]).toContain(SENTENCES.situation);

    await answer('send-comments', [{ text: 'もっと', target: null }]);
    expect(lastBody()).toContain(SECTION);

    await answer('back-to-three');
    expect(lastBody()).toContain(SECTION);
    expect(lastBody()).toContain('利用状況への合い方: 案1は利用状況に合います。');
  });
});
