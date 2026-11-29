import { render } from '@testing-library/react';
import { WorkflowTabBar } from '../WorkflowTabBar';
import type { WorkflowTab } from '../workflow-viewer-utils';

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
 * (2026-11-29, user request): checked once verify passed, not while a repair
 * round is reworking the code even though verify.md still exists.
 */
describe('WorkflowTabBar implement tab done check', () => {
  const renderImplement = (effectiveStatus: 'in_progress' | 'verify_done' | 'completed') =>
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

  it('shows no done check while implementation is still in progress, even with a verify.md', () => {
    expect(renderImplement('in_progress').container.querySelector('svg.text-green-500')).toBeNull();
  });
});

describe('WorkflowTabBar implement tab and self-verification', () => {
  const renderWith = (implementationVerified: boolean) =>
    render(
      <WorkflowTabBar
        tabs={[IMPLEMENT_TAB]}
        activeTab="implement"
        tabStatus={{ research: true, question: false, plan: true, verify: false }}
        effectiveStatus="in_progress"
        onTabChange={() => {}}
        implementationVerified={implementationVerified}
      />,
    );

  it('shows the done check while in progress once self-verification passed on the current code', () => {
    expect(renderWith(true).container.querySelector('svg.text-green-500')).not.toBeNull();
  });

  it('shows no done check while in progress without a fresh passing self-verification', () => {
    expect(renderWith(false).container.querySelector('svg.text-green-500')).toBeNull();
  });
});
