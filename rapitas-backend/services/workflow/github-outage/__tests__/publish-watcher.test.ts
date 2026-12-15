/**
 * github-outage — no merge while the publication waits (task 1732, mandatory criterion)
 *
 * A push to an open PR failed during an outage and the old head's CI is green. Drives the REAL
 * AutoMergeWatcher.tick with the REAL task guard: neither the merge nor the completion may be
 * called until the publication succeeded.
 */
import { describe, test, expect, beforeAll, beforeEach, mock } from 'bun:test';
import { fx, spies, installWatcherHarness, resetHarness, statusWith } from './watcher-harness';

installWatcherHarness({ realTaskGuard: true });
mock.module('../../../observability', () => ({
  logCycleEvent: () => {},
  getCycleLogFilePath: () => 'unused',
}));

type Watcher = { tick: () => Promise<void> };
let watcher: Watcher;
let gate: typeof import('../gate');
let state: typeof import('../state');

beforeAll(async () => {
  watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
  gate = await import('../gate');
  state = await import('../state');
});

beforeEach(() => {
  resetHarness();
  state._resetGithubOutageStateForTests();
  gate._setGithubOutageDepsForTests({ fetchStatus: async () => statusWith() });
  fx.tasks = [{ taskId: 40, prNumber: 7 }];
  fx.checks.set(7, 'pass');
  fx.guardTask = { status: 'in-progress', workflowStatus: 'verify_done', themeId: null };
});

const wait = { cause: 'publish_outage_wait', metadata: '{"stage":"verify"}' };

describe('公開待ちの PR（古い head の CI は緑）', () => {
  test('監視役の周回でマージも完了も呼ばない', async () => {
    fx.waitRow = wait;
    await watcher.tick();
    await watcher.tick();
    expect(spies.handleGreenPr).not.toHaveBeenCalled();
    expect(spies.mark).not.toHaveBeenCalled();
    expect(spies.handleCiFailure).not.toHaveBeenCalled();
  });

  test('公開が成功して待ちが閉じれば、今までどおり進む', async () => {
    fx.waitRow = { cause: 'publish_outage_closed', metadata: '{}' };
    await watcher.tick();
    expect(spies.handleGreenPr).toHaveBeenCalledTimes(1);
  });
});

/** A database the publication writes its wait to, read by the watcher's guard. */
const publicationDb = {
  task: { findUnique: async () => ({ workflowStatus: 'verify_done' }) },
  workflowTransition: {
    create: async ({ data }: { data: { cause: string; metadata: string } }) => {
      fx.waitRow = { cause: data.cause, metadata: data.metadata };
      return data;
    },
    findFirst: async () => fx.waitRow,
  },
};

describe('公開と監視役の割り込み', () => {
  /** Run a watcher tick while the publication is reading the status page. */
  async function tickDuringStatusRead(): Promise<void> {
    const { settlePrStagePublication } = await import('../publish-wait');
    let ticked = false;
    gate._setGithubOutageDepsForTests({
      fetchStatus: async () => {
        if (ticked) return statusWith();
        ticked = true;
        await watcher.tick();
        return statusWith({ 'Git Operations': 'major_outage' });
      },
    });
    await settlePrStagePublication({
      db: publicationDb,
      taskId: 40,
      result: {
        autoCommitResult: { success: true },
        autoPRResult: { success: false, error: 'HTTP 502' },
      },
      gitCwd: 'C:/fake/wt',
      request: { source: 'verify_http' },
      isNoChangeCompletion: () => false,
    });
    expect(ticked).toBe(true);
  }

  test('状態を読んでいる間の周回は、先に書いた待ちを見てマージしない', async () => {
    await tickDuringStatusRead();
    expect(spies.handleGreenPr).not.toHaveBeenCalled();
    expect(spies.mark).not.toHaveBeenCalled();
  });

  test('マージ直前の再確認の間に待ちが現れたら、マージを送らない', async () => {
    const { checkPreMergeDecision } = await import('../../auto-merge-task-guard');
    const verdict = await checkPreMergeDecision(
      { taskId: 40, prNumber: 7, repository: 'o/r', cwd: 'C:/fake/wt' },
      {
        fetchState: async () => {
          fx.waitRow = wait;
          return { state: 'OPEN', files: [], headSha: 'sha-head', reviews: [] };
        },
        hasAppApproval: async () => false,
      },
    );
    expect(verdict).toEqual({ ok: false, reason: 'stopped' });
  });
});
