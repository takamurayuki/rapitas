/**
 * kill-command-audit.test
 *
 * Task 1575: agent commands that can kill a process are written to the kill
 * audit in full (no 500/160/200-char cut) with the target PID's name and
 * birth when resolvable, and `unresolved` with a reason when not. All side
 * effects are injected.
 */
import { describe, expect, test } from 'bun:test';
import {
  auditAgentCommand,
  detectKillCommand,
  parseKillTargets,
  type KillCommandAuditDeps,
} from './kill-command-audit';
import type { KillAuditEntry } from '../../../../scripts/process-kill/verified-kill.cjs';

const B = '639314744743638690';

function harness(
  cached: KillCommandAuditDeps['cachedSnapshot'] extends () => infer R ? R : never,
  fresh: Array<{ pid: number; ppid: number; birth: string; exe: string; cmd: string }> = [],
) {
  const lines: KillAuditEntry[] = [];
  const deps: KillCommandAuditDeps = {
    cachedSnapshot: () => cached,
    freshTable: async () => ({ rows: fresh, portOwners: [] }),
    audit: (e) => lines.push(e),
    now: () => Date.parse('2026-11-27T20:57:58Z'),
  };
  return { deps, lines };
}

describe('detectKillCommand', () => {
  test.each([
    'taskkill /F /T /PID 1234',
    'powershell -Command "Stop-Process -Id 5 -Force"',
    'kill -9 4242',
    'pkill -f vite',
    'killall node',
    '$p.Kill()',
    'node -e "process.kill(77)"',
  ])('detects %s', (cmd) => {
    expect(detectKillCommand(cmd)).toBe(true);
  });

  test.each(['cat skill.md', 'npm run lint', 'echo killer-feature'])('ignores %s', (cmd) => {
    expect(detectKillCommand(cmd)).toBe(false);
  });
});

describe('parseKillTargets', () => {
  test('reads PIDs and image names from the common shapes', () => {
    expect(parseKillTargets('taskkill /F /T /PID 1234 /PID 99').pids).toEqual([1234, 99]);
    expect(parseKillTargets('Stop-Process -Id 5,6 -Force').pids).toEqual([5, 6]);
    expect(parseKillTargets('kill -9 4242 %1').pids).toEqual([4242]);
    expect(parseKillTargets('taskkill /F /IM bun.exe').names).toEqual(['bun.exe']);
    expect(parseKillTargets('Stop-Process -Name node -Force').names).toEqual(['node']);
    expect(parseKillTargets('Get-Process node | Stop-Process').pids).toEqual([]);
  });
});

