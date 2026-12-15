/**
 * Verification Code Identity
 *
 * Hashes the code that decides a verification verdict: the import closure of
 * the verifier, the verification job modules and the backend lockfile. A hand
 * written directory list would miss the helpers they load from elsewhere.
 * Not responsible for the task's worktree (that is the fingerprint's job).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';

const BACKEND_ROOT = resolve(import.meta.dir, '..', '..');
const CODE_LOADERS: Record<string, 'ts' | 'tsx' | 'js'> = {
  '.ts': 'ts',
  '.cts': 'ts',
  '.mts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.cjs': 'js',
  '.mjs': 'js',
};
/** Files loaded by path rather than imported (workers, preloads). */
const SIBLING_REFERENCE = /import\.meta\.dir,\s*['"]([^'"]+)['"]\s*\)/g;

/** The identity of a set of sources, frozen when it was created. */
export interface CodeIdentity {
  /** Every file that was hashed; empty when the sources could not be read. */
  files: string[];
  /**
   * The identity, or null once the files on disk differ from the loaded ones.
   * Unreadable sources give a per-process value, so nothing outlives a restart.
   */
  current(): string | null;
}

function hashFiles(files: string[]): string {
  const hash = createHash('sha256');
  for (const file of files) {
    const content = readFileSync(file);
    hash.update(`${content.length}\0`);
    hash.update(content);
  }
  return hash.digest('hex');
}

/** Paths this source loads by relative reference. Throws when one cannot be found. */
function referencesOf(file: string): string[] {
  const loader = CODE_LOADERS[extname(file)];
  if (!loader) return [];
  const source = readFileSync(file, 'utf8');
  const found = new Bun.Transpiler({ loader })
    // Bun.Transpiler rejects the `#!` line our CLI scripts start with.
    .scanImports(source.replace(/^#!.*/, ''))
    .map((i) => i.path)
    .filter((path) => path.startsWith('.') && !/(^|\/)(node_modules|generated)(\/|$)/.test(path))
    .map((path) => Bun.resolveSync(path, dirname(file)));
  for (const match of source.matchAll(SIBLING_REFERENCE)) {
    const path = resolve(dirname(file), match[1]!);
    if (existsSync(path) && statSync(path).isFile()) found.push(path);
    else if (CODE_LOADERS[extname(path)]) throw new Error(`Referenced file is missing: ${path}`);
  }
  return found.filter((path) => !/[\\/](node_modules|generated)[\\/]/.test(path));
}

/**
 * Capture the identity of the import closure of `roots` plus `extra` files.
 *
 * @param roots - Entry sources to follow / 起点のソース
 * @param extra - Files hashed as they are / そのまま含めるファイル
 * @returns The identity as of now / 現時点の識別子
 */
export function createCodeIdentity(roots: string[], extra: string[]): CodeIdentity {
  try {
    const seen = new Set<string>();
    const queue = roots.map((root) => resolve(root));
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(...referencesOf(file));
    }
    const files = [...new Set([...seen, ...extra.map((path) => resolve(path))])].sort();
    const loaded = hashFiles(files);
    return {
      files,
      current() {
        try {
          return hashFiles(files) === loaded ? loaded : null;
        } catch {
          return null;
        }
      },
    };
  } catch {
    // Packaged builds ship no readable sources.
    const perProcess = `process:${randomUUID()}`;
    return { files: [], current: () => perProcess };
  }
}

function verificationRoots(): string[] {
  const workflow = join(BACKEND_ROOT, 'services', 'workflow');
  let jobModules: string[] = [];
  try {
    jobModules = readdirSync(workflow)
      .filter((n) => n.startsWith('verification-') && n.endsWith('.ts') && !n.includes('.test.'))
      .map((n) => join(workflow, n));
  } catch {
    // The missing verifier entry below already selects the per-process fallback.
  }
  return [
    join(BACKEND_ROOT, 'services', 'agents', 'verification', 'automated-verifier.ts'),
    ...jobModules,
  ];
}

// NOTE: Taken synchronously at module load, so it describes the code this
// process loaded, not what a later pull put on disk.
export const verificationCodeIdentity = createCodeIdentity(verificationRoots(), [
  join(BACKEND_ROOT, 'bun.lock'),
]);
