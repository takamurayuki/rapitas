/**
 * job-steps.test
 *
 * Classification of cancelled checks by whether their Actions job ran any step.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { PrCheck } from '../auto-merge-checks';

let outputs: Record<string, string | Error> = {};
const execCalls: string[] = [];

type ExecCallback = (err: Error | null, result?: { stdout: string; stderr: string }) => void;
const execMock = mock((cmd: string, optsOrCb: unknown, cb?: ExecCallback) => {
  const callback = (typeof optsOrCb === 'function' ? optsOrCb : cb) as ExecCallback;
  execCalls.push(cmd);
  const out = outputs[cmd.match(/run view (\d+)/)?.[1] ?? ''] ?? new Error('unexpected call');
  if (out instanceof Error) callback(out);
  else callback(null, { stdout: out, stderr: '' });
});
mock.module('node:child_process', () => ({ exec: execMock, execFile: execMock }));
mock.module('child_process', () => ({ exec: execMock, execFile: execMock }));

mock.module('../auto-merge-checks', () => ({
  readPrState: async () => 'open',
  ghPath: () => 'gh',
  readHeadSha: async () => 'deadbeef',
}));
const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));

const { classifyCancelledJobs } = await import('./job-steps');

const check = (name: string, link?: string): PrCheck => ({ name, bucket: 'cancel', link });
const job = (runId: number, jobId: number) =>
  `https://github.com/o/r/actions/runs/${runId}/job/${jobId}`;

beforeEach(() => {
  execCalls.length = 0;
  outputs = {};
});

describe('classifyCancelledJobs', () => {
  test('tells same-named matrix legs apart by job id, ignoring successful siblings', async () => {
    outputs['1'] = JSON.stringify({
      jobs: [
        { databaseId: 10, name: 'Build (ubuntu-latest)', steps: [{ name: 'a' }] },
        { databaseId: 11, name: 'Build (macos-latest)', steps: [] },
        { databaseId: 12, name: 'Build (macos-latest)', steps: [{ name: 'a' }] },
      ],
    });
    const neverRan = check('Build (macos-latest)', job(1, 11));
    const ran = check('Build (macos-latest)', job(1, 12));
    const result = await classifyCancelledJobs('/repo', [neverRan, ran]);
    expect(result).toEqual({ ran: [ran], neverRan: [neverRan], unreadable: [] });
    expect(execCalls).toHaveLength(1);
  });

  test('treats anything not provably step-less as ran', async () => {
    outputs['1'] = JSON.stringify({ jobs: [{ databaseId: 11 }] });
    const checks = [
      check('external', 'https://external-ci.example/build/9'),
      check('no link'),
      check('no steps field', job(1, 11)),
      check('job absent', job(1, 99)),
    ];
    const result = await classifyCancelledJobs('/repo', checks);
    expect(result.ran).toEqual(checks);
    expect(result.neverRan).toEqual([]);
    expect(result.unreadable).toEqual([]);
  });

  test('a failed read or broken JSON is unreadable, per run', async () => {
    outputs['1'] = new Error('gh: HTTP 502');
    outputs['2'] = 'not json';
    outputs['3'] = JSON.stringify({ jobs: [{ databaseId: 30, steps: [] }] });
    const checks = [check('a', job(1, 10)), check('b', job(2, 20)), check('c', job(3, 30))];
    const result = await classifyCancelledJobs('/repo', checks);
    expect(result.unreadable).toEqual([checks[0], checks[1]]);
    expect(result.neverRan).toEqual([checks[2]]);
  });

  test('a response without a jobs array is a failed read, not a missing job', async () => {
    outputs['1'] = '{}';
    outputs['2'] = 'null';
    outputs['3'] = JSON.stringify({ jobs: 'oops' });
    const checks = [check('a', job(1, 10)), check('b', job(2, 20)), check('c', job(3, 30))];
    const result = await classifyCancelledJobs('/repo', checks);
    expect(result).toEqual({ ran: [], neverRan: [], unreadable: checks });
  });

  test('an empty jobs array is a readable answer in which the job is absent', async () => {
    outputs['1'] = JSON.stringify({ jobs: [] });
    const checks = [check('a', job(1, 10))];
    const result = await classifyCancelledJobs('/repo', checks);
    expect(result).toEqual({ ran: checks, neverRan: [], unreadable: [] });
  });

  test('no checks means no gh calls', async () => {
    const result = await classifyCancelledJobs('/repo', []);
    expect(result).toEqual({ ran: [], neverRan: [], unreadable: [] });
    expect(execCalls).toEqual([]);
  });
});
