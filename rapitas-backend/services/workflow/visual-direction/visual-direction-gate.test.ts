/**
 * visual-direction-gate.test
 *
 * When the question is asked, when another screen task of the theme waits, and
 * when the wait ends (task 2061).
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fakePrisma,
  installMocks,
  resetState,
  state,
  uiTask,
} from './visual-direction.test-helpers';

// NOTE: Imported before the mocks so these stay the real reader.
const { projectDocExists } = await import('./visual-direction-presence');
installMocks();
const { runVisualDirectionGate } = await import('./visual-direction-gate');
const { isParkedItemStillHeld } = await import('../auto-run/parallel/parked-item');
const { buildParkResult, parseParkResult } = await import('../auto-run/parallel/parked-mark');

const snapshot = (id = 10) => ({
  ...state.tasks.find((t) => t.id === id)!,
  theme: { workingDirectory: '/proj', defaultBranch: 'develop' },
});
const gate = (id = 10) => runVisualDirectionGate(snapshot(id));
const questionRows = () =>
  state.transitions.filter((t) => t.metadata.includes('"state":"generating"'));

beforeEach(() => {
  resetState();
  state.tasks.push(uiTask(10), uiTask(11));
});

describe('runVisualDirectionGate', () => {
  it('asks and stops the first screen task', async () => {
    expect(await gate()).toEqual({ kind: 'asked' });
    expect(state.tasks[0].workflowStatus).toBe('awaiting_question');
    expect(state.tasks[1].workflowStatus).toBe('draft');
    expect(JSON.parse(state.transitions[0].metadata).previousStatus).toBe('draft');
    expect(state.questions.get(10)).toContain('json:screen-mocks');
  });

  it('treats a null workflowStatus as draft', async () => {
    state.tasks[0].workflowStatus = null;
    expect(await gate()).toEqual({ kind: 'asked' });
  });

  it('the second screen task of a theme is held', async () => {
    const [a, b] = await Promise.all([gate(10), gate(11)]);
    expect([a.kind, b.kind].sort()).toEqual(['asked', 'held']);
    expect(questionRows()).toHaveLength(1);
  });

  it('an existing visual.md suppresses the question', async () => {
    state.docs['design/visual.md'] = '';
    expect(await gate()).toEqual({ kind: 'proceed' });
    expect(state.transitions).toHaveLength(0);
  });

  it('a recorded choice in the theme suppresses the question', async () => {
    state.transitions.push({
      id: 1,
      taskId: 11,
      fromStatus: 'awaiting_question',
      toStatus: 'draft',
      actor: 'user',
      cause: 'visual_direction_chosen',
      metadata: '{}',
    });
    expect(await gate()).toEqual({ kind: 'proceed' });
  });

  it('a started screen task of the theme suppresses the question', async () => {
    for (const over of [{ status: 'done' }, { workflowStatus: 'in_progress' }]) {
      state.tasks[1] = uiTask(11, over);
      expect(await gate()).toEqual({ kind: 'proceed' });
    }
    state.tasks[1] = uiTask(11);
    state.research.push(11);
    expect(await gate()).toEqual({ kind: 'proceed' });
  });

  it('a started non-screen task or another theme does not count', async () => {
    state.tasks.push(uiTask(12, { title: 'API', status: 'done' }));
    state.tasks.push(uiTask(13, { themeId: 6, status: 'done' }));
    expect(await gate()).toEqual({ kind: 'asked' });
  });

  it('only the exact UI prefix triggers', async () => {
    for (const title of ['[ui] 画面', '［ＵＩ］ 画面', 'API [UI]']) {
      state.tasks[0].title = title;
      expect(await gate()).toEqual({ kind: 'proceed' });
    }
  });

  it('does not ask without a theme or for rapitas itself', async () => {
    state.tasks[0].themeId = null;
    expect(await gate()).toEqual({ kind: 'proceed' });
    state.tasks[0].themeId = 5;
    state.rapitas = true;
    expect(await gate()).toEqual({ kind: 'proceed' });
    expect(state.transitions).toHaveLength(0);
  });

  it('a failed read holds the task', async () => {
    const task = snapshot();
    state.failRead = true;
    expect(await runVisualDirectionGate(task)).toEqual({ kind: 'unreadable' });
    expect(state.transitions).toHaveLength(0);
  });

  it('holds the task when an existing visual.md cannot be read', async () => {
    state.statError = true;
    expect(await gate()).toEqual({ kind: 'unreadable' });
    expect(state.tasks[0].workflowStatus).toBe('draft');
    expect(state.transitions).toHaveLength(0);
  });

  it('adds no row when the task changed under it', async () => {
    const task = snapshot();
    state.tasks[0].workflowStatus = 'research_done';
    state.tasks[0].title = 'changed';
    expect(await runVisualDirectionGate(task)).toEqual({ kind: 'unreadable' });
    expect(state.transitions).toHaveLength(0);
  });
});

describe('projectDocExists', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
    });
  const denied = async () => {
    throw Object.assign(new Error('denied'), { code: 'EACCES' });
  };

  it('tells a missing document from one it cannot read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'visual-presence-'));
    try {
      expect(await projectDocExists(dir, 'design/visual.md')).toBe(false);
      await expect(projectDocExists(dir, 'design/visual.md', null, denied)).rejects.toThrow();
      mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'design', 'visual.md'), '');
      expect(await projectDocExists(dir, 'design/visual.md')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('finds a document that is only on the authoritative branch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'visual-presence-'));
    try {
      git(dir, 'init', '--quiet');
      mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'design', 'visual.md'), 'x');
      git(dir, 'add', '.');
      git(dir, 'commit', '--quiet', '-m', 'docs');
      git(dir, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
      rmSync(join(dir, 'docs'), { recursive: true });
      expect(await projectDocExists(dir, 'design/visual.md', 'develop')).toBe(true);
      expect(await projectDocExists(dir, 'design/other.md', 'develop')).toBe(false);
      expect(await projectDocExists(dir, 'design/visual.md', 'no-such-branch')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cannot judge a working directory that is not there', async () => {
    const gone = join(tmpdir(), 'visual-presence-gone', 'x');
    await expect(projectDocExists(gone, 'design/visual.md', 'develop')).rejects.toThrow();
  });
});

describe('visual_direction park', () => {
  const item = () => {
    const result = buildParkResult({
      kind: 'visual_direction',
      peerTaskIds: [10],
      peerPrNumbers: [],
      files: [],
      since: new Date().toISOString(),
      until: null,
      reason: 'r',
    });
    return { id: 1, taskId: 11, themeId: 5, result, mark: parseParkResult(result)! };
  };
  const held = () => isParkedItemStillHeld(fakePrisma as never, item());

  it('waits only while the asking task still waits for the answer', async () => {
    await gate(10);
    expect(await held()).toBe(true);
    state.tasks[0].workflowStatus = 'draft';
    expect(await held()).toBe(false);
  });

  it('ends when the asking task was cancelled, and keeps waiting when unreadable', async () => {
    await gate(10);
    state.failRead = true;
    expect(await held()).toBe(true);
    state.failRead = false;
    state.tasks[0].status = 'cancelled';
    expect(await held()).toBe(false);
  });
});
