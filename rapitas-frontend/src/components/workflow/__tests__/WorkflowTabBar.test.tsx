import { render } from '@testing-library/react';
import { WorkflowTabBar } from '../WorkflowTabBar';
import type { WorkflowTab } from '../workflow-viewer-utils';
import type { VerifyReviewState } from '../viewer/verify-review';

// The mock echoes the translation key back; assertions target key paths, not
// translated copy.
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

const RESEARCH_TAB: WorkflowTab = {
  id: 'research',
  label: 'Research',
  icon: () => null,
  emptyText: 'empty',
} as unknown as WorkflowTab;

/**
 * The phase-critic gate archives a rejected research.md/plan.md and rolls the
 * status back, so the tab briefly reports !hasContent while it regenerates.
 * Without a distinct indicator this reads identically to "never produced" —
 * these tests pin the two states apart.
 */
describe('WorkflowTabBar regenerating indicator', () => {
  it('shows nothing on an empty tab when it is not the regenerating one', () => {
    const { queryByText } = render(
      <WorkflowTabBar
        tabs={[RESEARCH_TAB]}
        activeTab="research"
        tabStatus={{ research: false, question: false, plan: false, verify: false }}
        effectiveStatus="draft"
        onTabChange={() => {}}
        regeneratingTab={null}
      />,
    );
    expect(queryByText('tabBar.regenerating')).toBeNull();
  });

  it('shows the regenerating badge on an empty tab that matches regeneratingTab', () => {
    const { getByText } = render(
      <WorkflowTabBar
        tabs={[RESEARCH_TAB]}
        activeTab="research"
        tabStatus={{ research: false, question: false, plan: false, verify: false }}
        effectiveStatus="draft"
        onTabChange={() => {}}
        regeneratingTab="research"
      />,
    );
    expect(getByText('tabBar.regenerating')).toBeTruthy();
  });

  it('does not show the regenerating badge once the file exists again', () => {
    const { queryByText } = render(
      <WorkflowTabBar
        tabs={[RESEARCH_TAB]}
        activeTab="research"
        tabStatus={{ research: true, question: false, plan: false, verify: false }}
        effectiveStatus="research_done"
        onTabChange={() => {}}
        regeneratingTab="research"
      />,
    );
    expect(queryByText('tabBar.regenerating')).toBeNull();
  });
});

const IMPLEMENT_TAB: WorkflowTab = {
  id: 'implement',
  label: 'Implement',
  icon: () => null,
  emptyText: 'empty',
} as unknown as WorkflowTab;

/**
 * The implement tab has no artifact file, so its done check follows the status
 * (2026-11-29, user request): not while a repair round is reworking the code
 * even though verify.md still exists. A repair round is `plan_approved`;
 * `in_progress` is entered only when the implementer phase completed.
 */
describe('WorkflowTabBar implement tab done check', () => {
  const renderImplement = (
    effectiveStatus: 'plan_approved' | 'in_progress' | 'verify_done' | 'completed',
  ) =>
    render(
      <WorkflowTabBar
        tabs={[IMPLEMENT_TAB]}
        activeTab="implement"
        tabStatus={{ research: true, question: false, plan: true, verify: true }}
        effectiveStatus={effectiveStatus}
        onTabChange={() => {}}
      />,
    );

  it('shows the done check once verify passed', () => {
    expect(
      renderImplement('verify_done').container.querySelector('svg.text-green-500'),
    ).not.toBeNull();
  });

  it('shows the done check when the task is completed', () => {
    expect(
      renderImplement('completed').container.querySelector('svg.text-green-500'),
    ).not.toBeNull();
  });

  // Reported 2026-12-09: the check was missing during the verify phase. After
  // the diff review passed, develop is merged in and the files the task touched
  // change, so the self-verification read as stale (task 1845).
  it('shows the done check while the verify phase runs, without a fresh self-verification', () => {
    expect(
      renderImplement('in_progress').container.querySelector('svg.text-green-500'),
    ).not.toBeNull();
  });

  it('shows no done check while a repair round reworks the code, even with a verify.md', () => {
    expect(
      renderImplement('plan_approved').container.querySelector('svg.text-green-500'),
    ).toBeNull();
  });
});

describe('WorkflowTabBar implement tab and self-verification', () => {
  const renderWith = (implementationVerified: boolean) =>
    render(
      <WorkflowTabBar
        tabs={[IMPLEMENT_TAB]}
        activeTab="implement"
        tabStatus={{ research: true, question: false, plan: true, verify: false }}
        effectiveStatus="plan_approved"
        onTabChange={() => {}}
        implementationVerified={implementationVerified}
      />,
    );

  it('shows the done check while implementing once self-verification passed on the current code', () => {
    expect(renderWith(true).container.querySelector('svg.text-green-500')).not.toBeNull();
  });

  it('shows no done check while implementing without a fresh passing self-verification', () => {
    expect(renderWith(false).container.querySelector('svg.text-green-500')).toBeNull();
  });
});

