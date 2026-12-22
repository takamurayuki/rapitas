/**
 * ci-red-staleness.test
 *
 * Boundaries of the re-read done before a red-CI concern becomes a task: what
 * closes it, what rewrites its body and what leaves it untouched.
 */
import { createHash } from 'node:crypto';
import { describe, expect, mock, test } from 'bun:test';
import {
  extractAllFailedTestNames,
  MAX_REFRESHED_TEST_NAMES,
} from '../../self-improvement/ci-green-keeper-jobs';
import { buildCiRedTitle, parseCiRedTitle } from '../../self-improvement/ci-green-keeper-filing';
import { OSV_JOB_NAME, OSV_WORKFLOW } from '../../self-improvement/ci-green-keeper-osv';
import { OSV_ADVISORY_LOCATION } from '../../memory/concern-task-spec-osv';
import { refreshOrRetireCiRedConcern, type CiRedDeps } from './ci-red-staleness';

const JOB = 'Full Suite (Advisory)';
const LINT = 'Test and Lint';

/** The contentHash filing stores for a dedupKey, computed independently of the code under test. */
const hashOf = (dedupKey: string) =>
  createHash('sha256').update(`concern-dedup:${dedupKey}`).digest('hex');
const jobHash = (workflow: string, job?: string) =>
  hashOf(`ci-red:1:${workflow}${job === undefined ? '' : `:${job}`}`);
let storedHash = '';

/** Names whose ' / ' or suffix make the title alone ambiguous. */
const AMBIGUOUS: Array<[string, string | undefined]> = [
  ['CI / Tests', JOB],
  ['Security / Dependencies', 'Scan / npm'],
  ['Build / Linux / Tests', 'Advisory'],
  ['security', OSV_JOB_NAME],
  ['CI: nightly (advisory)', undefined],
  ['CI / Tests (advisory)', undefined],
];

interface Setup {
  runs?: unknown;
  jobs?: Array<{ name: string; conclusion: string | null }>;
  log?: string | Error;
  view?: Error;
  list?: Error;
  status?: string;
  resolved?: boolean;
}

function fakes(setup: Setup = {}) {
  const writes: Array<{ content: string; location?: string }> = [];
  const records: string[] = [];
  const ghCalls: string[][] = [];
  const markResolved = mock(async () => setup.resolved ?? true);
  const deps: CiRedDeps = {
    readTheme: async () => ({ name: 'rapitas', workingDirectory: 'C:/repo' }),
    gh: async (_cwd, args) => {
      ghCalls.push(args);
      if (args[1] === 'list') {
        if (setup.list) throw setup.list;
        return typeof setup.runs === 'string'
          ? setup.runs
          : JSON.stringify(
              setup.runs ?? [{ databaseId: 200, status: 'completed', conclusion: 'success' }],
            );
      }
      if (args.includes('--log-failed')) {
        if (setup.log instanceof Error) throw setup.log;
        return setup.log ?? `${JOB}\ts\t2026-12-23T00:00:00Z (fail) alpha`;
      }
      if (setup.view) throw setup.view;
      return JSON.stringify({
        url: 'https://example.invalid/runs/200',
        jobs: setup.jobs ?? [{ name: JOB, conclusion: 'failure' }],
      });
    },
    readDedupHash: async () => storedHash,
    getStatus: async () => setup.status ?? 'open',
    markResolved,
    writeBody: async (_id, content, location) => {
      writes.push({ content, location });
      return true;
    },
    record: (_theme, _id, msg) => void records.push(msg),
  };
  return { deps, writes, records, ghCalls, markResolved };
}

const concernFor = (workflow: string, job?: string) => {
  storedHash = jobHash(workflow, job);
  return {
    id: 7,
    source: 'ci_watch',
    title: buildCiRedTitle('rapitas', 'develop', workflow, job),
    detail: 'filed body with old test',
    location: null as string | null,
  };
};
const jobConcern = (workflow = LINT, job = JOB) => concernFor(workflow, job);
const workflowConcern = () => concernFor(LINT);

