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
