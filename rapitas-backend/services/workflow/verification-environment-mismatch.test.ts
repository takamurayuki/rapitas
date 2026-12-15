/**
 * verification-environment-mismatch — naming the components behind a re-measure
 *
 * Diagnostic only: the reuse decision never depends on it.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const infos: Array<[Record<string, unknown>, string]> = [];
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: (data: Record<string, unknown>, message: string) => infos.push([data, message]),
    warn: () => {},
    debug: () => {},
    error: () => {},
  }),
}));

const { noteEnvironmentMismatch, ENVIRONMENT_COMPONENTS } =
  await import('./verification-environment-mismatch');

const same = () => Object.fromEntries(ENVIRONMENT_COMPONENTS.map((c) => [c, `${c}-1`]));
const reports: Array<{ runId: string; differing: string[] }> = [];
const report = (m: { runId: string; differing: string[] }) => reports.push(m);

beforeEach(() => {
  infos.length = 0;
  reports.length = 0;
});

describe('noteEnvironmentMismatch', () => {
  test('names the one component that differs, in the record and the log', () => {
    noteEnvironmentMismatch(
      7,
      { runId: 'r1', environmentParts: same() },
      { ...same(), base: 'x' },
      report,
    );
    expect(reports).toEqual([{ runId: 'r1', differing: ['base'] }]);
    expect(infos).toHaveLength(1);
    expect(infos[0]![0]).toMatchObject({ taskId: 7, comparedRunId: 'r1', differing: ['base'] });
  });

  test('lists every differing component in a fixed order', () => {
    const now = Object.fromEntries(ENVIRONMENT_COMPONENTS.map((c) => [c, `${c}-2`]));
    noteEnvironmentMismatch(7, { runId: 'r1', environmentParts: same() }, now, report);
    expect(reports[0]!.differing).toEqual([...ENVIRONMENT_COMPONENTS]);
  });

  test('reports nothing when every component matches', () => {
    noteEnvironmentMismatch(7, { runId: 'r1', environmentParts: same() }, same(), report);
    expect(reports).toEqual([]);
    expect(infos).toEqual([]);
  });

  test('reports nothing for a record without component hashes', () => {
    noteEnvironmentMismatch(7, { runId: 'old' }, same(), report);
    expect(reports).toEqual([]);
    expect(infos).toEqual([]);
  });

  test('reports nothing when the current parts are unavailable', () => {
    noteEnvironmentMismatch(7, { runId: 'r1', environmentParts: same() }, null, report);
    expect(reports).toEqual([]);
    expect(infos).toEqual([]);
  });

  test('does not count a component the earlier record lacks as a difference', () => {
    const { tools: _tools, ...partial } = same();
    noteEnvironmentMismatch(7, { runId: 'r1', environmentParts: partial }, same(), report);
    expect(reports).toEqual([]);
  });

  test('never throws into the reuse decision', () => {
    const boom = () => {
      throw new Error('report failed');
    };
    expect(() =>
      noteEnvironmentMismatch(
        7,
        { runId: 'r1', environmentParts: same() },
        { ...same(), env: 'x' },
        boom,
      ),
    ).not.toThrow();
  });
});
