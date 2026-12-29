/**
 * origin-resolved-staleness.test
 *
 * The retirement decision and its boundaries: anything that cannot be decided
 * promotes. The default gh readers are exercised with child_process replaced.
 */
import { createHash } from 'node:crypto';
import * as childProcess from 'node:child_process';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { OriginResolvedDeps } from './origin-resolved-staleness';

const SHA = 'b'.repeat(40);
const ghCalls: string[][] = [];
let view: Record<string, unknown> = {};
mock.module('node:child_process', () => ({
  ...childProcess,
  execFile: (_file: string, args: string[], _options: unknown, cb: unknown) => {
    ghCalls.push(args);
    const stdout = args[0] === 'pr' ? JSON.stringify(view) : 'fixed();\n';
    (cb as (e: Error | null, out: unknown) => void)(null, { stdout, stderr: '' });
  },
}));

const { retireConcernIfResolvedByOrigin } = await import('./origin-resolved-staleness');

const CITED = 'broken();';
const TAG = `cite:${createHash('sha256').update(CITED).digest('hex')}:${CITED.length}:src/dir name/a.ts`;
const CREATED = new Date('2026-12-21T11:00:00Z');
const concern = {
  id: 7,
  source: 'adversarial_review_out_of_criteria',
  originTaskId: 2200,
  createdAt: CREATED,
};
const pr = {
  number: 2275,
  url: 'u',
  state: 'merged',
  headBranch: 'h',
  repo: 'o/r' as string | null,
};

let written: string[][] = [];
let records: string[] = [];
const markResolved = mock(async () => true);
const base = (): Partial<OriginResolvedDeps> => ({
  readTags: async () => ['severity:high', TAG],
  writeTags: async (_id, tags) => {
    written.push(tags);
  },
  findPullRequest: async () => pr,
  readHead: async () => ({ sha: SHA, mergedAt: new Date('2026-12-21T12:00:00Z') }),
  readFile: async () => 'fixed();\n',
  markResolved,
  record: (_theme, _id, msg) => {
    records.push(msg);
  },
});
const run = (over: Partial<OriginResolvedDeps> = {}, c: typeof concern = concern) =>
  retireConcernIfResolvedByOrigin(1, c, { ...base(), ...over });
const fail = async (): Promise<never> => {
  throw new Error('boom');
};

beforeEach(() => {
  written = [];
  records = [];
  markResolved.mockClear();
  ghCalls.length = 0;
});

describe('retireConcernIfResolvedByOrigin', () => {
  test('引用行が消えていれば閉じて理由を残す', async () => {
    expect(await run()).toBe(true);
    expect(written[0]).toContain(`resolved-by:origin-task:2200:pr:2275:${SHA}`);
    expect(records[0]).toContain('#2200');
    expect(records[0]).toContain('#2275');
  });

  test('引用行が残っていれば起票する', async () => {
    expect(await run({ readFile: async () => `// x\n${CITED}\n` })).toBe(false);
    expect(markResolved).not.toHaveBeenCalled();
  });

  test('記録が無ければ起票する', async () => {
    expect(await run({ readTags: async () => [] })).toBe(false);
    expect(await run({ readTags: async () => ['cite:broken'] })).toBe(false);
    expect(await run({ findPullRequest: async () => null })).toBe(false);
    expect(await run({ findPullRequest: async () => ({ ...pr, repo: null }) })).toBe(false);
    expect(await run({ readHead: async () => null })).toBe(false);
    expect(await run({}, { ...concern, originTaskId: null as unknown as number })).toBe(false);
    expect(await run({}, { ...concern, source: 'agent' })).toBe(false);
    expect(await run({}, { ...concern, createdAt: null as unknown as Date })).toBe(false);
    expect(markResolved).not.toHaveBeenCalled();
  });

  test('懸念より前のマージでは閉じない', async () => {
    for (const mergedAt of [CREATED, new Date(CREATED.getTime() - 1)]) {
      expect(await run({ readHead: async () => ({ sha: SHA, mergedAt }) })).toBe(false);
    }
    expect(markResolved).not.toHaveBeenCalled();
  });

  test('未マージは起票する', async () => {
    for (const state of ['open', 'closed']) {
      const readHead = mock(async () => null);
      expect(await run({ findPullRequest: async () => ({ ...pr, state }), readHead })).toBe(false);
      expect(readHead).not.toHaveBeenCalled();
    }
  });

  test('読み取りや書き込みの失敗は起票する', async () => {
    const failures: Partial<OriginResolvedDeps>[] = [
      { readTags: fail },
      { findPullRequest: fail },
      { readHead: fail },
      { readFile: fail },
      { markResolved: fail },
    ];
    for (const over of failures) expect(await run(over)).toBe(false);
    expect(records).toEqual([]);
    expect(written).toEqual([]);
  });

  test('状態が変わった懸念は起票も記録もしない', async () => {
    expect(await run({ markResolved: async () => false })).toBe(true);
    expect(written).toEqual([]);
    expect(records).toEqual([]);
  });

  test('理由の追記が失敗しても閉じたままにする', async () => {
    expect(await run({ writeTags: fail })).toBe(true);
    expect(records).toHaveLength(1);
  });

  test('gh に渡す引数と応答の読み取り', async () => {
    view = { state: 'MERGED', headRefOid: SHA, mergedAt: '2026-12-21T12:00:00Z' };
    const { readHead: _h, readFile: _f, ...rest } = base();
    expect(await retireConcernIfResolvedByOrigin(1, concern, rest)).toBe(true);
    expect(ghCalls).toEqual([
      ['pr', 'view', '2275', '--repo', 'o/r', '--json', 'state,headRefOid,mergedAt'],
      [
        'api',
        '-H',
        'Accept: application/vnd.github.raw+json',
        `repos/o/r/contents/src/dir%20name/a.ts?ref=${SHA}`,
      ],
    ]);

    for (const bad of [
      { state: 'OPEN', headRefOid: SHA, mergedAt: null },
      { state: 'MERGED', mergedAt: '2026-12-21T12:00:00Z' },
      { state: 'MERGED', headRefOid: SHA, mergedAt: 'not a date' },
    ]) {
      view = bad;
      expect(await retireConcernIfResolvedByOrigin(1, concern, rest)).toBe(false);
    }
  });
});
