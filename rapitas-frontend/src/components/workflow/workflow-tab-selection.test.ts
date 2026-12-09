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
        implementerRan: false,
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

describe('selectWorkflowTabs — implement tab once an implementer ran (task 1739)', () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof getWorkflowTabs>[1];

  it.each([
    {
      name: 'ran and changed files',
      input: { effectiveStatus: 'in_progress', changedFileCount: 3, implementerRan: true },
      shown: true,
    },
    {
      name: 'ran, no change on the own branch, sent back',
      input: { effectiveStatus: 'research_done', changedFileCount: 0, implementerRan: true },
      shown: true,
    },
    {
      name: 'pushed a conflict resolution to the other PR',
      input: {
        effectiveStatus: 'awaiting_question',
        changedFileCount: 0,
        implementerRan: null,
        hasConflictWork: true,
      },
      shown: true,
    },
    {
      name: 'research and planning only',
      input: { effectiveStatus: 'plan_created', changedFileCount: 0, implementerRan: false },
      shown: false,
    },
    {
      name: 'runs unreadable and no resolving commit: hidden by the old rule',
      input: {
        effectiveStatus: 'research_done',
        changedFileCount: 0,
        implementerRan: null,
        hasConflictWork: false,
      },
      shown: false,
    },
    {
      name: 'runs unreadable and no resolving commit, still implementing',
      input: { effectiveStatus: 'in_progress', implementerRan: null, hasConflictWork: false },
      shown: true,
    },
    {
      name: 'runs unreadable and no resolving commit, own files changed',
      input: { effectiveStatus: 'research_done', changedFileCount: 1, implementerRan: null },
      shown: true,
    },
    {
      name: 'ran without the workflow',
      input: { effectiveStatus: 'research_done', implementerRan: true, workflowDisabled: true },
      shown: true,
    },
  ])('$name', ({ input, shown }) => {
    for (const mode of ['standard', 'lightweight']) {
      const tabs = selectWorkflowTabs(getWorkflowTabs(mode, t), {
        workflowDisabled: false,
        hasPendingQuestion: false,
        ...input,
      });
      expect(ids(tabs).includes('implement')).toBe(shown);
    }
  });
});

describe('selectWorkflowTabs — report tab (task 1868)', () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof getWorkflowTabs>[1];
  const shown = (mode: string, report: boolean | undefined, workflowDisabled = false) =>
    ids(
      selectWorkflowTabs(getWorkflowTabs(mode, t), {
        workflowDisabled,
        hasPendingQuestion: false,
        tabHasContent: report === undefined ? undefined : { report },
      }),
    ).includes('report');

  it.each(['lightweight', 'standard', 'comprehensive'])(
    'shows the report tab only when there is a body (%s)',
    (mode) => {
      expect(shown(mode, true)).toBe(true);
      expect(shown(mode, false)).toBe(false);
      expect(shown(mode, undefined)).toBe(false);
    },
  );

  it('hides the report tab for blank content', () => {
    // The viewer reports a blank body as no content.
    expect(shown('comprehensive', true)).toBe(true);
    expect(shown('comprehensive', false)).toBe(false);
    expect(shown('comprehensive', false, true)).toBe(false);
  });

  it('keeps a saved report on a workflow-disabled task', () => {
    expect(shown('comprehensive', true, true)).toBe(true);
  });
});
