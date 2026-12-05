/**
 * publication-activity.test
 *
 * What a phase timeout stops (task 1789): the publication running at that moment
 * and anything the abandoned run starts later — never a retry, another task, or
 * a run that finished in time. Goes through the real race and publication guard.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));
mock.module('../../../config', () => ({ prisma: {} }));
mock.module('../../../config/database', () => ({
  prisma: {
    agentExecution: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => null },
  },
}));
mock.module('../../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => null,
  resolveTaskForPlanApproval: async () => null,
}));
mock.module('../late-fail-verify/state', () => ({
  hasUnresolvedLateFailVerify: async () => false,
}));
mock.module('../../memory/timeline', () => ({ appendEvent: async () => {} }));

const {
  createRunScope,
  trackPublication,
  hasTrackedPublication,
  isCurrentPublicationAbandoned,
  resetPublicationActivity,
} = await import('./publication-activity');
const { raceWorkflowAdvance } = await import('../workflow-runner-item-helpers');
const { publicationAborted } = await import('../publication-cancellation-guard');
const { getAbandonedAt, registerExecution, resetExecutionLedger } =
  await import('../../scheduling/auto-restart-merged-code/execution-ledger');

const TASK = 1785;

/** A promise the test opens by hand. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** Race an advance whose body is `advance` against a 5 ms backstop. */
const race = (advance: () => Promise<unknown>, timeoutMs = 5) =>
  raceWorkflowAdvance({ advanceWorkflow: async () => (await advance()) as never }, TASK, timeoutMs);

beforeEach(() => {
  resetPublicationActivity();
  resetExecutionLedger();
});

describe('what the phase timeout withholds', () => {
  test('a publication already running when the run is cut off', async () => {
    const resume = gate();
    const publication = trackPublication(TASK, async () => {
      const before = await publicationAborted(TASK, 'entry');
      await resume.wait;
      return [before, await publicationAborted(TASK, 'before_pr')];
    });
    await expect(race(() => new Promise(() => {}))).rejects.toThrow('Phase execution timeout');
    resume.open();
    expect(await publication).toEqual([false, true]);
  });

  test('a publication the abandoned run starts afterwards, nested ones included', async () => {
    const resume = gate();
    const finished = gate();
    let seen: boolean[] = [];
    await expect(
      race(async () => {
        await resume.wait;
        seen = await trackPublication(TASK, async () => [
          await publicationAborted(TASK, 'entry'),
          await trackPublication(TASK, () => publicationAborted(TASK, 'before_commit')),
        ]);
        finished.open();
      }),
    ).rejects.toThrow('Phase execution timeout');
    resume.open();
    await finished.wait;
    expect(seen).toEqual([true, true]);
  });

  test('not the retry, while the old publication stays withheld', async () => {
    const resume = gate();
    const old = trackPublication(TASK, async () => {
      await resume.wait;
      return publicationAborted(TASK, 'before_pr');
    });
    await expect(race(() => new Promise(() => {}))).rejects.toThrow('Phase execution timeout');
    let retry: boolean | undefined;
    await race(async () => {
      retry = await trackPublication(TASK, () => publicationAborted(TASK, 'entry'));
    }, 1000);
    resume.open();
    expect(retry).toBe(false);
    expect(await old).toBe(true);
  });

  test('not another task, even one published from the abandoned chain', async () => {
    const resume = gate();
    const other = trackPublication(7, async () => {
      await resume.wait;
      return publicationAborted(7, 'before_pr');
    });
    const scope = createRunScope(TASK);
    scope.abandon();
    const nested = await scope.run(async () => isCurrentPublicationAbandoned(7));
    await expect(race(() => new Promise(() => {}))).rejects.toThrow('Phase execution timeout');
    resume.open();
    expect(await other).toBe(false);
    expect(nested).toBe(false);
  });

  test('nothing of a run that finished in time, even after its limit has passed', async () => {
    const resume = gate();
    let later!: Promise<boolean>;
    registerExecution(TASK);
    await race(async () => {
      later = (async () => {
        await resume.wait;
        return publicationAborted(TASK, 'before_pr');
      })();
    }, 5);
    await Bun.sleep(20);
    resume.open();
    expect(await later).toBe(false);
    expect(getAbandonedAt(TASK)).toBeNull();
  });
});

describe('the in-progress record', () => {
  test('lasts until the publication settles, failures included', async () => {
    const hold = gate();
    const ok = trackPublication(TASK, () => hold.wait);
    const failed = trackPublication(7, async () => {
      throw new Error('push failed');
    });
    expect(hasTrackedPublication(TASK)).toBe(true);
    await expect(failed).rejects.toThrow('push failed');
    expect(hasTrackedPublication(7)).toBe(false);
    hold.open();
    await ok;
    expect(hasTrackedPublication(TASK)).toBe(false);
  });

  test('is removed when the work throws before returning a promise', () => {
    expect(() =>
      trackPublication(TASK, () => {
        throw new Error('sync');
      }),
    ).toThrow('sync');
    expect(hasTrackedPublication(TASK)).toBe(false);
  });
});
