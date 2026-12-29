/**
 * backlog-promoter-execute.guard-incident-age.test
 *
 * The production promotion path closes a guard-incident concern that is 7 days
 * or older instead of promoting it, and promotes every other concern as before.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;

interface TestConcern {
  id: number;
  title: string;
  detail: string;
  location: null;
  source: string;
  originTaskId: null;
  themeId: number;
  createdAt: Date | string | null;
}

function concernAged(
  source: string,
  ms: number,
  title = '実行前フックの拒否: git -C',
): TestConcern {
  return {
    id: 601,
    title,
    detail: '拒否されたコマンド',
    location: null,
    source,
    originTaskId: null,
    themeId: 1,
    createdAt: new Date(Date.now() - ms),
  };
}

let current: TestConcern | null = concernAged('guard-incident', 0);
const convertConcernToTask = mock(async () => 9001 as number | null);
const markConcernResolved = mock(async () => true);
const cycleEvents: Array<{ name: string; payload: Record<string, unknown> }> = [];

mock.module('../../../config/database', () => ({
  prisma: {
    knowledgeEntry: { findUnique: async () => ({ validationStatus: null }) },
    task: { update: async () => ({}) },
  },
}));
// Spread the real exports: modules further down the graph import others of them.
const realBacklog = await import('../../memory/concern-backlog-service');
mock.module('../../memory/concern-backlog-service', () => ({
  ...realBacklog,
  listConcerns: async () => [],
  getConcern: async () => current,
  convertConcernToTask,
  markConcernResolved,
}));
mock.module('../../observability', () => ({
  logCycleEvent: (name: string, payload: Record<string, unknown>) => {
    cycleEvents.push({ name, payload });
  },
}));
mock.module('../../decision-ledger', () => ({ recordFilingDecision: async () => {} }));

const { promoteConcern } = await import('./backlog-promoter-execute');

const promote = () => promoteConcern(1, { id: 601, severity: 'high', title: current?.title });
const staleEvents = () => cycleEvents.filter((e) => e.name === 'backlog.concern_stale_resolved');

describe('promoteConcern and guard-incident concern age', () => {
  beforeEach(() => {
    convertConcernToTask.mockClear();
    markConcernResolved.mockClear();
    cycleEvents.length = 0;
  });

  test('guard-incident younger than 7 days is promoted', async () => {
    current = concernAged('guard-incident', 3 * DAY);
    expect(await promote()).toBe(true);
    expect(convertConcernToTask).toHaveBeenCalledTimes(1);
    expect(markConcernResolved).not.toHaveBeenCalled();
  });

  test('guard-incident just under 7 days is promoted', async () => {
    current = concernAged('guard-incident', 7 * DAY - 60_000);
    expect(await promote()).toBe(true);
    expect(convertConcernToTask).toHaveBeenCalledTimes(1);
  });

  test('guard-incident older than 7 days is not promoted and is closed', async () => {
    current = concernAged('guard-incident', 8 * DAY + 1000);
    expect(await promote()).toBe(false);
    expect(convertConcernToTask).not.toHaveBeenCalled();
    expect(markConcernResolved).toHaveBeenCalledWith(601, true);
    expect(staleEvents()).toHaveLength(1);
    expect(String(staleEvents()[0].payload.msg)).toContain('古い拒否の懸念（登録から 8 日）');
  });

  test('guard-incident at exactly 7 days is closed', async () => {
    current = concernAged('guard-incident', 7 * DAY);
    expect(await promote()).toBe(false);
    expect(convertConcernToTask).not.toHaveBeenCalled();
    expect(String(staleEvents()[0].payload.msg)).toContain('登録から 7 日');
  });

  test('non guard-incident concern is promoted regardless of age', async () => {
    current = concernAged('manual', 30 * DAY);
    expect(await promote()).toBe(true);
    expect(convertConcernToTask).toHaveBeenCalledTimes(1);
    expect(markConcernResolved).not.toHaveBeenCalled();
  });

  test('title wording does not mark a concern as guard-incident', async () => {
    current = concernAged('manual', 30 * DAY, '実行前フックが拒否したコマンド');
    expect(await promote()).toBe(true);
    expect(markConcernResolved).not.toHaveBeenCalled();
  });

  test('unparseable createdAt promotes', async () => {
    current = { ...concernAged('guard-incident', 0), createdAt: 'not-a-date' };
    expect(await promote()).toBe(true);
    current = { ...concernAged('guard-incident', 0), createdAt: null };
    expect(await promote()).toBe(true);
  });

  test('future createdAt promotes', async () => {
    current = concernAged('guard-incident', -2 * DAY);
    expect(await promote()).toBe(true);
  });

  test('missing full concern promotes', async () => {
    current = null;
    expect(await promote()).toBe(true);
  });

  test('close failure falls back to promotion', async () => {
    current = concernAged('guard-incident', 10 * DAY);
    markConcernResolved.mockRejectedValueOnce(new Error('db locked'));
    expect(await promote()).toBe(true);
    expect(staleEvents()).toHaveLength(0);
  });

  test('manual concern-to-task conversion does not go through the age check', () => {
    const route = readFileSync(
      new URL('../../../routes/memory/concern-backlog.ts', import.meta.url),
      'utf8',
    );
    expect(route).toContain('convertConcernToTask');
    expect(route).not.toContain('promoteConcern');
    expect(route).not.toContain('guard-incident-staleness');
  });
});
