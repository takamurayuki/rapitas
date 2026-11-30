/**
 * process-priority.identity.test
 *
 * Task 1575 (Q1, Q2): every child started through the shared spawn entry has
 * its exact identity (birth, exe) read once, right after spawn, while our
 * handle keeps the PID from being reused. A read that finishes after the
 * child exited is discarded. The spawn and the identity reader are fakes.
 */
import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'child_process';
import { getSpawnIdentity, spawnLowPriorityUntracked } from './process-priority';

function fakeChild(pid: number): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcess;
}

const BIRTH = '639000000000000010';

function start(child: ChildProcess, readIdentity: (pid: number) => Promise<unknown>) {
  return spawnLowPriorityUntracked('claude', ['--print'], {}, 'RAPITAS_AGENT_QUIET', {
    platform: 'linux',
    spawn: () => child,
    setPriority: () => {},
    queueWindowsPriority: () => {},
    readIdentity: readIdentity as (pid: number) => Promise<{ birth: string; exe?: string } | null>,
  });
}

describe('spawn-time identity (task 1575)', () => {
  test('the identity is read exactly once, with the child pid, and kept', async () => {
    const reads: number[] = [];
    const child = start(fakeChild(6100), async (pid) => {
      reads.push(pid);
      return { pid, birth: BIRTH, exe: 'claude.exe' };
    });
    expect(reads).toEqual([6100]);
    await Promise.resolve();
    await Promise.resolve();
    expect(getSpawnIdentity(child)).toEqual({
      state: 'ready',
      identity: { pid: 6100, birth: BIRTH, exe: 'claude.exe' },
      why: null,
    });
  });

  test('a read that finishes after the child exited is discarded (gone)', async () => {
    let release: (row: unknown) => void = () => {};
    const child = start(fakeChild(6200), () => new Promise((r) => (release = r)));
    expect(getSpawnIdentity(child)?.state).toBe('pending');
    Object.assign(child, { exitCode: 0 });
    child.emit('exit', 0);
    release({ pid: 6200, birth: BIRTH, exe: 'claude.exe' });
    await new Promise((r) => setTimeout(r, 0));
    expect(getSpawnIdentity(child)).toMatchObject({
      state: 'gone',
      identity: null,
      why: 'child-gone-before-read',
    });
  });

  test('a failed read leaves no identity', async () => {
    const child = start(fakeChild(6300), async () => {
      throw new Error('powershell timeout');
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(getSpawnIdentity(child)).toMatchObject({ state: 'failed', why: 'identity-read-failed' });
  });

  test('a child without a pid (spawn failure) is not recorded', () => {
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      exitCode: null,
      signalCode: null,
    }) as unknown as ChildProcess;
    let reads = 0;
    start(child, async () => {
      reads += 1;
      return null;
    });
    expect(reads).toBe(0);
    expect(getSpawnIdentity(child)).toBeNull();
  });
});