describe('refreshOrRetireCiRedConcern', () => {
  test('対象を特定できない懸念は gh を呼ばない', async () => {
    const cases: Array<[Record<string, unknown>, Partial<CiRedDeps>]> = [
      [{ ...jobConcern(), source: 'agent' }, {}],
      [{ ...jobConcern(), title: '定型でない題名' }, {}],
      [jobConcern(), { readTheme: async () => ({ name: 'rapitas', workingDirectory: null }) }],
      [jobConcern(), { readTheme: async () => null }],
    ];
    for (const [concern, override] of cases) {
      const f = fakes();
      const deps = { ...f.deps, ...override };
      expect(await refreshOrRetireCiRedConcern(1, concern as never, deps)).toBe(false);
      expect(f.ghCalls).toHaveLength(0);
    }
  });

  test('区切りが紛らわしい名前でも起票した workflow とジョブを読む', async () => {
    for (const [workflow, job] of AMBIGUOUS) {
      if (job === undefined) continue;
      // Only the filed job is red: reading any other split would find no such job.
      const f = fakes({ jobs: [{ name: job, conclusion: 'success' }] });
      expect(await refreshOrRetireCiRedConcern(1, concernFor(workflow, job), f.deps)).toBe(true);
      expect(f.ghCalls[0]).toContain(`--workflow=${workflow}`);
      expect(f.records[0]).toContain(`「${job}」`);
    }
  });

  test('起票時の dedupKey と合わない題名は gh を呼ばず昇格する', async () => {
    for (const hash of [jobHash('other', JOB), '', null]) {
      const f = fakes();
      const deps = { ...f.deps, readDedupHash: async () => hash };
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), deps)).toBe(false);
      expect(f.ghCalls).toHaveLength(0);
    }
  });

  test('赤でも一覧が作れなければ元の本文を残す', async () => {
    for (const log of ['no failures here', new Error('log timeout')]) {
      const f = fakes({ log });
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), f.deps)).toBe(false);
      expect(f.writes[0].content).toStartWith('filed body with old test');
      expect(f.writes[0].content).toContain('run: 200');
      expect(f.writes[0].content).toContain('https://example.invalid/runs/200');
    }
  });

  test('失敗テスト名は100件まで載せ超過を明記する', async () => {
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => `${JOB}\ts\tT00Z (fail) case-${i}`).join('\n');
    const exact = fakes({ log: lines(MAX_REFRESHED_TEST_NAMES) });
    await refreshOrRetireCiRedConcern(1, jobConcern(), exact.deps);
    expect(exact.writes[0].content).toContain('case-99');
    expect(exact.writes[0].content).toContain('最大100件');
    expect(exact.writes[0].content).not.toContain('ほか');
    const over = fakes({ log: lines(MAX_REFRESHED_TEST_NAMES + 1) });
    await refreshOrRetireCiRedConcern(1, jobConcern(), over.deps);
    expect(over.writes[0].content).toContain('ほか 1 件');
    expect(over.writes[0].content).not.toContain('case-100');
  });

  test('gh の間に閉じられた懸念は起票しない', async () => {
    for (const status of ['dismissed', 'task_created']) {
      const f = fakes({ status });
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), f.deps)).toBe(true);
      expect(f.writes).toHaveLength(0);
      expect(f.markResolved).not.toHaveBeenCalled();
    }
  });

  test('状態確認の後に閉じられたら本文を変えず起票しない', async () => {
    const f = fakes();
    const concern = jobConcern();
    const deps = { ...f.deps, writeBody: async () => false };
    expect(await refreshOrRetireCiRedConcern(1, concern, deps)).toBe(true);
    expect(concern.detail).toBe('filed body with old test');
  });

  test('読み直せなくても待つ間に閉じられた懸念は起票しない', async () => {
    const cases: Array<[string, Setup]> = [
      ['dismissed', { jobs: [] }],
      ['task_created', { jobs: [{ name: JOB, conclusion: 'cancelled' }] }],
      ['dismissed', { jobs: [{ name: JOB, conclusion: 'skipped' }] }],
      ['task_created', { view: new Error('view failed') }],
      ['dismissed', { list: new Error('list timeout') }],
    ];
    for (const [status, setup] of cases) {
      const f = fakes({ ...setup, status });
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), f.deps)).toBe(true);
      expect(f.writes).toHaveLength(0);
      expect(f.markResolved).not.toHaveBeenCalled();
    }
  });

  test('書き込みに失敗しても待つ間に閉じられた懸念は起票しない', async () => {
    const fail = async () => {
      throw new Error('db down');
    };
    const cases: Array<[Setup, Partial<CiRedDeps>]> = [
      [{}, { writeBody: fail }],
      [{ jobs: [{ name: JOB, conclusion: 'success' }] }, { markResolved: fail }],
    ];
    for (const [setup, override] of cases) {
      const f = fakes(setup);
      // Open when first checked, closed by the time the write has failed.
      const statuses = ['open', 'dismissed'];
      const deps = {
        ...f.deps,
        getStatus: async () => statuses.shift() ?? 'dismissed',
        ...override,
      };
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), deps)).toBe(true);
    }
  });

  test('状態を読めないときは昇格する', async () => {
    for (const setup of [{}, { list: new Error('list timeout') }]) {
      const f = fakes(setup);
      const deps = {
        ...f.deps,
        getStatus: async (): Promise<string> => {
          throw new Error('db down');
        },
      };
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), deps)).toBe(false);
    }
  });

  test('解消できない懸念は記録せず昇格もしない', async () => {
    const f = fakes({ jobs: [{ name: JOB, conclusion: 'success' }], resolved: false });
    expect(await refreshOrRetireCiRedConcern(1, jobConcern(), f.deps)).toBe(true);
    expect(f.records).toHaveLength(0);
  });

  test('解消の書き込みに失敗したら昇格する', async () => {
    const f = fakes({ jobs: [{ name: JOB, conclusion: 'success' }] });
    const deps = {
      ...f.deps,
      markResolved: async () => {
        throw new Error('db down');
      },
    };
    expect(await refreshOrRetireCiRedConcern(1, jobConcern(), deps)).toBe(false);
    expect(f.records).toHaveLength(0);
  });

  test('本文の書き込みに失敗したら元の本文のまま昇格する', async () => {
    const f = fakes();
    const concern = jobConcern();
    const deps = {
      ...f.deps,
      writeBody: async () => {
        throw new Error('db down');
      },
    };
    expect(await refreshOrRetireCiRedConcern(1, concern, deps)).toBe(false);
    expect(concern.detail).toBe('filed body with old test');
  });

  test('実行中の run は飛ばして最新の完了 run を読む', async () => {
    const f = fakes({
      runs: [
        { databaseId: 301, status: 'in_progress', conclusion: null },
        { databaseId: 300, status: 'completed', conclusion: 'success' },
      ],
    });
    await refreshOrRetireCiRedConcern(1, jobConcern(), f.deps);
    expect(f.writes[0].content).toContain('run: 300');
    expect(f.ghCalls[0]).toContain(`--workflow=${LINT}`);
    expect(f.ghCalls[0]).toContain('--branch=develop');
  });

  test('場面4: 一覧が壊れた JSON や空なら何も書かない', async () => {
    for (const runs of ['not json', [], '{}']) {
      const f = fakes({ runs });
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), f.deps)).toBe(false);
      expect(f.writes).toHaveLength(0);
      expect(f.markResolved).not.toHaveBeenCalled();
    }
  });

  test('緑でも赤でもなければ閉じない', async () => {
    const setups: Setup[] = [
      { jobs: [{ name: JOB, conclusion: 'cancelled' }] },
      { jobs: [{ name: JOB, conclusion: 'skipped' }] },
      { jobs: [] },
      { view: new Error('view failed') },
    ];
    for (const setup of setups) {
      const f = fakes(setup);
      expect(await refreshOrRetireCiRedConcern(1, jobConcern(), f.deps)).toBe(false);
      expect(f.writes).toHaveLength(0);
      expect(f.markResolved).not.toHaveBeenCalled();
    }
  });

  test('読み直しの節は積み重ならない', async () => {
    const f = fakes({ log: 'nothing' });
    const concern = jobConcern();
    await refreshOrRetireCiRedConcern(1, concern, f.deps);
    await refreshOrRetireCiRedConcern(1, concern, f.deps);
    expect(f.writes[1].content.split('### 昇格直前の読み直し')).toHaveLength(2);
    expect(concern.detail).toBe(f.writes[1].content);
  });

  test('OSV の赤は勧告の表と仕様の場所を更新する', async () => {
    const row = '| https://osv.dev/GHSA-x | 7.5 | npm | left-pad | 1.0.0 | 1.0.1 | bun.lock |';
    const f = fakes({
      jobs: [{ name: OSV_JOB_NAME, conclusion: 'failure' }],
      log: `${OSV_JOB_NAME}\ts\tT00Z ${row}`,
    });
    const concern = jobConcern(OSV_WORKFLOW, OSV_JOB_NAME);
    expect(await refreshOrRetireCiRedConcern(1, concern, f.deps)).toBe(false);
    expect(f.writes[0].content).toContain('left-pad');
    expect(f.writes[0].location).toBe(OSV_ADVISORY_LOCATION);
    expect(concern.location).toBe(OSV_ADVISORY_LOCATION);
  });

  test('workflow 単位の懸念を run の結論で判定する', async () => {
    const green = fakes();
    expect(await refreshOrRetireCiRedConcern(1, workflowConcern(), green.deps)).toBe(true);
    expect(green.records[0]).toBe(`CI で解消: run 200 の「${LINT}」が成功`);

    const red = fakes({
      runs: [{ databaseId: 201, status: 'completed', conclusion: 'timed_out' }],
      jobs: [
        { name: 'Backend', conclusion: 'failure' },
        { name: JOB, conclusion: 'failure' },
      ],
    });
    expect(await refreshOrRetireCiRedConcern(1, workflowConcern(), red.deps)).toBe(false);
    expect(red.writes[0].content).toContain('ジョブ「Backend」');
    expect(red.writes[0].content).not.toContain(`ジョブ「${JOB}」`);

    const cancelled = fakes({
      runs: [{ databaseId: 202, status: 'completed', conclusion: 'cancelled' }],
    });
    expect(await refreshOrRetireCiRedConcern(1, workflowConcern(), cancelled.deps)).toBe(false);
    expect(cancelled.writes).toHaveLength(0);
  });
});

describe('CI red title and log helpers', () => {
  test('題名は組み立てと解析で往復する', () => {
    const theme = { id: 1, name: 'a/b' };
    for (const [workflow, job] of [...AMBIGUOUS, [LINT, undefined] as const]) {
      const title = buildCiRedTitle(theme.name, 'release/1.0', workflow, job);
      expect(parseCiRedTitle(title, theme, jobHash(workflow, job))).toEqual({
        branch: 'release/1.0',
        workflow,
        jobName: job ?? null,
      });
    }
    const title = buildCiRedTitle(theme.name, 'develop', LINT, JOB);
    expect(parseCiRedTitle(title, { id: 1, name: 'other' }, jobHash(LINT, JOB))).toBeNull();
  });

  test('CRLF と BOM のログから全件を抽出する', () => {
    const log = `\uFEFF${JOB}\ts\t\uFEFFT00Z \u001b[31m(fail) one\u001b[0m\r\n${JOB}\ts\tT00Z (fail) two [1.00ms]\r\n`;
    expect(extractAllFailedTestNames(log, JOB)).toEqual({ names: ['one', 'two'], omitted: 0 });
  });
});
