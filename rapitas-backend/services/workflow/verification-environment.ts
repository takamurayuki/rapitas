/**
 * Verification Environment
 *
 * Identifies everything outside the cache fingerprint that can change a
 * verdict: verification code, installed dependencies, tool versions, env
 * variables, diff base and database settings. A passing run is reused only
 * while this id is unchanged. Not responsible for the worktree's own content.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLogger } from '../../config/logger';
import { verificationCodeIdentity } from './verification-code-identity';
import { readToolVersions, toolHost } from './verification-tool-versions';

export { toolHost } from './verification-tool-versions';

const log = createLogger('services:workflow:verification-environment');

const ENV_PREFIXES = ['RAPITAS_VERIFY_', 'RAPITAS_SELFVERIFY_'];
const ENV_NAMES = [
  'RAPITAS_REQUIRE_TESTS',
  'RAPITAS_RUNTIME_VERIFY',
  'RAPITAS_TEST_TRIAGE',
  'RAPITAS_NODE_BIN',
  'NODE_ENV',
  'NODE_OPTIONS',
  'CI',
];

/** One part of the id; null or a throw means "cannot be identified". */
export type EnvironmentProbe = (
  taskId: number,
  worktreePath: string,
  /** Project directories, listed once per id and shared by the probes. */
  projects?: () => Promise<string[]>,
) => Promise<string | null>;

const sha = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex');

const isMissing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** `read()`, with `fallback` for a path that does not exist; other failures throw. */
async function orMissing<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (isMissing(err)) return fallback;
    throw err;
  }
}

const subdirectories = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .map((e) => e.name)
    .sort();

/** Content hash only — `.env` values must never reach a log or a record. */
const fileHash = (path: string): Promise<string> =>
  orMissing(async () => sha(await readFile(path)), 'none');

/** Every package under `modules`, including those nested inside unlinked ones. */
async function installedPackages(modules: string, parent = ''): Promise<string[]> {
  const entries = async (dir: string) =>
    (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name));
  const packages: Array<{ name: string; linked: boolean }> = [];
  for (const entry of await orMissing(() => entries(modules), [])) {
    const { name } = entry;
    if (name.startsWith('.')) continue;
    const linked = entry.isSymbolicLink();
    if (!name.startsWith('@')) packages.push({ name, linked });
    else {
      for (const sub of await entries(join(modules, name))) {
        packages.push({ name: `${name}/${sub.name}`, linked: linked || sub.isSymbolicLink() });
      }
    }
  }
  const found = await Promise.all(
    packages.map(async ({ name, linked }) => {
      const manifest = await orMissing(
        () => readFile(join(modules, name, 'package.json'), 'utf8'),
        '{}',
      );
      const own = `${parent}${name}@${(JSON.parse(manifest) as { version?: string }).version ?? 'none'}`;
      // NOTE: Links (pnpm, workspaces) are not followed: the pnpm lockfile covers
      // them, and following could loop.
      if (linked) return [own];
      const nested = join(modules, name, 'node_modules');
      return [own, ...(await installedPackages(nested, `${parent}${name}>`))];
    }),
  );
  return found.flat();
}

/** What a directory contributes, or null when it holds no dependency state. */
async function dependencyState(dir: string): Promise<unknown[] | null> {
  const generated = join(dir, 'generated');
  const schemas: Array<[string, string]> = [];
  for (const name of await orMissing(() => subdirectories(generated), [])) {
    const hash = await fileHash(join(generated, name, 'schema.prisma'));
    if (hash !== 'none') schemas.push([name, hash]);
  }
  const packages = await installedPackages(join(dir, 'node_modules'));
  const files = await Promise.all(
    [
      join('node_modules', '.pnpm', 'lock.yaml'),
      join('node_modules', '.package-lock.json'),
      '.env',
      '.env.local',
    ].map((path) => fileHash(join(dir, path))),
  );
  const empty = !packages.length && !schemas.length && files.every((hash) => hash === 'none');
  return empty ? null : [packages, schemas, files];
}

/** The collectors, cheapest first; an object so tests can replace each one. */
export const environmentProbes: Record<
  'dependencies' | 'code' | 'env' | 'settings' | 'base' | 'tools',
  EnvironmentProbe