const VERIFY_TAB: WorkflowTab = {
  id: 'verify',
  label: 'Verify',
  icon: () => null,
  emptyText: 'empty',
} as unknown as WorkflowTab;

/**
 * Task 1688: a saved verify.md is not a pass. While the independent review has
 * not decided, the verify tab says so instead of showing the done check.
 */
describe('WorkflowTabBar verify tab and the independent review', () => {
  const renderVerify = (
    effectiveStatus: 'plan_approved' | 'in_progress' | 'verify_done' | 'completed',
    verifyReview: VerifyReviewState | null,
    hasFile = true,
    postVerify: string | null = null,
  ) =>
    render(
      <WorkflowTabBar
        tabs={[VERIFY_TAB]}
        activeTab="verify"
        tabStatus={{ research: true, question: false, plan: true, verify: hasFile }}
        effectiveStatus={effectiveStatus}
        verifyReview={verifyReview}
        postVerify={postVerify}
        onTabChange={() => {}}
      />,
    );
  const check = (r: ReturnType<typeof renderVerify>) =>
    r.container.querySelector('svg.text-green-500');
  const badge = (r: ReturnType<typeof renderVerify>) =>
    r.queryByTestId('verify-review-badge')?.textContent ?? null;

  it.each([
    ['in_progress', 'pending', 'verifyReview.pending'],
    ['in_progress', 'held', 'verifyReview.held'],
    ['verify_done', 'held', 'verifyReview.held'],
  ] as const)('%s + %s shows the review badge and no done check', (status, review, text) => {
    const r = renderVerify(status, review);
    expect(badge(r)).toBe(text);
    expect(check(r)).toBeNull();
  });

  // 「検証成功」の後に理由なく「審査中」と出て、何を待っているか分からなかった (2026-12-08).
  it.each(['pending', 'held'] as const)('the %s badge says what is being reviewed', (review) => {
    const r = renderVerify('in_progress', review);
    expect(r.getByTestId('verify-review-badge').getAttribute('title')).toBe(
      `verifyReview.${review}Tooltip`,
    );
  });

  // The diff review is the last part of verification; what follows (checks, develop
  // sync, push, PR) is said by the workflow status badge, not on this tab (2026-12-08).
  it.each([
    ['in_progress', 'checking'],
    ['in_progress', 'syncing'],
    ['in_progress', 'publishing'],
    ['verify_done', 'publishing'],
  ] as const)('%s + %s (diff review passed) shows the check and no badge', (status, review) => {
    const r = renderVerify(status, review);
    expect(check(r)).not.toBeNull();
    expect(badge(r)).toBeNull();
  });

  // check stays after diff review pass: whatever the delivery does next.
  it.each([
    'pr_preparing',
    'ci_waiting',
    'committing',
    'pr_created_manual_merge',
    'done',
    'done_manual_commit',
  ])('check stays after diff review pass (postVerify %s, no review state)', (postVerify) => {
    const r = renderVerify('in_progress', null, true, postVerify);
    expect(check(r)).not.toBeNull();
    expect(badge(r)).toBeNull();
  });

  it('rework resets check to running: a send-back drops the check despite postVerify', () => {
    expect(check(renderVerify('plan_approved', null, true, 'ci_waiting'))).toBeNull();
  });

  it('a pending review beats a stale postVerify', () => {
    const r = renderVerify('in_progress', 'pending', true, 'ci_waiting');
    expect(check(r)).toBeNull();
    expect(badge(r)).toBe('verifyReview.pending');
  });

  it('shows no check after the diff review without a verify.md', () => {
    expect(check(renderVerify('in_progress', 'checking', false))).toBeNull();
  });

  it.each(['verify_done', 'completed'] as const)('%s without a review shows the check', (s) => {
    const r = renderVerify(s, null);
    expect(check(r)).not.toBeNull();
    expect(badge(r)).toBeNull();
  });

  // Sent back, or the backend restarted and lost the reservation.
  it.each(['plan_approved', 'in_progress'] as const)(
    '%s with a saved verify.md shows neither check nor badge',
    (s) => {
      const r = renderVerify(s, null);
      expect(check(r)).toBeNull();
      expect(badge(r)).toBeNull();
    },
  );

  it('ignores a stale review value once the task was sent back', () => {
    expect(badge(renderVerify('plan_approved', 'pending'))).toBeNull();
  });

  it('shows no check at verify_done without a verify.md', () => {
    expect(check(renderVerify('verify_done', null, false))).toBeNull();
  });
});
