/**
 * Verification Tool Versions
 *
 * Reads the versions of the executables a verification can start, as seen from
 * every project directory. Nothing is remembered between calls, so an updated
 * tool changes the answer. Not responsible for composing the environment id.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const VERSION_TIMEOUT_MS = 30_000;
/** package.json fields that make one launcher run a different version per directory. */
const PIN_FIELDS = ['packageManager', 'devEngines', 'volta'];
const PIN_FILES = ['.tool-versions', 'mise.toml', '.mise.toml'];

/** Process access; an object so tests can replace each way of reaching the host. */
export const toolHost = {
  which: (name: string): string | null => Bun.which(name),
  /** Through the shell — only for the launchers that need one. */
  run: async (command: string, cwd: string) => {
    const { runCmd } = await import('../agents/verification/verify-command-runner');
    return runCmd(command, cwd, { timeoutMs: VERSION_TIMEOUT_MS });
  },
  runDirect: async (file: string, args: string[], cwd: string) => {
    const { runArgv } = await import('../agents/verification/ci-only-checks/diff-added-lines');
    return runArgv(file, args, cwd, { timeoutMs: VERSION_TIMEOUT_MS });
  },
  /** Directories holding a package.json, worktree-relative ('' is the root). */
  listProjectDirs: async (worktreePath: string): Promise<string[]> => {
    const { runArgv } = await import('../agents/verification/ci-only-checks/diff-added-lines');
    const res = await runArgv(
      'git',
      [
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        'package.json',
        '*/package.json',
      ],
      worktreePath,
      { timeoutMs: VERSION_TIMEOUT_MS },
    );
    if (res.code !== 0 || res.failure) throw new Error(`git ls-files exited with ${res.code}`);
    const dirs = res.stdout
      .split('\0')
      .filter((path) => path && !path.split('/').includes('node_modules'))
      .map((path) => path.slice(0, Math.max(0, path.lastIndexOf('/'))));
    return [...new Set(['', ...dirs])].sort();
  },
};

const sha = (content: string): string => createHash('sha256').update(content).digest('hex');

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/** The nearest declaration of each version pin, looking upward as the launchers do. */
async function versionPins(directory: string): Promise<string> {
  const found = new Map<string, string>();
  const note = (name: string, value: string) => {
    if (!found.has(name)) found.set(name, value);
  };
  for (let at = resolve(directory); ; at = dirname(at)) {
    const manifest = await readOptional(join(at, 'package.json'));
    if (manifest !== null) {
      try {
        const fields = JSON.parse(manifest) as Record<string, unknown> | null;
        for (const field of PIN_FIELDS) {
          if (fields?.[field] !== undefined) note(field, JSON.stringify(fields[field]));
        }
      } catch {
        note('unparsed', sha(manifest));
      }
    }
    for (const name of PIN_FILES) {
      const content = await readOptional(join(at, name));
      if (content !== null) note(name, sha(content));
    }
    if (dirname(at) === at) break;
  }
  return JSON.stringify([...found].sort());
}

async function askVersion(path: string, tool: string, cwd: string): Promise<string> {
  const args = [tool === 'gitleaks' ? 'version' : '--version'];
  // Windows cannot start a .cmd/.bat without a shell; everything else skips it.
  const res = /\.(cmd|bat)$/i.test(path)
    ? await toolHost.run(`"${path}" ${args[0]}`, cwd)
    : await toolHost.runDirect(path, args, cwd);
  const version = res.stdout.trim();
  if (res.code !== 0 || res.failure || !version) {
    throw new Error(`${tool} version is unavailable (code ${res.code} ${res.failure ?? ''})`);
  }
  return version;
}

/**
 * Describe every tool a verification of this worktree can start.
 *
 * @param worktreePath - The task's worktree / worktreeパス
 * @param projectDirs - Project directories, worktree-relative / プロジェクトの場所
 * @returns One line per location and tool, then the backend's own runtime / 版の一覧
 * @throws {Error} When a present tool does not report its version / 版が取れない場合
 */
export async function readToolVersions(
  worktreePath: string,
  projectDirs: string[],
): Promise<string> {
  // NOTE: Lives for one call only. A process-wide cache (removed, task 1848)
  // kept the old version after an update and let a stale pass be reused. Within
  // one call, one executable with the same pins is started once.
  const asked = new Map<string, Promise<string>>();

  const line = async (
    location: string,
    tool: string,
    cwd: string,
    options: { required?: boolean; executable?: string } = {},
  ): Promise<string> => {
    const path = toolHost.which(options.executable ?? tool);
    if (!path) {
      if (options.required) throw new Error(`${tool} is not available at ${location}`);
      return `${location} ${tool}=absent`;
    }
    const pins = await versionPins(cwd);
    const key = JSON.stringify([path, pins]);
    let version = asked.get(key);
    if (!version) {
      version = askVersion(path, tool, cwd);
      asked.set(key, version);
    }
    return `${location} ${tool}=${await version} ${path} ${pins}`;
  };

  const lines = projectDirs.flatMap((dir) => {
    const cwd = join(worktreePath, dir);
    const location = `./${dir}`;
    return [
      line(location, 'node', cwd, { required: true }),
      ...['bun', 'pnpm', 'npm'].map((tool) => line(location, tool, cwd)),
      // Only where used: an unconfigured yarn launcher fails to answer.
      ...(existsSync(join(cwd, 'yarn.lock')) ? [line(location, 'yarn', cwd)] : []),
    ];
  });
  lines.push(
    line('./', 'git', worktreePath, { required: true }),
    line('./', 'gitleaks', worktreePath),
    // The browser check starts this one from the backend's own directory.
    line('runtime', 'node', process.cwd(), {
      required: true,
      executable: process.env.RAPITAS_NODE_BIN || 'node',
    }),
  );
  return [
    ...(await Promise.all(lines)),
    `backend=bun ${Bun.version}`,
    process.platform,
    release(),
    process.arch,
  ].join('\n');
}
