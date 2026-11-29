/**
 * operate-proposal tests
 *
 * Adding a dependency, freeing a slot and stopping a task, as the proposal
 * the confirmation card shows. Nothing is changed from here.
 */
import { describe, expect, test } from 'bun:test';
import { proposeOperation } from './operate-proposal';
import { source, task } from './status-source.fixture';

describe('proposeOperation', () => {
  test('dependency: keeps the current prerequisites and lists what is added', async () => {
    const d = await proposeOperation(
      source({
        tasks: [task(1600), task(1588), task(5, { status: 'done' })],
        allPrerequisites: { 1600: [{ id: 5, title: 'タスク5', status: 'done' }] },
      }),
      { text: '1600 を 1588 に依存させて' },
    );
    expect(d).toMatchObject({ kind: 'dependency', taskId: 1600 });
    if (d.kind !== 'dependency') return;
    expect(d.current.map((c) => c.id)).toEqual([5]);
    expect(d.adding.map((c) => c.id)).toEqual([1588]);
    expect(d.missing).toEqual([]);
  });

  test('dependency: an id that does not exist is reported, not added', async () => {
    const d = await proposeOperation(source({ tasks: [task(1600)] }), {
      text: '1600 を 7777 に依存させて',
    });
    if (d.kind !== 'dependency') throw new Error(d.kind);
    expect(d.adding).toEqual([]);
    expect(d.missing).toEqual([7777]);
  });

  test('free-slot: names the hold and the queue item', async () => {
    const d = await proposeOperation(
      source({
        tasks: [task(1601, { haltReason: 'budget' })],
        queued: [1601],
      }),
      { text: '1601 の枠を空けて' },
    );
    expect(d).toMatchObject({ kind: 'free-slot', taskId: 1601, queued: true });
    if (d.kind === 'free-slot') {
      expect(d.holds.join('\n')).toContain('budget');
      expect(d.warning).toBeUndefined();
    }
  });

  test('free-slot: a task that is not held carries a warning', async () => {
    const d = await proposeOperation(source({ tasks: [task(1601)] }), {
      text: '1601 の枠を空けて',
    });
    expect(d).toMatchObject({ kind: 'free-slot', queued: false, warning: 'notHeld' });
  });

  test('stop: lists everything that will be lost, the theme halt when it holds a slot', async () => {
    const d = await proposeOperation(source({ tasks: [task(1600)] }), { text: '1600 を止めて' });
    expect(d.kind).toBe('stop');
    if (d.kind !== 'stop') return;
    expect(d.losses).toEqual([
      'uncommittedChanges',
      'worktree',
      'statusToTodo',
      'queueItems',
      'themeAutoRun',
    ]);
  });

  test('stop: a task holding no slot does not halt the theme', async () => {
    const d = await proposeOperation(source({ tasks: [task(42)] }), { text: '42 を止めて' });
    if (d.kind !== 'stop') throw new Error(d.kind);
    expect(d.losses).not.toContain('themeAutoRun');
  });

  test('no task id', async () => {
    const d = await proposeOperation(source(), { text: '止めて' });
    expect(d).toMatchObject({ kind: 'needsTask' });
  });

  test('unknown task', async () => {
    const d = await proposeOperation(source(), { text: '9999 を止めて' });
    expect(d).toMatchObject({ kind: 'notFound', taskId: 9999 });
  });
});
