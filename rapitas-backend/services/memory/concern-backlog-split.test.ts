/**
 * concern-backlog-split.test
 *
 * Imports each file split out of concern-backlog-service.ts directly and checks
 * that its public functions exist and are the same ones the service re-exports.
 */
import { describe, it, expect, mock } from 'bun:test';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    knowledgeEntry: { findFirst: mock(() => Promise.resolve(null)) },
    theme: { findFirst: mock(() => Promise.resolve(null)) },
    task: { findUnique: mock(() => Promise.resolve(null)) },
    gitHubIssue: { findMany: mock(() => Promise.resolve([])) },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, debug() {}, warn() {}, error() {} }),
}));
mock.module('../task/task-mutations', () => ({ createTask: mock(() => Promise.resolve(null)) }));
mock.module('./concern-relevance-check', () => ({
  checkConcernStillRelevant: mock(() => Promise.resolve(null)),
}));

const submit = await import('./concern-backlog-submit');
const queries = await import('./concern-backlog-queries');
const mutations = await import('./concern-backlog-mutations');
const service = await import('./concern-backlog-service');
const { fileNameOfLocation } = await import('./concern-location-file');

describe('concern-backlog-submit', () => {
  it('exposes submitConcern and the service re-exports the same function', () => {
    expect(submit.submitConcern).toBe(service.submitConcern);
  });
});

describe('concern-backlog-queries', () => {
  it('re-exports the same read functions and guards ids', async () => {
    expect(queries.listConcerns).toBe(service.listConcerns);
    expect(queries.getConcern).toBe(service.getConcern);
    expect(queries.getConcernStats).toBe(service.getConcernStats);
    expect(queries.isValidConcernId(0)).toBe(false);
    expect(queries.isValidConcernId(1.5)).toBe(false);
    expect(queries.isValidConcernId(7)).toBe(true);
    expect(await queries.getConcern(-1)).toBeNull();
  });
});

describe('concern-backlog-mutations', () => {
  it('re-exports the same write functions and rejects invalid ids', async () => {
    expect(mutations.markConcernResolved).toBe(service.markConcernResolved);
    expect(mutations.setConcernStatus).toBe(service.setConcernStatus);
    expect(mutations.deleteConcern).toBe(service.deleteConcern);
    expect(mutations.convertConcernToTask).toBe(service.convertConcernToTask);
    expect(await mutations.deleteConcern(Number.MAX_SAFE_INTEGER + 2)).toBe(false);
    expect(await mutations.convertConcernToTask(0)).toBeNull();
  });
});

describe('fileNameOfLocation', () => {
  const check = (table: [string | null | undefined, string | null][]) => {
    for (const [input, expected] of table) expect(fileNameOfLocation(input)).toBe(expected);
  };

  it('受入条件の入力から最初のファイル名を取り出す', () => {
    check([
      [
        'rapitas-backend/services/github-issues/issue-task-sync.ts: const GH_LIST_LIMIT',
        'issue-task-sync.ts',
      ],
      ['issue-task-sync.ts の GH_LIST_LIMIT = 200', 'issue-task-sync.ts'],
      [
        'verify-command-runner.kill-regression.test.ts: expect(...)',
        'verify-command-runner.kill-regression.test.ts',
      ],
      ['a.ts と b.ts', 'a.ts'],
      ['app/tasks/[id].tsx:3', '[id].tsx'],
    ]);
  });

  it('ファイル名が無い入力は null', () => {
    check([
      ['取得の上限を超える', null],
      ['', null],
      [null, null],
      [undefined, null],
    ]);
  });

  it('拡張子の境界', () => {
    check([
      ['a.tsx', 'a.tsx'],
      ['a.json', 'a.json'],
      ['a.jsonl', null],
      ['a.ts.snap', null],
      ['see a.md.', 'a.md'],
    ]);
  });

  it('日本語に隣接する名前', () => {
    check([
      ['修正はfoo.tsで', 'foo.ts'],
      ['Foo.ts', 'Foo.ts'],
    ]);
  });

  it('バックスラッシュ区切り', () => {
    check([[String.raw`a\b\c.ts`, 'c.ts']]);
  });

  it('末尾の名前を取る', () => {
    check([['chart.js/x.ts', 'x.ts']]);
  });
});
