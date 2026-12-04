import { expect, test } from 'bun:test';
import {
  describeStartOwnershipLoss,
  extendOwnedRuntimeTree,
  inspectOwnedRuntimeTree,
  type RuntimeProcessIdentity,
} from './runtime-process-identity';

const root: RuntimeProcessIdentity = {
  pid: 100,
  parentPid: 1,
  birth: '1000',
  exe: 'node.exe',
  command: 'owned shell',
};
const child: RuntimeProcessIdentity = {
  pid: 101,
  parentPid: 100,
  birth: '1001',
  exe: 'node.exe',
  command: 'owned server',
};

test('a reused root cannot authorize its new children', () => {
  const reused = { ...root, birth: '2000' };
  expect(extendOwnedRuntimeTree([root], [reused, child])).toEqual([root]);
  // The reused number proves the recorded root exited; its new holder is
  // never a target.
  expect(inspectOwnedRuntimeTree([root], [reused], new Set())).toEqual({ safe: true, alive: [] });
});

// 2026-11-21 (task 1521): dev-all started short-lived helpers whose PIDs
// Windows handed to other processes. A reused helper PID made the stop give up
// on the whole tree, so the real dev-all kept running and holding its lock,
// and the worktree stayed quarantined.
test('a reused child counts as exited and does not block stopping the rest', () => {
  expect(
    inspectOwnedRuntimeTree([root, child], [root, { ...child, birth: '2001' }], new Set()),
  ).toEqual({ safe: true, alive: [root] });
});

test('captured orphans can extend their own live lineage after root exit', () => {
  const grandchild = { pid: 102, parentPid: 101, birth: '1002', exe: 'bun.exe', command: 'worker' };
  const owned = extendOwnedRuntimeTree([root, child], [child, grandchild]);
  expect(owned).toEqual([root, child, grandchild]);
  expect(inspectOwnedRuntimeTree(owned, [child, grandchild], new Set()).alive).toEqual([
    child,
    grandchild,
  ]);
});

test('snapshot failure differs from verified absence; protected child blocks all targets', () => {
  expect(inspectOwnedRuntimeTree([root], null, new Set()).safe).toBe(false);
  expect(inspectOwnedRuntimeTree([root], [], new Set())).toEqual({ safe: true, alive: [] });
  expect(inspectOwnedRuntimeTree([root, child], [root, child], new Set([child.pid])).safe).toBe(
    false,
  );
});

test('same-workdir unrelated process is never adopted without lineage', () => {
  const external = { pid: 200, parentPid: 1, birth: '1003', command: 'owned server same-workdir' };
  expect(extendOwnedRuntimeTree([root], [root, external])).toEqual([root]);
});

test.skipIf(process.platform !== 'win32')(
  'Windows roots require an observed executable name',
  () => {
    expect(extendOwnedRuntimeTree([{ ...root, exe: undefined }], [root, child])).toEqual([
      { ...root, exe: undefined },
    ]);
    expect(extendOwnedRuntimeTree([root], [{ ...root, exe: 'notepad.exe' }, child])).toEqual([
      root,
    ]);
    expect(extendOwnedRuntimeTree([root], [{ ...root, exe: 'NODE' }, child])).toEqual([
      root,
      child,
    ]);
  },
);

test('a stale parent id on an older process does not establish ownership', () => {
  expect(extendOwnedRuntimeTree([root], [root, { ...child, birth: '999' }])).toEqual([root]);
});

test('start ownership loss message names the branch that fired', () => {
  const prefix = 'Server ownership changed during start';
  expect(describeStartOwnershipLoss({ safe: false, alive: [], reason: 'identity-mismatch' })).toBe(
    `${prefix}: identity-mismatch`,
  );
  expect(describeStartOwnershipLoss({ safe: false, alive: [], reason: 'protected-process' })).toBe(
    `${prefix}: protected-process`,
  );
  expect(describeStartOwnershipLoss({ safe: false, alive: [] })).toBe(`${prefix}: unknown`);
  expect(describeStartOwnershipLoss({ safe: true, alive: [] })).toBe(
    `${prefix}: all tracked processes exited`,
  );
});

test('a reused PID is forgotten for tracking without adopting the new holder', async () => {
  const { forgetReusedIdentities } = await import('./runtime-process-identity');
  const stranger = { ...child, birth: '2001', command: 'someone else' };
  const kept = forgetReusedIdentities([root, child], [root, stranger]);
  expect(kept).toEqual([root]);
  expect(inspectOwnedRuntimeTree(kept, [root, stranger], new Set())).toEqual({
    safe: true,
    alive: [root],
  });
  // An exited process (absent, not reused) stays recorded.
  expect(forgetReusedIdentities([root, child], [root])).toEqual([root, child]);
});
