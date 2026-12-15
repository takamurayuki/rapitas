/**
 * resolve-strategies real-git helpers
 *
 * Temp-repo builders shared by the resolve-strategies*.git.test.ts files.
 * Not responsible for any assertion.
 */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { StrategyGit } from './resolve-strategies';

const roots: string[] = [];
/** Remove every temp repo made by {@link fixture}; call from afterAll. */
export const cleanupRepos = (): void =>
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
/** Per-test timeout: real git is slow on Windows. */
export const T = 30_000;

export const block = (p: string, n = 20) =>
  Array.from({ length: n }, (_, i) => `export const ${p}_${i} = 0;`).join('\n') + '\n';
export const runGit: StrategyGit = async (args, cwd) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A temp repo on branch `work`, with refs/remotes/origin/develop for the base side. */
export function fixture(autocrlf = false) {
  const root = mkdtempSync(join(tmpdir(), 'resolve-strat-'));
  roots.push(root);
  const g = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  const write = (p: string, body: string) => {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), body);
  };
  const read = (p: string) => readFileSync(join(root, p), 'utf8');
  g('init', '-q', '-b', 'work');
  // Repo-local, so the resolver's git and the assertions agree whatever the host sets.
  g('config', 'core.autocrlf', String(autocrlf));
  const merge = (...extra: string[]) => {
    try {
      g(...extra, 'merge', 'origin/develop', '--no-edit');
    } catch {
      /* conflict expected */
    }
  };
  const base = (files: Record<string, string>) => {
    for (const [p, b] of Object.entries(files)) write(p, b);
    g('add', '-A');
    g('commit', '-q', '-m', 'base');
    g('checkout', '-q', '-b', 'up');
  };
  const upstream = (fn: () => void) => {
    fn();
    g('add', '-A');
    g('commit', '-q', '-m', 'upstream');
    g('update-ref', 'refs/remotes/origin/develop', 'HEAD');
    g('checkout', '-q', 'work');
  };
  const task = (fn: () => void) => {
    fn();
    g('add', '-A');
    g('commit', '-q', '-m', 'task');
  };
  const hasMergeHead = () => {
    try {
      g('rev-parse', '-q', '--verify', 'MERGE_HEAD');
      return true;
    } catch {
      return false;
    }
  };
  return { root, g, write, read, base, upstream, task, merge, hasMergeHead };
}

/** orig = a+b+c blocks; develop splits it into three parts (each < 50% similar, so no rename). */
export function splitRepo(
  opts: {
    dir?: string;
    orig?: string;
    name?: string;
    crlf?: boolean;
    partA?: string;
    autocrlf?: boolean;
  } = {},
) {
  const f = fixture(opts.autocrlf);
  const name = opts.name ?? 'svc/assistant_service.ts';
  const stem = name.replace(/\.ts$/, '');
  const dir = opts.dir ?? stem;
  const orig = opts.orig ?? block('a') + block('b') + block('c');
  const eol = (s: string) => (opts.crlf ? s.replace(/\n/g, '\r\n') : s);
  f.base({ [name]: eol(orig) });
  f.upstream(() => {
    f.g('rm', '-q', name);
    f.write(`${dir}/a.part.ts`, eol(opts.partA ?? block('a')));
    f.write(`${dir}/b.part.ts`, eol(block('b')));
    f.write(`${dir}/c.part.ts`, eol(block('c')));
  });
  return { ...f, name, dir, orig };
}
export const edit = (s: string, from: string, to: string) => s.replace(from, to);
export const a5 = ['export const a_5 = 0;', 'export const a_5 = 111;'] as const;
export const c15 = ['export const c_15 = 0;', 'export const c_15 = 222;'] as const;
