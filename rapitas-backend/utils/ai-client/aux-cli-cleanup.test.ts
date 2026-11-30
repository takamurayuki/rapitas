import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { recordSpawnIdentity } from '../../../scripts/process-kill/verified-kill.cjs';
import type { ProcessIdentity } from '../../../scripts/process-kill/verified-kill.cjs';

// Pure lifecycle tests never address a real PID.
const capture = mock<
  (pid: number, dir?: string, root?: ProcessIdentity | null) => ProcessIdentity[]
>(() => []);
const stopTree = mock<(pid: number, opts: { rootIdentity?: ProcessIdentity | null }) => boolean>(
  () => false,
);
mock.module('../../services/agents/process-tree-kill', () => ({
  captureDescendants: capture,
}));
mock.module('../../services/agents/agent-process-tracker', () => ({
  killProcessTreeSafely: stopTree,
  registerProcess: () => {},
  unregisterProcess: () => {},
}));
const { createAuxCliCleanup, auxCliCleanup } = await import('./aux-cli-cleanup');

test('auxiliary cleanup uses the original child identity even when its PID is reused', async () => {
  const original = { pid: 2_147_483_500, ppid: 1, birth: '1000', exe: 'node.exe', cmd: 'old CLI' };
  const replacement = { ...original, birth: '1010', exe: 'other.exe', cmd: 'other agent' };
  const makeChild = () =>
    Object.assign(new EventEmitter(), { pid: original.pid, kill: mock(() => true) });
  const oldChild = makeChild();
  const newChild = makeChild();
  const originalIdentity = await recordSpawnIdentity(oldChild, { read: async () => original });
  expect(originalIdentity).toMatchObject({
    pid: original.pid,
    birth: original.birth,
    exe: original.exe,
  });
  auxCliCleanup.stop(oldChild);
  expect(capture).toHaveBeenLastCalledWith(original.pid, undefined, originalIdentity);
  expect(stopTree).toHaveBeenLastCalledWith(original.pid, {
    knownTargets: [],
    rootIdentity: originalIdentity,
  });

  oldChild.emit('exit', 0);
  await recordSpawnIdentity(newChild, { read: async () => replacement });
  auxCliCleanup.stop(oldChild);
  expect(capture).toHaveBeenLastCalledWith(original.pid, undefined, originalIdentity);
  expect(stopTree).toHaveBeenLastCalledWith(original.pid, {
    knownTargets: [],
    rootIdentity: originalIdentity,
  });
  expect(oldChild.kill).not.toHaveBeenCalled();
  newChild.emit('exit', 0);
});

test('keeps a surviving grandchild tracked and blocks the next request until it exits', () => {
  const live = new Set([101, 102]);
  const tracked = new Set<number>();
  const cleanup = createAuxCliCleanup({
    capture: () => [{ pid: 102, birth: '639000000000000020' }],
    kill: (pid, targets) => {
      expect(targets.map((t) => t.pid)).toEqual([102]);
      live.delete(pid);
    },
    alive: (pid) => live.has(pid),
    track: (pid) => {
      tracked.add(pid);
    },
    untrack: (pid) => {
      tracked.delete(pid);
    },
  });
  expect(cleanup.stop({ pid: 101, kill: mock(() => true) })).toBe(false);
  expect(tracked).toEqual(new Set([102]));
  expect(() => cleanup.assertReady()).toThrow('102');
  live.delete(102);
  expect(() => cleanup.assertReady()).not.toThrow();
  expect(tracked.size).toBe(0);
});

test('a failed kill retains every live target and does not authorize another call', () => {
  const cleanup = createAuxCliCleanup({
    capture: () => [{ pid: 202, birth: '639000000000000020' }],
    kill: () => {},
    alive: () => true,
    track: () => {},
    untrack: () => {
      throw new Error('must remain tracked');
    },
  });
  expect(cleanup.stop({ pid: 201, kill: mock(() => true) })).toBe(false);
  expect(() => cleanup.assertReady()).toThrow('cleanup pending');
});

test('successful tree termination releases the guard', () => {
  let live = true;
  const cleanup = createAuxCliCleanup({
    capture: () => [{ pid: 302, birth: '639000000000000020' }],
    kill: () => {
      live = false;
    },
    alive: () => live,
    track: () => {},
    untrack: () => {},
  });
  expect(cleanup.stop({ pid: 301, kill: mock(() => true) })).toBe(true);
  expect(() => cleanup.assertReady()).not.toThrow();
});

// Task 1575: descendants go into the PID files with their birth, so a later
// cleanup cannot kill a reused PID; an unidentified root is stopped through
// the child handle we hold.
test('descendants are tracked with their identity and an unrecorded root uses the handle', () => {
  const tracked: Array<[number, string | undefined]> = [];
  const signals: string[] = [];
  const cleanup = createAuxCliCleanup({
    capture: () => [{ pid: 402, birth: '639000000000000020', exe: 'node.exe' }],
    kill: () => {},
    alive: () => false,
    track: (pid, identity) => tracked.push([pid, identity?.birth]),
    untrack: () => {},
    rootIdentity: () => null,
  });
  cleanup.stop({ pid: 401, kill: (s?: string) => (signals.push(String(s)), true) } as never);
  expect(tracked).toEqual([
    [401, undefined],
    [402, '639000000000000020'],
  ]);
  expect(signals).toEqual(['SIGKILL']);
});
