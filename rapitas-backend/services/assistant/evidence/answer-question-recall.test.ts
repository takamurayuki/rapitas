import { beforeEach, expect, mock, test } from 'bun:test';
import { fakeModel, questionFixture } from './evidence.test-support';

const db: Record<string, unknown> = {};
const noop = { info() {}, warn() {}, error() {}, debug() {} };
const vector = mock(async () => [] as unknown[]);
const lexical = mock(async () => [] as unknown[]);
const chooser = mock(
  async () => '{"selections":[{"questionId":"Q1","selectedKey":"A","reason":"確認済み"}]}',
);
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../config/logger', () => ({ createLogger: () => noop }));
mock.module('../../../utils/ai-client', () => ({ sendAIMessage: async () => ({ content: '' }) }));
mock.module('../../memory/timeline', () => ({ appendEvent: async () => ({ id: 1 }) }));
mock.module('../../memory/rag/search', () => ({ searchKnowledge: vector }));
mock.module('../../memory/rag/embedding', () => ({ getActiveEmbeddingModel: () => null }));
mock.module('../../memory/recall/facet-index', () => ({
  getFacetDb: () => ({}),
  indexPendingFacets: async () => 0,
  resolveCandidates: () => ({ candidateIds: null, matchedTypes: new Map() }),
}));
const lex = await import('../../memory/recall/lexical-index');
mock.module('../../memory/recall/lexical-index', () => ({ ...lex, lexicalSearch: lexical }));
mock.module('../../memory/recall/recall-config', () => ({
  getRecallConfig: () => ({
    stages: ['active'],
    lexicalEnabled: true,
    minSimilarity: 0.55,
    lexicalMinScore: 0.15,
    maxEntries: 5,
  }),
}));
const { answerQuestionWithEvidence } = await import('./answer-question');

beforeEach(() => {
  for (const name of [
    'knowledgeEntry',
    'knowledgeContradiction',
    'decisionLog',
    'workflowTransition',
    'episodeMemory',
  ])
    db[name] = fakeModel([]);
  db.workflowFileVersion = fakeModel([]);
  db.workflowFile = fakeModel([]);
  vector.mockReset().mockResolvedValue([]);
  lexical.mockReset().mockResolvedValue([]);
  chooser.mockClear();
});

const answer = () =>
  answerQuestionWithEvidence({
    questionMarkdown: questionFixture('運用記録を採用するか'),
    useKnowledge: true,
    chooser,
  });

test('ベクトルと語の検索が両方失敗したら、取得不能として人に回す', async () => {
  vector.mockRejectedValue(new Error('vector down'));
  lexical.mockRejectedValue(new Error('lexical down'));
  const result = await answer();
  expect(result.outcome).toBe('escalate');
  expect(result.reason).toBe('evidence_unavailable');
  expect(result.evidence?.status).toBe('unavailable');
  expect(result.evidence?.failedSources).toEqual(['knowledge']);
  expect(chooser).not.toHaveBeenCalled();
});

test('検索経路が正常で候補が空なら、回答に根拠なしを表示する', async () => {
  const result = await answer();
  expect(result.outcome).toBe('answered');
  expect(result.decisionText).toContain('根拠: 根拠なし');
  expect(chooser).toHaveBeenCalledTimes(1);
});
