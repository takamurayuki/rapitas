/**
 * workflow-tab-selection.test
 *
 * Covers the workflow tab narrowing, in particular that a workflow-disabled
 * task awaiting an intake answer still gets a Q&A tab (task 656 — the question
 * was otherwise unanswerable because no tab rendered at all).
 */
import { describe, it, expect } from 'vitest';
import { selectWorkflowTabs } from './workflow-tab-selection';
import { getWorkflowTabs } from './workflow-viewer-utils';

const ALL = [{ id: 'research' }, { id: 'question' }, { id: 'plan' }, { id: 'verify' }];
const ids = (tabs: { id: string }[]) => tabs.map((t) => t.id);

describe('selectWorkflowTabs', () => {
  it('hides the Q&A tab when nothing is pending', () => {
    const tabs = selectWorkflowTabs(ALL, { workflowDisabled: false, hasPendingQuestion: false });
    expect(ids(tabs)).toEqual(['research', 'plan', 'verify']);
  });

  it('shows the Q&A tab when a question is pending', () => {
    const tabs = selectWorkflowTabs(ALL, { workflowDisabled: false, hasPendingQuestion: true });
    expect(ids(tabs)).toEqual(['research', 'question', 'plan', 'verify']);
  });

  it('narrows a workflow-disabled task to verify only', () => {
    const tabs = selectWorkflowTabs(ALL, { workflowDisabled: true, hasPendingQuestion: false });
    expect(ids(tabs)).toEqual(['verify']);
  });

  it('keeps the Q&A tab on a workflow-disabled task awaiting an answer', () => {
    const tabs = selectWorkflowTabs(ALL, { workflowDisabled: true, hasPendingQuestion: true });
    expect(ids(tabs)).toEqual(['question', 'verify']);
  });

  // NOTE: 2026-08-25. Disabling a task that had already produced research.md /
  // plan.md hid those tabs even though the files existed — the bar lost its
  // tabs and the panel fell back to an empty verify, which read as the view
  // breaking. The rule is about tabs a disabled task will never FILL.
  it('keeps tabs whose artifact already exists when the workflow is disabled', () => {
    const tabs = selectWorkflowTabs(ALL, {
      workflowDisabled: true,
      hasPendingQuestion: false,
      tabHasContent: { research: true, plan: true, verify: false },
    });
    expect(ids(tabs)).toEqual(['research', 'plan', 'verify']);
  });

  it('still hides the tabs a disabled task never produced', () => {
    const tabs = selectWorkflowTabs(ALL, {
      workflowDisabled: true,
      hasPendingQuestion: false,
      tabHasContent: { research: false, plan: false, verify: false },
    });
    expect(ids(tabs)).toEqual(['verify']);
  });

  it('preserves the original tab order', () => {
    const tabs = selectWorkflowTabs([{ id: 'verify' }, { id: 'question' }], {
      workflowDisabled: true,
      hasPendingQuestion: true,
    });
    expect(ids(tabs)).toEqual(['verify', 'question']);
  });
});

describe('selectWorkflowTabs — implement tab (task 1608)', () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof getWorkflowTabs>[1];
  const select = (
    mode: string,
    effectiveStatus: string | null,
    changedFileCount?: number,
    workflowDisabled = false,
  ) =>
    ids(
      selectWorkflowTabs(getWorkflowTabs(mode, t), {
        workflowDisabled,
        hasPendingQuestion: false,
        effectiveStatus,
        changedFileCount,
      }),
    );

  it('sits between plan and verify, and between Q&A and verify in lightweight mode', () => {
    expect(select('standard', 'in_progress')).toEqual(['research', 'plan', 'implement', 'verify']);
    expect(select('comprehensive', 'in_progress')).toEqual([
      'research',
      'plan',
      'implement',
      'verify',
    ]);
    expect(select('lightweight', 'in_progress')).toEqual(['research', 'implement', 'verify']);
  });

  it.each(['in_progress', 'verify_done', 'completed'])('shows at %s without changes', (status) => {
    expect(select('standard', status, 0)).toContain('implement');
    expect(select('standard', status)).toContain('implement');
  });

  const before = [
    'draft',
    'research_done',
    'plan_created',
    'plan_approved',
    'blocked',
    'awaiting_question',
    null,
  ];

  it.each(before)('is hidden at %s with no changed file', (status) => {
    for (const mode of ['standard', 'lightweight']) {
      expect(select(mode, status)).not.toContain('implement');
      expect(select(mode, status, 0)).not.toContain('implement');
    }
  });

  it.each(before)('shows at %s once a file changed', (status) => {
    expect(select('standard', status, 1)).toContain('implement');
    expect(select('lightweight', status, 1)).toContain('implement');
  });

  it('applies the same rule to a workflow-disabled task', () => {
    expect(select('standard', 'in_progress', 0, true)).toEqual(['implement', 'verify']);
    expect(select('standard', 'draft', 0, true)).toEqual(['verify']);
    expect(select('standard', 'draft', 2, true)).toEqual(['implement', 'verify']);
  });
});