describe('auditAgentCommand', () => {
  test('writes the full command (over 500 chars) with the cached PID name and birth', async () => {
    const long = `taskkill /F /T /PID 4242 ${'x'.repeat(600)}`;
    const { deps, lines } = harness([{ pid: 4242, ppid: 1, cmd: 'bun', birth: B, exe: 'bun.exe' }]);
    await auditAgentCommand(long, { agent: 'codex', taskId: 1568 }, deps);
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe('agent-command');
    expect(lines[0].source).toBe('agent:codex');
    expect(lines[0].command).toBe(long);
    expect(lines[0].reason).toBe('task 1568');
    expect(lines[0].targets).toEqual([
      { spec: 'cache', pid: 4242, name: 'bun.exe', birth: B, result: 'observed' },
    ]);
  });

  test('a command aimed at the backend or explorer is recorded as refused (never killed)', async () => {
    const { deps, lines } = harness([
      { pid: process.pid, ppid: 1, cmd: 'bun server-entry.ts', birth: B, exe: 'bun.exe' },
      { pid: 8800, ppid: 1, cmd: 'explorer', birth: B, exe: 'explorer.exe' },
    ]);
    await auditAgentCommand(
      `taskkill /F /T /PID ${process.pid} /PID 8800`,
      { agent: 'claude' },
      deps,
    );
    expect(lines[0].targets.map((t) => [t.pid, t.result, t.why])).toEqual([
      [process.pid, 'refused', 'protected-backend'],
      [8800, 'refused', 'protected-name'],
    ]);
  });

  test('keeps a multi-line command whole', async () => {
    const cmd = 'cd x\nkill 15\necho done';
    const { deps, lines } = harness([{ pid: 15, ppid: 1, cmd: 'node', birth: B, exe: 'node' }]);
    await auditAgentCommand(cmd, { agent: 'claude' }, deps);
    expect(lines[0].command).toBe(cmd);
  });

  test('a PID missing from the cache is resolved by a fresh snapshot on a second line', async () => {
    const { deps, lines } = harness(
      [],
      [{ pid: 777, ppid: 1, birth: B, exe: 'explorer.exe', cmd: 'explorer' }],
    );
    await auditAgentCommand('Stop-Process -Id 777 -Force', { agent: 'gemini' }, deps);
    expect(lines).toHaveLength(2);
    expect(lines[0].targets).toEqual([
      { spec: 'pid', pid: 777, result: 'unresolved', why: 'not-in-cache' },
    ]);
    expect(lines[1].targets).toEqual([
      // explorer.exe is a protected target, so the attempt is flagged as refused.
      {
        spec: 'after',
        pid: 777,
        name: 'explorer.exe',
        birth: B,
        result: 'refused',
        why: 'protected-name',
      },
    ]);
  });

  test('a target gone before the lookup is recorded as unresolved, not dropped', async () => {
    const { deps, lines } = harness(null, []);
    const command = `echo ${'x'.repeat(600)}\nkill -9 31337`;
    await auditAgentCommand(command, { agent: 'claude' }, deps);
    expect(lines[0].targets[0].why).toBe('no-recent-snapshot');
    expect(lines[1].targets).toEqual([
      { spec: 'pid', pid: 31337, result: 'unresolved', why: 'gone' },
    ]);
    expect(lines.map((line) => line.command)).toEqual([command, command]);
  });

  test('/IM records every same-named process as a candidate', async () => {
    const { deps, lines } = harness([
      { pid: 1, ppid: 0, cmd: 'bun a', birth: B, exe: 'bun.exe' },
      { pid: 2, ppid: 0, cmd: 'bun b', birth: B, exe: 'bun.exe' },
      { pid: 3, ppid: 0, cmd: 'node', birth: B, exe: 'node.exe' },
    ]);
    await auditAgentCommand('taskkill /F /IM bun.exe', { agent: 'codex' }, deps);
    expect(lines[0].targets.map((t) => t.pid)).toEqual([1, 2]);
  });

  test('a pipeline with no PID is recorded with the reason', async () => {
    const { deps, lines } = harness([]);
    const command = `echo ${'x'.repeat(600)}\nGet-Process | Stop-Process`;
    await auditAgentCommand(command, { agent: 'claude' }, deps);
    expect(lines[0].targets).toEqual([{ spec: 'command', result: 'unresolved', why: 'piped' }]);
    expect(lines[0].command).toBe(command);
  });

  test('a non-kill command writes nothing', () => {
    const { deps, lines } = harness([]);
    expect(auditAgentCommand('bun test --isolate x.test.ts', { agent: 'claude' }, deps)).toBeNull();
    expect(lines).toHaveLength(0);
  });

  test('synchronous cache and table errors still leave the full command and reason', async () => {
    const { deps, lines } = harness(null);
    deps.cachedSnapshot = () => {
      throw new Error('cache unavailable');
    };
    deps.freshTable = () => {
      throw new Error('table unavailable');
    };
    const command = `echo ${'x'.repeat(600)}\nStop-Process -Id 777`;
    await auditAgentCommand(command, { agent: 'codex' }, deps);
    expect(lines.map((line) => line.command)).toEqual([command, command]);
    expect(lines[0].targets[0]).toMatchObject({ result: 'unresolved', why: 'cache-unavailable' });
    expect(lines[1].targets[0]).toMatchObject({
      result: 'unresolved',
      why: expect.stringContaining('table-unavailable'),
    });
  });

  test('a synchronous writer failure settles without interrupting the command event', async () => {
    const { deps } = harness([]);
    deps.audit = () => {
      throw new Error('audit disk unavailable');
    };
    await expect(auditAgentCommand('kill 77', { agent: 'codex' }, deps)).resolves.toBeUndefined();
  });
});
