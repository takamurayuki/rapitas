/**
 * webhook-handlers — decision inbox wiring (task 1537)
 *
 * A PR closed / merged / pushed, and a review approved / dismissed on GitHub,
 * each ask the decision inbox to reconcile on the handler's own client.
 */
import { describe, expect, mock, test } from 'bun:test';

const reconciles: Array<{ db: unknown; reason: string }> = [];
mock.module('../supervision/decision-inbox-service', () => ({
  requestDecisionInboxReconcileOn: (db: unknown, reason: string) => reconciles.push({ db, reason }),
}));
mock.module('../communication/realtime-service', () => ({
  realtimeService: { sendGitHubEvent: () => {} },
}));

const { handlePullRequestEvent, handlePullRequestReviewEvent } = await import('./webhook-handlers');

const db = {
  gitHubIntegration: { findFirst: async () => null },
  notification: { create: async () => ({}) },
};
const pr = {
  number: 7,
  title: 't',
  body: null,
  state: 'closed',
  head: { ref: 'h' },
  base: { ref: 'develop' },
  user: { login: 'u' },
  html_url: 'https://github.com/o/r/pull/7',
};
const repository = { name: 'r', owner: { login: 'o' }, html_url: 'https://github.com/o/r' };

describe('decision inbox reconcile from GitHub webhooks', () => {
  test('pull_request events reconcile on the handler client', async () => {
    reconciles.length = 0;
    await handlePullRequestEvent(
      db as never,
      { action: 'closed', pull_request: pr, repository } as never,
    );
    expect(reconciles).toEqual([{ db, reason: 'pull_request.closed' }]);
  });

  test('review approvals and dismissals reconcile', async () => {
    reconciles.length = 0;
    for (const action of ['submitted', 'dismissed']) {
      await handlePullRequestReviewEvent(
        db as never,
        {
          action,
          pull_request: pr,
          repository,
          review: { state: 'approved', user: { login: 'alice' } },
        } as never,
      );
    }
    expect(reconciles.map((r) => r.reason)).toEqual([
      'pull_request_review.submitted',
      'pull_request_review.dismissed',
    ]);
  });
});
