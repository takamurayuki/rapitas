/**
 * verify-tamper-verdict — entry status wiring
 *
 * resolveImplementEntryStatus, the function every bounce path calls, answers from the
 * task's mode: a lightweight task with a leftover plan.md goes to research_done.
 */
import { describe, expect, mock, test } from 'bun:test';
import * as actualModeConfig from './workflow-mode-config';

const state = { mode: 'lightweight' as string | null, plan: true };

mock.module('../../config/database', () => ({
  prisma: {
    workflowFile: { findFirst: async () => (state.plan ? { id: 1 } : null) },
    task: { findUnique: async () => (state.mode ? { workflowMode: state.mode } : null) },
  },
}));
mock.module('./workflow-mode-config', () => ({
  ...actualModeConfig,
  getModeSettings: async (mode: keyof typeof actualModeConfig.DEFAULT_MODE_SETTINGS) =>
    actualModeConfig.DEFAULT_MODE_SETTINGS[mode],
}));

const { resolveImplementEntryStatus } = await import('./verify-tamper-verdict');

describe('resolveImplementEntryStatus', () => {
  test.each([
    ['lightweight', true, 'research_done'],
    ['lightweight', false, 'research_done'],
    ['standard', true, 'plan_approved'],
    ['standard', false, 'research_done'],
    ['comprehensive', true, 'plan_approved'],
  ] as const)('mode %s, plan row %p → %s', async (mode, plan, expected) => {
    state.mode = mode;
    state.plan = plan;
    expect(await resolveImplementEntryStatus(1)).toBe(expected);
  });
});
