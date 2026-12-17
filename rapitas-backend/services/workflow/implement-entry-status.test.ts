/**
 * implement-entry-status
 *
 * The implementer's entry status follows the task's mode, so a status the mode
 * cannot dispatch from is never chosen (task 1951: lightweight sent to plan_approved).
 */
import { describe, expect, test } from 'bun:test';
import { resolveImplementEntry, type ImplementEntryDeps } from './implement-entry-status';
import { buildTransitions, DEFAULT_MODE_SETTINGS } from './workflow-mode-config';

const deps = (over: Partial<ImplementEntryDeps>): ImplementEntryDeps => ({
  readMode: async () => 'standard',
  modeIncludesPlan: async (mode) => mode !== 'lightweight',
  hasPlan: async () => true,
  ...over,
});

describe('resolveImplementEntry', () => {
  test.each([
    ['standard', true, 'plan_approved'],
    ['comprehensive', true, 'plan_approved'],
    ['standard', false, 'research_done'],
    ['lightweight', false, 'research_done'],
    // The 1951 case: re-scored as lightweight while the old plan.md row is still there.
    ['lightweight', true, 'research_done'],
  ] as const)('mode %s, plan row %p → %s', async (mode, plan, expected) => {
    const entry = await resolveImplementEntry(
      1,
      deps({ readMode: async () => mode, hasPlan: async () => plan }),
    );
    expect(entry).toBe(expected);
  });

  test('an unreadable mode keeps the plan-based answer', async () => {
    const boom = async () => {
      throw new Error('db');
    };
    expect(await resolveImplementEntry(1, deps({ readMode: boom }))).toBe('plan_approved');
    expect(await resolveImplementEntry(1, deps({ modeIncludesPlan: boom }))).toBe('plan_approved');
  });

  test('every default mode can dispatch the implementer from its entry status', async () => {
    for (const [mode, settings] of Object.entries(DEFAULT_MODE_SETTINGS)) {
      for (const plan of [true, false]) {
        const entry = await resolveImplementEntry(
          1,
          deps({
            readMode: async () => mode,
            modeIncludesPlan: async () => settings.includePlan,
            hasPlan: async () => plan,
          }),
        );
        // A mode with a plan phase and no plan yet re-enters at research_done → planner.
        if (settings.includePlan && !plan) continue;
        expect(buildTransitions(settings)[entry]?.role).toBe('implementer');
      }
    }
  });
});
