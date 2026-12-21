/**
 * workflow-worktree-setup テスト
 *
 * 実装役・検証役の起動前に走らせる作業場所の準備（setup-worktree）の場面 1〜4 と、
 * 失敗しても起動を止めないこと、対象外の役割・作業場所なしでは走らせないことを確かめる。
 */
import { describe, it, expect } from 'bun:test';
import path from 'node:path';
import { prepareWorktreeForAgent } from './workflow-worktree-setup';

type Call = { file: string; args: string[]; cwd: string; timeoutMs: number };

function harness(opts: { scriptExists?: boolean; fail?: 'exit' | 'throw' | 'timeout' } = {}) {
  const calls: Call[] = [];
  const runner = async (file: string, args: string[], o: { cwd: string; timeoutMs: number }) => {
    calls.push({ file, args, cwd: o.cwd, timeoutMs: o.timeoutMs });
    if (opts.fail === 'exit') return { ok: false as const };
    if (opts.fail === 'throw') throw new Error('spawn failed');
    if (opts.fail === 'timeout') return { ok: false as const, timedOut: true };
    return { ok: true as const };
  };
  return { calls, deps: { runner, scriptExists: () => opts.scriptExists ?? true } };
}

describe('prepareWorktreeForAgent', () => {
  it('runs setup once and reports ready', async () => {
    const h = harness();
    const r = await prepareWorktreeForAgent({ workdir: '/w', role: 'implementer' }, h.deps);
    expect(r).toEqual({ ready: true });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].cwd).toBe('/w');
  });

  it('does not throw when setup exits non-zero', async () => {
    const h = harness({ fail: 'exit' });
    const r = await prepareWorktreeForAgent({ workdir: '/w', role: 'verifier' }, h.deps);
    expect(r).toEqual({ ready: false });
    expect(h.calls).toHaveLength(1);
  });

  it('swallows runner exceptions', async () => {
    const h = harness({ fail: 'throw' });
    const r = await prepareWorktreeForAgent({ workdir: '/w', role: 'implementer' }, h.deps);
    expect(r).toEqual({ ready: false });
  });

  it('treats timeout as not ready', async () => {
    const h = harness({ fail: 'timeout' });
    const r = await prepareWorktreeForAgent({ workdir: '/w', role: 'verifier' }, h.deps);
    expect(r).toEqual({ ready: false });
    expect(h.calls[0].timeoutMs).toBe(120_000);
  });

  it('skips when script is absent', async () => {
    const h = harness({ scriptExists: false });
    const r = await prepareWorktreeForAgent({ workdir: '/other', role: 'implementer' }, h.deps);
    expect(r).toEqual({ ready: false });
    expect(h.calls).toHaveLength(0);
  });

  it('runs once without --check even when already set up', async () => {
    const h = harness();
    const r = await prepareWorktreeForAgent({ workdir: '/w', role: 'verifier' }, h.deps);
    expect(r.ready).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].args).not.toContain('--check');
  });

  it('does not run without a workdir', async () => {
    const h = harness();
    expect(await prepareWorktreeForAgent({ workdir: null, role: 'implementer' }, h.deps)).toEqual({
      ready: false,
    });
    expect(await prepareWorktreeForAgent({ workdir: '', role: 'implementer' }, h.deps)).toEqual({
      ready: false,
    });
    expect(h.calls).toHaveLength(0);
  });

  it('skips non implementer or verifier roles', async () => {
    const h = harness();
    for (const role of ['researcher', 'planner', 'reviewer'] as const) {
      expect(await prepareWorktreeForAgent({ workdir: '/w', role }, h.deps)).toEqual({
        ready: false,
      });
    }
    expect(h.calls).toHaveLength(0);
  });

  it('uses path join and no shell', async () => {
    const h = harness();
    await prepareWorktreeForAgent({ workdir: '/w', role: 'implementer' }, h.deps);
    expect(h.calls[0].file).toBe('node');
    expect(h.calls[0].args).toEqual([path.join('/w', 'scripts', 'setup-worktree.cjs')]);
  });

  it('never runs install commands', async () => {
    const h = harness();
    await prepareWorktreeForAgent({ workdir: '/w', role: 'implementer' }, h.deps);
    expect(h.calls.map((c) => [c.file, ...c.args].join(' ')).join('\n')).not.toMatch(
      /install|pnpm|npm|bun/,
    );
  });
});

describe('prepareWorktreeForAgent — auto_verifier', () => {
  it('runs setup once for auto_verifier', async () => {
    const h = harness();
    const r = await prepareWorktreeForAgent({ workdir: '/w', role: 'auto_verifier' }, h.deps);
    expect(r).toEqual({ ready: true });
    expect(h.calls).toHaveLength(1);
  });
});

describe('prepareWorktreeForAgent — 既定の実行役（実プロセス）', () => {
  it('runs the real script in the workdir once and skips a directory without it', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(path.join(tmpdir(), 'wt-setup-'));
    try {
      expect(await prepareWorktreeForAgent({ workdir: dir, role: 'implementer' })).toEqual({
        ready: false,
      });
      mkdirSync(path.join(dir, 'scripts'));
      writeFileSync(
        path.join(dir, 'scripts', 'setup-worktree.cjs'),
        "require('node:fs').writeFileSync('ran.txt', 'x');",
      );
      expect(await prepareWorktreeForAgent({ workdir: dir, role: 'verifier' })).toEqual({
        ready: true,
      });
      expect(existsSync(path.join(dir, 'ran.txt'))).toBe(true);
      writeFileSync(path.join(dir, 'scripts', 'setup-worktree.cjs'), 'process.exit(3);');
      expect(await prepareWorktreeForAgent({ workdir: dir, role: 'verifier' })).toEqual({
        ready: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
