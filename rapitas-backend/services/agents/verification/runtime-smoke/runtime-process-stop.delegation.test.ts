/**
 * runtime-process-stop.delegation.test
 *
 * Task 1575: runtime-smoke's stop goes through the shared identity-verified
 * kill (same rule, same audit) instead of its own PowerShell Kill(). The kill
 * is injected, so no process is touched.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { terminateRuntimeIdentities } from './runtime-process-stop';
import type { KillReport, KillRequest } from '../../process-kill/verified-kill';
import { killVerified } from '../../process-kill/verified-kill';

const originalPlatform = process.platform;
const setPlatform = (value: string) =>
  Object.defineProperty(process, 'platform', { value, configurable: true });
beforeAll(() => setPlatform('win32'));
afterAll(() => setPlatform(originalPlatform));

const identity = {
  pid: 5150,
  parentPid: 1,
  birth: '639000000000000010',
  exe: 'node.exe',
  command: 'next dev',
};

function fakeKill(result: 'killed' | 'refused' | 'gone', requests: KillRequest[]) {
  return async (request: KillRequest): Promise<KillReport> => {
    requests.push(request);
    return {
      killed: result === 'killed' ? [identity.pid] : [],
      targets: [
        {
          spec: 'runtime',
          pid: identity.pid,
          name: 'node.exe',
          birth: identity.birth,
          result,
          ...(result === 'refused' ? { why: 'birth-mismatch' } : {}),
        },
      ],
    };
  };
}

describe('terminateRuntimeIdentities (task 1575)', () => {
  test('hands exact births to the verified kill with the backend port protected', async () => {
    const requests: KillRequest[] = [];
    await terminateRuntimeIdentities([identity], fakeKill('killed', requests));
    expect(requests).toHaveLength(1);
    expect(requests[0].source).toBe('runtime-smoke');
    // No backendPolicy means the default 'protect': the 3001 listener is never killed.
    expect(requests[0].backendPolicy).toBeUndefined();
    expect(requests[0].targets).toEqual([
      {
        pid: 5150,
        birth: identity.birth,
        exe: identity.exe,
        cmd: identity.command,
        spec: 'runtime',
      },
    ]);
  });

  test('a refused (reused) PID is an error, so the caller re-snapshots before claiming success', async () => {
    await expect(terminateRuntimeIdentities([identity], fakeKill('refused', []))).rejects.toThrow(
      /birth-mismatch/,
    );
  });

  test('a target that is already gone is not an error', async () => {
    await expect(terminateRuntimeIdentities([identity], fakeKill('gone', []))).resolves.toBe(
      undefined,
    );
  });

  test('invalid identities are rejected before anything is killed', async () => {
    const requests: KillRequest[] = [];
    await expect(
      terminateRuntimeIdentities([{ ...identity, birth: 'x' }], fakeKill('killed', requests)),
    ).rejects.toThrow('Invalid stop identity');
    expect(requests).toHaveLength(0);
  });

  test('PID 42521 reused within 0.5 seconds by a different executable is unresolved', async () => {
    const row = {
      pid: 42521,
      ppid: 1,
      birth: String(BigInt(identity.birth) + 5_000_000n),
      exe: 'notepad.exe',
      cmd: identity.command,
    };
    const executed: number[] = [];
    const warnings: string[] = [];
    await expect(
      terminateRuntimeIdentities([{ ...identity, pid: row.pid }], (request) =>
        killVerified(request, {
          readTable: async () => ({ rows: [row], portOwners: [] }),
          execute: async (targets) => {
            executed.push(...targets.map((target) => target.pid));
            return [];
          },
          warn: (warning) => warnings.push(warning),
          audit: (entry) =>
            expect(entry.targets[0]).toMatchObject({ result: 'unresolved', why: 'exe-mismatch' }),
        }),
      ),
    ).rejects.toThrow('exe-mismatch');
    expect(executed).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});
