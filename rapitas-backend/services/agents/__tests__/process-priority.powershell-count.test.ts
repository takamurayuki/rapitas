/**
 * process-priority.powershell-count.test
 *
 * Counts the powershell.exe launches the shared launcher makes to set priority
 * for a fixed command list that stands for one verification run (task 1577).
 * Nothing is really started: spawn, execFile and setPriority are fakes. The
 * spawn-time identity read (task 1575) is injected away: it is not a priority
 * launch. Run alone: this file mocks child_process process-wide.
 */
import { expect, mock, test } from 'bun:test';
import type { ChildProcess } from 'child_process';

const powershell: string[] = [];
let nextPid = 4000;

const fakeChild = (): ChildProcess => ({ pid: nextPid++, once: () => {} }) as never;

function fakeExecFile(file: string, ...rest: unknown[]): ChildProcess {
  if (file === 'powershell.exe') powershell.push(file);
  const done = rest.at(-1) as (err: null, stdout: string, stderr: string) => void;
  queueMicrotask(() => done(null, '', ''));
  return fakeChild();
}

mock.module('child_process', () => ({
  execFile: fakeExecFile,
  spawn: fakeChild,
  spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
}));

const { spawnLowPriority, execFileLowPriority } = await import('../process-priority');

const SHELL_COMMANDS = [
  'git rev-parse HEAD',
  'git status --porcelain',
  'git diff --name-only',
  'git log -1',
  'git merge-base HEAD origin/develop',
  'bunx tsc --noEmit',
  'bunx eslint "a.ts"',
  'bunx prettier --check "a.ts"',
  'bun test --isolate "a.test.ts"',
  'bun run lint',
];

const deps = {
  platform: 'win32' as const,
  spawn: fakeChild,
  setPriority: () => {},
  readIdentity: async () => null,
};

/** The fixed list: 10 shell commands, 1 direct execFile, 1 direct spawn. */
const LAUNCHES: Array<() => unknown> = [
  ...SHELL_COMMANDS.map(
    (command) => () => spawnLowPriority(command, [], { shell: true }, 'RAPITAS_VERIFY_QUIET', deps),
  ),
  () =>
    execFileLowPriority('node', ['check.cjs'], {}, 'RAPITAS_VERIFY_QUIET', {
      platform: 'win32',
      execFile: fakeExecFile as never,
      setPriority: () => {},
    } as never),
  () => spawnLowPriority('node', ['worker.cjs'], {}, 'RAPITAS_VERIFY_QUIET', deps),
];

const settle = () => new Promise((r) => setTimeout(r, 0));

test('固定の12起動で、優先度設定の powershell.exe は逐次でも同時でも0回', async () => {
  delete process.env.RAPITAS_VERIFY_QUIET;
  expect(LAUNCHES).toHaveLength(12);

  for (const launch of LAUNCHES) {
    await launch();
    await settle();
  }
  const sequential = powershell.length;

  powershell.length = 0;
  await Promise.all(LAUNCHES.map((launch) => launch()));
  await settle();
  const concurrent = powershell.length;

  console.log(`優先度設定の PowerShell 起動数: 逐次=${sequential} 同時=${concurrent}`);
  expect({ sequential, concurrent }).toEqual({ sequential: 0, concurrent: 0 });
});

// Counted apart from the fixed list so the before/after denominator stays the same.
test('start で包めない形状でも、優先度設定の powershell.exe は0回', async () => {
  powershell.length = 0;
  const shapes: Array<[string, true | string]> = [
    ['echo a\necho b', true],
    ['echo %PATH:~0,3%', true],
    ['ver >nul && ver', true],
    ['ver', 'cmd.exe'],
    ['a'.repeat(8200), true],
  ];
  for (const [command, shell] of shapes) {
    spawnLowPriority(command, [], { shell }, 'RAPITAS_VERIFY_QUIET', deps);
    await settle();
  }
  console.log(`例外形状 ${shapes.length} 件の優先度設定の PowerShell 起動数: ${powershell.length}`);
  expect(powershell).toHaveLength(0);
});
