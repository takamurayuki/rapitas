/**
 * browser-e2e/scenario-implement-tab-conflict
 *
 * A conflict-resolution task sent back to research_done, with no change on its
 * own branch (the shape of task 1733), must still show the 実装 tab and what it
 * resolved on the other PR (#1739).
 *
 * Stubbed, reads only (CI has no agent run and no GitHub):
 *   GET /workflow/tasks/:id/files          → the real body with workflowStatus research_done
 *   GET /workflow/tasks/:id/implementation → added after the control check below
 * The only write to the isolated backend is creating the task.
 */
'use strict';

const path = require('node:path');
const { apiPath, openTask } = require('./fixtures.cjs');
const { FRONTEND_DIR } = require('./processes.cjs');

const PR_URL = 'https://github.com/example/repo/pull/1892';

function summary(taskId) {
  return {
    success: true,
    taskId,
    files: { source: 'worktree', items: [], error: null },
    plan: { status: 'no_plan', untouched: [], unplanned: [] },
    commits: { source: 'worktree', items: [], error: null },
    branch: 'feature/t1733-update-task',
    pullRequest: { number: 1892, url: PR_URL, state: 'open', ciStatus: 'pass' },
    verification: null,
    implementerRan: true,
    conflict: {
      prNumber: 1892,
      pullRequest: { number: 1892, url: PR_URL },
      status: 'found',
      commits: [
        {
          sha: '0123456789abcdef0123456789abcdef01234567',
          subject: "Merge remote-tracking branch 'origin/develop' into bugfix/t1731-fix-execution",
          committedAt: '2026-12-03T02:08:00Z',
          isMerge: true,
        },
      ],
      files: [{ path: 'src/resolved-by-hand.ts', status: 'modified', additions: 4, deletions: 9 }],
      filesError: null,
    },
  };
}

const visible = (locator, timeout) =>
  locator
    .waitFor({ state: 'visible', timeout })
    .then(() => true)
    .catch(() => false);

module.exports = {
  name: 'implement-tab-for-conflict-resolution',
  /**
   * @param {{page: import('playwright-core').Page, api: ReturnType<import('./fixtures.cjs')['createApi']>, apiBase: string, frontendBase: string, check: Function, themeId: number, artifacts: string}} ctx
   */
  async run({ page, api, apiBase, frontendBase, check, themeId, artifacts }) {
    const { workflow } = require(path.join(FRONTEND_DIR, 'messages', 'ja.json'));
    const title = `E2E conflict ${Date.now()}`;
    const task = await api.post('/tasks', { title, themeId });
    const of = (suffix) => apiPath(apiBase, new RegExp(`^/workflow/tasks/${task.id}/${suffix}$`));

    await page.route(of('files'), async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, workflowStatus: 'research_done' } });
    });
    const tab = page.getByRole('button', { name: workflow.implementTab, exact: true });

    // Control: with the real summary (nothing ran) there is no tab, so the check
    // after the stub cannot pass on its own.
    const answered = page.waitForResponse((r) => of('implementation')(new URL(r.url())), {
      timeout: 30_000,
    });
    await openTask(page, frontendBase, task.id, title);
    await answered;
    await page.waitForTimeout(1500);
    check('no 実装 tab while nothing ran', (await tab.count()) === 0);

    await page.route(of('implementation'), (route) =>
      route.fulfill({ status: 200, json: summary(task.id) }),
    );
    await openTask(page, frontendBase, task.id, title);
    check('the 実装 tab is shown at research_done', await visible(tab, 30_000));

    await tab.click();
    const section = page.getByTestId('implementation-conflict');
    check('the conflict section is shown', await visible(section, 10_000));
    check(
      'the resolved file is listed',
      await visible(section.getByText('src/resolved-by-hand.ts'), 5_000),
    );
    check(
      'the section links to the other PR',
      (await section.getByRole('link', { name: 'PR #1892' }).getAttribute('href')) === PR_URL,
    );

    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(artifacts, `${module.exports.name}.png`) });
  },
};
