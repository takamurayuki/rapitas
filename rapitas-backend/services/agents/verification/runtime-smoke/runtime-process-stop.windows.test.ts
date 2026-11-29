import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readRuntimeProcessSnapshot } from './runtime-process-snapshot';
import { stopRuntimeProcesses, terminateRuntimeIdentities } from './runtime-process-stop';
import { sameRuntimeProcess } from './runtime-process-identity';
import type { KillAuditEntry } from '../../../../../scripts/process-kill/verified-kill.cjs';

// Task 1575 (Q3): the stops below go through the shared kill; its audit goes to
// a temp dir so the test can check that each owned process was killed.
const auditDir = mkdtempSync(join(tmpdir(), 'runtime-stop-audit-'));
const previousAuditDir = process.env.RAPITAS_KILL_AUDIT_DIR;
beforeAll(() => {
  process.env.RAPITAS_KILL_AUDIT_DIR = auditDir;
});
afterAll(() => {
  if (previousAuditDir === undefined) delete process.env.RAPITAS_KILL_AUDIT_DIR;
  else process.env.RAPITAS_KILL_AUDIT_DIR = previousAuditDir;
  rmSync(auditDir, { recursive: true, force: true });
});

function auditedStops(): KillAuditEntry[] {
  return readdirSync(auditDir)
    .flatMap((f) => readFileSync(join(auditDir, f), 'utf8').trim().split(/\r?\n/))
    .filter(Boolean)
    .map((l) => JSON.parse(l) as KillAuditEntry)
    .filter((e) => e.source === 'runtime-smoke');
}

test.skipIf(process.platform !== 'win32')(
  'real Windows batch stops eight owned processes within the stop budget',
  async () => {
    const children = Array.from({ length: 8 }, () =>
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      }),
    );
    try {
      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve, reject) => {
              child.once('spawn', resolve);
              child.once('error', reject);
            }),
        ),
      );
      const snapshot = await readRuntimeProcessSnapshot();
      const pids = new Set(children.map((child) => child.pid));
      const identities = snapshot.processes.filter((row) => pids.has(row.pid));
      expect(identities).toHaveLength(8);
      for (const identity of identities) {
        expect(identity.birth).toMatch(/^\d+$/);
        expect(identity.exe).toBeTruthy();
        expect(identity.command).toBeTruthy();
      }
      const started = Date.now();
      const result = await stopRuntimeProcesses(identities, async () => {});
      const elapsed = Date.now() - started;
      console.info(
        `Windows eight-process stop: ${elapsed}ms, stopped=${result.stopped}, reason=${result.reason ?? 'none'}`,
      );
      expect(result.stopped).toBe(true);
      expect(elapsed).toBeLessThan(20_000);
      const after = await readRuntimeProcessSnapshot();
      for (const owned of identities) {
        const current = after.processes.find((row) => row.pid === owned.pid);
        if (!current) continue;
        expect(current.birth).toMatch(/^\d+$/);
        expect(current.exe).toBeTruthy();
        expect(current.command).toBeTruthy();
        expect(sameRuntimeProcess(owned, current)).toBe(false);
      }
      const audit = auditedStops().find((e) => e.targets.some((t) => t.pid === identities[0].pid))!;
      expect(audit.command).toContain('powershell.exe -NoProfile -NonInteractive -Command');
      expect(audit.command).toContain('$p.Kill()');
      expect(audit.command).toContain('ConvertTo-Json -InputObject $out');
      for (const owned of identities) {
        expect(audit.targets).toContainEqual(
          expect.objectContaining({
            pid: owned.pid,
            birth: owned.birth,
            name: owned.exe,
            result: 'killed',
          }),
        );
      }
    } finally {
      // These handles were created by this test; never signal unrelated PIDs.
      for (const child of children) if (child.exitCode === null) child.kill();
    }
  },
  45_000,
);

test.skipIf(process.platform !== 'win32')(
  'real Windows helper refuses a mismatched process identity',
  async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      const snapshot = await readRuntimeProcessSnapshot();
      const identity = snapshot.processes.find((row) => row.pid === child.pid)!;
      expect(identity).toBeDefined();
      expect(identity.exe).toBeTruthy();
      await expect(
        terminateRuntimeIdentities([{ ...identity, exe: 'different.exe' }]),
      ).rejects.toThrow('exe-mismatch');
      const after = await readRuntimeProcessSnapshot();
      expect(after.processes.some((row) => sameRuntimeProcess(identity, row))).toBe(true);
    } finally {
      child.kill();
    }
  },
  45_000,
);