> = {
  async dependencies(
    _taskId,
    worktreePath,
    projects = () => toolHost.listProjectDirs(worktreePath),
  ) {
    // Read first, so a missing worktree fails before anything is spawned.
    const children = (await subdirectories(worktreePath)).filter(
      (n) => !n.startsWith('.') && n !== 'node_modules',
    );
    const places = [...new Set(['', ...children, ...(await projects())])].sort();
    // NOTE: Places without state are left out: a run that creates an output
    // folder must not change the id.
    const states = await Promise.all(
      places.map(async (place) => {
        const state = await dependencyState(join(worktreePath, place));
        return state ? [place, state] : null;
      }),
    );
    return sha(JSON.stringify(states.filter(Boolean)));
  },

  async code() {
    return verificationCodeIdentity.current();
  },

  async env() {
    const names = Object.keys(process.env).filter(
      (n) => ENV_NAMES.includes(n) || ENV_PREFIXES.some((p) => n.startsWith(p)),
    );
    return JSON.stringify(names.sort().map((n) => [n, process.env[n]]));
  },

  async settings(taskId, worktreePath) {
    const { prisma } = await import('../../config');
    // NOTE: Read directly: resolveForbiddenChangeOverride and resolveRuntimeConfig
    // turn a failed read into a default, which would look like "unchanged".
    const [task, theme] = await Promise.all([
      prisma.task.findUnique({
        where: { id: taskId },
        select: {
          forbiddenChangeOverride: true,
          theme: { select: { runtimeConfigJson: true } },
        },
      }),
      prisma.theme.findFirst({
        where: { workingDirectory: worktreePath },
        select: { runtimeConfigJson: true },
      }),
    ]);
    if (!task) throw new Error('Task settings are unavailable');
    return JSON.stringify([
      task.forbiddenChangeOverride,
      task.theme?.runtimeConfigJson ?? null,
      theme?.runtimeConfigJson ?? null,
    ]);
  },

  async base(taskId, worktreePath) {
    const [{ resolvePreferredBaseBranch }, { diffBaseRef }] = await Promise.all([
      import('../task/task-resolver'),
      import('../agents/verification/verifier-changed-files'),
    ]);
    return diffBaseRef(worktreePath, await resolvePreferredBaseBranch(taskId));
  },

  async tools(_taskId, worktreePath, projects = () => toolHost.listProjectDirs(worktreePath)) {
    return readToolVersions(worktreePath, await projects());
  },
};

/** What an environment is made of: the overall id and one hash per component. */
export interface EnvironmentSnapshot {
  id: string;
  /** Component name to sha256 of its value; never the raw value (env holds secrets). */
  parts: Record<string, string>;
}

/**
 * Identify the environment a verification of this worktree would run in, and
 * which components it is made of.
 *
 * NOTE: `id` is built from exactly the same input as before the per-component
 * hashes existed, so every earlier pass stays reusable.
 *
 * @param taskId - Task being verified / 対象タスクID
 * @param worktreePath - The task's worktree / worktreeパス
 * @returns The id and per-component hashes, or null when any part cannot be identified / 識別子と要素別ハッシュ、取れなければ null
 */
export async function computeEnvironmentSnapshot(
  taskId: number,
  worktreePath: string,
): Promise<EnvironmentSnapshot | null> {
  const parts: Array<[string, string]> = [];
  const hashes: Record<string, string> = {};
  let listed: Promise<string[]> | undefined;
  const projects = () => (listed ??= toolHost.listProjectDirs(worktreePath));
  for (const [component, probe] of Object.entries(environmentProbes)) {
    try {
      const value = await probe(taskId, worktreePath, projects);
      if (value === null) {
        log.warn({ taskId, component }, '[verification-environment] component unidentified');
        return null;
      }
      parts.push([component, value]);
      hashes[component] = sha(value);
    } catch (err) {
      log.warn({ err, taskId, component }, '[verification-environment] component unavailable');
      return null;
    }
  }
  return { id: sha(JSON.stringify(parts)), parts: hashes };
}

/**
 * Identify the environment a verification of this worktree would run in.
 *
 * @param taskId - Task being verified / 対象タスクID
 * @param worktreePath - The task's worktree / worktreeパス
 * @returns A digest, or null when any part cannot be identified / 識別子、取れなければ null
 */
export async function computeEnvironmentId(
  taskId: number,
  worktreePath: string,
): Promise<string | null> {
  return (await computeEnvironmentSnapshot(taskId, worktreePath))?.id ?? null;
}
