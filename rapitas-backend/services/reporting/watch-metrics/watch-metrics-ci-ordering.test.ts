/**
 * watch-metrics-ci-ordering.test
 *
 * Red time when reruns interleave with newer pushes (task 1651). Run A is always
 * created before run B. gh is injected.
 */
import { describe, expect, it } from 'bun:test';
import { loadCiRedSummary, type CiMetricsDeps, type CiRunRow } from './watch-metrics-ci';
import { REQUIRED_WORKFLOWS } from './watch-metrics-ci-gh';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * HOUR).toISOString();

type Attempt = [conclusion: string, hoursAgo: number];

interface Scripted {
  sha: string;
  createdHoursAgo: number;
  attempts: Attempt[];
}

/** Build deps from runs scripted attempt by attempt; the other workflow stays green. */
function deps(scripted: Scripted[], unreadable: number[] = []): CiMetricsDeps {
  const rows: CiRunRow[] = scripted.map((s, i) => {
    const [conclusion, hoursAgo] = s.attempts[s.attempts.length - 1]!;
    return {
      databaseId: i + 1,
      headSha: s.sha,
      displayTitle: `commit ${s.sha}`,
      conclusion,
      status: 'completed',
      createdAt: at(s.createdHoursAgo),
      updatedAt: at(hoursAgo),
      attempt: s.attempts.length,
    };
  });
  const green: CiRunRow = {
    databaseId: 99,
    headSha: 'other',
    displayTitle: 'other',
    conclusion: 'success',
    status: 'completed',
    createdAt: at(90),
    updatedAt: at(90),
    attempt: 1,
  };
  return {
    resolveRepo: async () => '/repo',
    listRuns: async (_cwd, workflow) => (workflow === REQUIRED_WORKFLOWS[0].name ? rows : [green]),
    viewAttempt: async (_cwd, runId, attempt) => {
      if (unreadable.includes(attempt)) return null;
      const [conclusion, hoursAgo] = scripted[runId - 1]!.attempts[attempt - 1]!;
      return { conclusion, updatedAt: at(hoursAgo) };
    },
    commitPulls: async () => [],
  };
}

const a = (...attempts: Attempt[]): Scripted => ({ sha: 'a', createdHoursAgo: 9, attempts });
const b = (...attempts: Attempt[]): Scripted => ({ sha: 'b', createdHoursAgo: 6, attempts });

const red = async (scripted: Scripted[]) => {
  const result = await loadCiRedSummary(deps(scripted), NOW);
  return {
    hours: result.redMs[0]! / HOUR,
    count: result.redCount[0],
    environment: result.causes.environment[0],
  };
};

describe('loadCiRedSummary — reruns across pushes', () => {
  it('ends the red at the newer success, not at the older run rerun', async () => {
    const result = await red([a(['failure', 8], ['success', 1]), b(['success', 5])]);
    expect(result).toEqual({ hours: 3, count: 1, environment: 1 });
  });

  it('does not reopen the red when an older run fails again', async () => {
    const result = await red([a(['failure', 8], ['failure', 1]), b(['success', 5])]);
    expect(result).toMatchObject({ hours: 3, count: 1 });
  });

  it('stays red when the tip is red and an older run passes on rerun', async () => {
    const result = await red([a(['failure', 8], ['success', 1]), b(['failure', 5])]);
    expect(result).toMatchObject({ hours: 8, count: 1 });
  });

  it('ends the red at the second of three attempts', async () => {
    const result = await red([a(['failure', 8], ['success', 7], ['success', 1])]);
    expect(result).toMatchObject({ hours: 1, count: 1 });
  });

  it('ignores an older run that fails after a newer success', async () => {
    const result = await red([a(['failure', 2]), b(['success', 5])]);
    expect(result).toMatchObject({ hours: 0, count: 0 });
  });

  it('does not let a cancelled newer run hide the older result', async () => {
    const result = await red([a(['failure', 2]), b(['cancelled', 5])]);
    expect(result).toMatchObject({ hours: 2, count: 1 });
  });

  it('rejects when a middle attempt cannot be read', async () => {
    const runs = [a(['failure', 8], ['success', 7], ['success', 1])];
    await expect(loadCiRedSummary(deps(runs, [2]), NOW)).rejects.toThrow('attempt');
  });
});
