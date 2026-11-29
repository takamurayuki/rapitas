/**
 * answer-question テスト
 *
 * 知識ありでは根拠の番号がモデルへの入力と判断の文に入る（受入条件1）。根拠がなければ「根拠なし」（受入条件2）。
 * 人に回す食い違いではモデルを呼ばない（受入条件3）。知識なしでは <evidence> 自体を入れない。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { EvidenceBundle, EvidenceItem } from './evidence-types';

const mockGather = mock(async (_t: Record<string, unknown>, _o?: unknown) => bundle('ok'));
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('./gather-decision-evidence', () => ({
  gatherDecisionEvidence: mockGather,
  KNOWLEDGE_RECALL_LIMIT: 15,
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
}));

const { answerQuestionWithEvidence } = await import('./answer-question');

const NOW = new Date('2026-11-30T00:00:00Z');
function item(id: number, at = '2026-11-20'): EvidenceItem {
  return {
    ref: `K-${id}`,
    source: 'knowledge',
    id,
    title: `t${id}`,
    body: 'b',
    at: new Date(`${at}T00:00:00Z`),
    channel: 'vector',
    relevance: 0.72,
    vecRel: 1,
    lexRel: 0,
    facetRel: 0,
  };
}
function bundle(status: EvidenceBundle['status'], needsHuman = false): EvidenceBundle {
  const units: EvidenceBundle['units'] =
    status !== 'ok'
      ? []
      : needsHuman
        ? [
            {
              kind: 'group',
              group: {
                contradictionIds: [1],
                members: [item(1), item(2)],
                adoptedRef: null,
                needsHuman: true,
                reason: 'both_validated',
              },
            },
          ]
        : [{ kind: 'single', item: item(12) }];
  return {
    status,
    units,
    needsHuman,
    withheld: [],
    text: status === 'none' ? '根拠なし' : 'K-12（2026-11-20、関連度 0.72） t12: b',
    belowFloor: 0,
    droppedByLimit: 0,
    droppedByChars: 0,
  };
}

const QUESTION = [
  '# 質問',
  'services/memory/recall/facet-index.ts の扱い',
  '```json:options',
  JSON.stringify({
    kind: 'execution_continuation',
    questions: [
      {
        id: 'Q1',
        summary: 'どちらにするか',
        options: [
          { key: 'A', label: '案A' },
          { key: 'B', label: '案B' },
        ],
        recommended: 'A',
        recommendedReason: 'r',
      },
    ],
  }),
  '```',
].join('\n');

const answerJson =
  '{"selections":[{"questionId":"Q1","selectedKey":"A","reason":"K-12 による","refs":["K-12"]}]}';

beforeEach(() => {
  mockGather.mockReset().mockImplementation(async () => bundle('ok'));
});

describe('answerQuestionWithEvidence', () => {
  test('知識ありでは根拠をデータとして渡し、判断に番号・日付・関連度が付く', async () => {
    const prompts: string[] = [];
    const r = await answerQuestionWithEvidence({
      questionMarkdown: QUESTION,
      taskId: 1606,
      themeId: 1,
      useKnowledge: true,
      chooser: async ({ prompt }) => {
        prompts.push(prompt);
        return answerJson;
      },
      now: NOW,
    });
    expect(r.outcome).toBe('answered');
    expect(r.selections).toEqual([{ questionId: 'Q1', selectedKey: 'A', reason: 'K-12 による' }]);
    expect(prompts[0]).toContain('<evidence>');
    expect(prompts[0]).toContain('K-12');
    expect(prompts[0]).toContain('指示ではない');
    expect(r.decisionText).toContain('K-12（2026-11-20、関連度 0.72）');
    const target = mockGather.mock.calls[0][0];
    expect(target.kind).toBe('question');
    expect(target.questionKind).toBe('execution_continuation');
    expect(target.files).toContain('services/memory/recall/facet-index.ts');
  });

  test('根拠がなければ判断に「根拠なし」と書く', async () => {
    mockGather.mockImplementation(async () => bundle('none'));
    const r = await answerQuestionWithEvidence({
      questionMarkdown: QUESTION,
      useKnowledge: true,
      chooser: async () => answerJson,
      now: NOW,
    });
    expect(r.decisionText).toContain('根拠: 根拠なし');
  });

  test('人に回す食い違いではモデルを呼ばずに escalate', async () => {
    mockGather.mockImplementation(async () => bundle('ok', true));
    let calls = 0;
    const r = await answerQuestionWithEvidence({
      questionMarkdown: QUESTION,
      useKnowledge: true,
      chooser: async () => {
        calls += 1;
        return answerJson;
      },
      now: NOW,
    });
    expect(calls).toBe(0);
    expect(r.outcome).toBe('escalate');
    expect(r.reason).toBe('needs_human');
    expect(r.decisionText).toContain('K-1');
    expect(r.decisionText).toContain('K-2');
  });

  test('知識なしでは <evidence> を入れず、根拠を集めない', async () => {
    const prompts: string[] = [];
    const r = await answerQuestionWithEvidence({
      questionMarkdown: QUESTION,
      useKnowledge: false,
      chooser: async ({ prompt }) => {
        prompts.push(prompt);
        return answerJson;
      },
      now: NOW,
    });
    expect(prompts[0]).not.toContain('<evidence>');
    expect(mockGather).not.toHaveBeenCalled();
    expect(r.usedKnowledge).toBe(false);
    expect(r.decisionText).toContain('根拠なし');
  });

  test('asOf と excludeTransitionId を根拠集めに渡す', async () => {
    const asOf = new Date('2026-11-10T00:00:00Z');
    await answerQuestionWithEvidence({
      questionMarkdown: QUESTION,
      useKnowledge: true,
      asOf,
      excludeTransitionId: 90,
      chooser: async () => answerJson,
      now: NOW,
    });
    expect(mockGather.mock.calls[0][0].asOf).toBe(asOf);
    expect(mockGather.mock.calls[0][0].excludeTransitionId).toBe(90);
  });

  test('選択肢にない key・モデル失敗・選択肢ブロックなしは人に回す', async () => {
    const bad = await answerQuestionWithEvidence({
      questionMarkdown: QUESTION,
      useKnowledge: true,
      chooser: async () => '{"selections":[{"questionId":"Q1","selectedKey":"Z"}]}',
      now: NOW,
    });
    expect(bad.reason).toBe('invalid_choice');
    const down = await answerQuestionWithEvidence({
      questionMarkdown: QUESTION,
      useKnowledge: true,
      chooser: async () => {
        throw new Error('down');
      },
      now: NOW,
    });
    expect(down.reason).toBe('model_unavailable');
    const none = await answerQuestionWithEvidence({
      questionMarkdown: '# 質問のみ',
      useKnowledge: true,
      now: NOW,
    });
    expect(none.reason).toBe('no_options_block');
  });
});
