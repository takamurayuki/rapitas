/**
 * identity-reader-wiring.test
 *
 * Task 1865: the preload (tests/setup.ts) lets a bun test process send spawned
 * children's identity reads to the persistent reader. Checks the wiring from
 * spawnLowPriority down to the reader; the rules themselves are covered by
 * scripts/process-kill/table/identity-reader.test.cjs.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as childProcess from 'child_process';
import { EventEmitter } from 'node:events';
import '../child-process-binding';
import { getSpawnIdentity, spawnLowPriority } from '../../process-priority';
import {
  bindChildProcess,
  enableByDefault,
  getReaderStats,
  isPersistentReaderEnabled,
  resetPersistentReader,
} from '../../../../../scripts/process-kill/table/persistent-reader.cjs';
import {
  allowIdentityReader,
  isIdentityReaderEnabled,
} from '../../../../../scripts/process-kill/table/reader-enablement.cjs';

const onWindows = process.platform === 'win32';

async function settled(child: childProcess.ChildProcess) {
  const until = Date.now() + 20_000;
  while (getSpawnIdentity(child)?.state === 'pending' && Date.now() < until) await Bun.sleep(20);
  return getSpawnIdentity(child);
}

// NOTE: These run first: the fake binding below replaces the preload's state.
describe('preload and binding (real child_process)', () => {
  test.skipIf(!onWindows)('preload の登録が結び付け先と一致する', () => {
    expect(isPersistentReaderEnabled()).toBe(false);
    expect(isIdentityReaderEnabled()).toBe(true);
  });

  test.skipIf(!onWindows)(
    'a real child gets its identity with the reader started',
    async () => {
      const child = spawnLowPriority(process.execPath, ['-e', 'process.stdin.resume()'], {
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      try {
        const record = await settled(child);
        expect(record?.state).toBe('ready');
        expect(record?.identity?.pid).toBe(child.pid!);
        expect(getReaderStats().spawns).toBe(1);
      } finally {
        child.stdin?.end();
      }
    },
    30_000,
  );
});

describe('from spawnLowPriority to the reader (fake child_process)', () => {
  afterAll(() => {
    resetPersistentReader();
    bindChildProcess(childProcess);
    enableByDefault();
    allowIdentityReader(childProcess);
  });

  test('spawnLowPriority の身元読み取りが常駐リーダーを通る', async () => {
    const calls = { reader: 0, oneShot: 0 };
    const row = { pid: 4242, ppid: 1, birth: 'from-reader', exe: 'x.exe', cmd: 'x' };
    const impl = {
      spawn: () => {
        calls.reader += 1;
        const stdout = new EventEmitter();
        const stdin = Object.assign(new EventEmitter(), {
          end: () => {},
          write: (text: string) => {
            const msg = JSON.parse(text.trim()) as { id?: number };
            if (msg.id === undefined) return true;
            const body = JSON.stringify({ rows: [row], portOwners: [], portOwnersKnown: false });
            setImmediate(() =>
              stdout.emit('data', JSON.stringify({ id: msg.id, ok: true, body }) + '\n'),
            );
            return true;
          },
        });
        return Object.assign(new EventEmitter(), { stdout, stdin, kill: () => true });
      },
      execFile: (_f: string, _a: string[], _o: object, cb: (e: Error) => void) => {
        calls.oneShot += 1;
        setImmediate(() => cb(new Error('one-shot must not run')));
        return {};
      },
    };
    resetPersistentReader();
    bindChildProcess(impl);
    enableByDefault();
    allowIdentityReader(impl, { platform: 'win32' });

    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
    }) as unknown as childProcess.ChildProcess;
    const child = spawnLowPriority('x', [], {}, 'RAPITAS_AGENT_QUIET', {
      spawn: (() => fakeChild) as unknown as typeof childProcess.spawn,
      setPriority: () => {},
      platform: 'linux',
    });
    try {
      const record = await settled(child);
      expect(record?.identity?.birth).toBe('from-reader');
      expect(calls).toEqual({ reader: 1, oneShot: 0 });
    } finally {
      child.emit('exit', 0, null);
    }
  });
});
