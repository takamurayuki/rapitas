/**
 * log-health-check.worktree-origin.test
 *
 * groupEntries must not turn errors thrown by a task worktree's code into
 * concerns. A verifier exercising unmerged branch code (2285's fault injection,
 * filed as 2300 and 2301 on 2026-12-24) is not a defect in what ships.
 */
import { describe, it, expect } from 'bun:test';
import { groupEntries } from './log-health-check';
import type { ParsedLogEntry } from './log-format-parser';

const WORKTREE_WIN = [
  'Error: injected read failure',
  '    at findMany (file:///C:/Projects/rapitas/.worktrees/task-2285-4b3b9b9b/rapitas-backend/%5Beval%5D:7:204)',
  '    at readScreenUsage (C:\\Projects\\rapitas\\.worktrees\\task-2285-4b3b9b9b\\rapitas-backend\\services\\goals\\screen-usage-store.ts:59:37)',
  '    at async handle (file:///C:/Projects/rapitas/rapitas-backend/node_modules/elysia/dist/compose.mjs:6:69)',
].join('\n');

const WORKTREE_POSIX = [
  'Error: boom',
  '    at load (/home/u/rapitas/.worktrees/task-12-ab/rapitas-backend/services/x.ts:3:1)',
].join('\n');

const PRIMARY = [
  'Error: real failure',
  '    at load (C:\\Projects\\rapitas\\rapitas-backend\\services\\goals\\screen-usage-answer.ts:62:32)',
  '    at async handle (file:///C:/Projects/rapitas/rapitas-backend/node_modules/elysia/dist/compose.mjs:6:69)',
].join('\n');

function e(msg: string, stack?: string): ParsedLogEntry {
  return { level: 50, name: 'error-handler', msg, stack };
}

describe('groupEntries — errors from task worktree code', () => {
  const cases: Array<[string, ParsedLogEntry, number]> = [
    ['Windows worktree frames', e('injected read failure', WORKTREE_WIN), 0],
    ['POSIX worktree frames', e('boom', WORKTREE_POSIX), 0],
    ['primary checkout frames', e('real failure', PRIMARY), 1],
    ['no stack', e('real failure'), 1],
    // The primary backend reports on worktrees by path; that is its own code failing.
    [
      'message names a worktree, stack is primary',
      e('git worktree remove failed at C:/Projects/rapitas/.worktrees/task-9-x', PRIMARY),
      1,
    ],
  ];
  for (const [name, entry, expected] of cases) {
    it(`${name} → ${expected} group(s)`, () => {
      expect(groupEntries([entry])).toHaveLength(expected);
    });
  }
});
