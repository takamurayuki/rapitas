/**
 * shadow-answer-recommendation.test
 *
 * Task 1934 through the production entry (`runShadowPass` → `draftShadow`) on a
 * real SQLite database, with the model and the facts reader replaced: a departure
 * from the recommendation without a source is stored as the recommendation with a
 * record, one with a source is kept, and unreadable facts are recorded.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  at,
  closeDb,
  current,
  db,
  pause,
  qmd,
  resetDb,
  task,
} from '../answer-records/answer-record.fixture';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../utils/ai-client', () => ({ sendAIMessage: async () => ({ content: '' }) }));
mock.module('../../assistant/evidence/gather-decision-evidence', () => ({
  gatherDecisionEvidence: async () => ({
    status: 'ok',
    units: [],
    needsHuman: false,
    withheld: [],
    missing: [],
    failedSources: [],
    recorded: true,
    text: 'K-1 過去の記録',
    belowFloor: 0,
    droppedByLimit: 0,
    droppedByChars: 0,
  }),
  KNOWLEDGE_RECALL_LIMIT: 15,
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
  WITHHELD_PREFIX: '食い違いの相手を読めないため使わなかった知識: ',
}));

const { runShadowPass, stopShadowAnswerScheduler } = await import('./shadow-scheduler');
const shadowDb = db as unknown as Parameters<typeof runShadowPass>[0];

const PLAIN = qmd([
  {
    id: 'Q1',
    options: [
      { key: 'A', label: '続ける' },
      { key: 'B', label: '止める' },
    ],
    recommended: 'A',
  },
]);
const lessonsReader = async () => ({ status: 'ok' as const, text: '教訓', headings: [] });
const systemPrompts: string[] = [];

/** A chooser that always picks B (against the recommendation A), with `source` as given. */
const choosing = (source?: unknown) => async (i: { systemPrompt: string; prompt: string }) => {
  systemPrompts.push(i.systemPrompt);
  return JSON.stringify({
    selections: [{ questionId: 'Q1', selectedKey: 'B', reason: '安全そうだから', source }],
  });
};

async function savedRow() {
  const [row] = await db.assistantAction.findMany({
    where: { capabilityId: 'supervision.shadow-answer' },
  });
  return JSON.parse(row.resultJson!);
}

async function waitingOnPlain() {
  const id = await task('awaiting_question');
  await current(id, PLAIN);
  await pause(id, 10);
}

beforeEach(async () => {
  await resetDb();
  systemPrompts.length = 0;
});
afterAll(async () => {
  stopShadowAnswerScheduler();
  await closeDb();
});

describe('a departure from the recommendation, through the shadow pass', () => {
  test('出どころの無い外れが推奨に置き換わり保存行に記録が残る', async () => {
    await waitingOnPlain();
    await runShadowPass(shadowDb, { chooser: choosing(), lessonsReader, now: at(20) });
    const { variants } = await savedRow();
    for (const v of [variants.withKnowledge, variants.withoutKnowledge]) {
      expect(v.selections).toEqual([
        { questionId: 'Q1', selectedKey: 'A', reason: expect.any(String) },
      ]);
      expect(v.deviationReplacements).toEqual([
        {
          questionId: 'Q1',
          fromKey: 'B',
          fromReason: '安全そうだから',
          toKey: 'A',
          cause: 'source_missing',
        },
      ]);
      expect(v.deviationSources).toBeUndefined();
    }
  });

  test('出どころのある外れは保存行に残り、出どころが記録される', async () => {
    await waitingOnPlain();
    const source = { kind: 'lesson', quote: '教訓の一文' };
    await runShadowPass(shadowDb, { chooser: choosing(source), lessonsReader, now: at(20) });
    const { variants } = await savedRow();
    expect(variants.withKnowledge.selections[0].selectedKey).toBe('B');
    expect(variants.withKnowledge.deviationSources).toEqual([{ questionId: 'Q1', ...source }]);
    expect(variants.withKnowledge.deviationReplacements).toBeUndefined();
  });

  test('事実が読めないとき事実なしで保存され理由が記録される', async () => {
    await waitingOnPlain();
    const factsReader = async () => ({ status: 'unavailable' as const, reason: '読めません' });
    await runShadowPass(shadowDb, {
      chooser: choosing({ kind: 'task', quote: '引用' }),
      lessonsReader,
      factsReader,
      now: at(20),
    });
    const { variants } = await savedRow();
    for (const v of [variants.withKnowledge, variants.withoutKnowledge]) {
      expect(v.outcome).toBe('answered');
      expect(v.operationalFactsUnavailable).toBe('読めません');
    }
    expect(systemPrompts.every((p) => !p.includes('operational_facts'))).toBe(true);
  });

  test('事実の読み手が例外を投げても下書きは作られ理由が記録される', async () => {
    await waitingOnPlain();
    const factsReader = async () => {
      throw new Error('boom');
    };
    await runShadowPass(shadowDb, { chooser: choosing(), lessonsReader, factsReader, now: at(20) });
    const { variants } = await savedRow();
    expect(variants.withKnowledge.outcome).toBe('answered');
    expect(variants.withKnowledge.operationalFactsUnavailable).toContain('失敗');
  });

  test('既定の読み手では実ファイルの事実が指示に入り、読めなかった記録は付かない', async () => {
    await waitingOnPlain();
    await runShadowPass(shadowDb, { chooser: choosing(), lessonsReader, now: at(20) });
    expect(systemPrompts).toHaveLength(2);
    for (const p of systemPrompts)
      expect(p).toContain('themeId が null のタスクは自動実行から見えない');
    const { variants } = await savedRow();
    expect(variants.withKnowledge.operationalFactsUnavailable).toBeUndefined();
  });
});
