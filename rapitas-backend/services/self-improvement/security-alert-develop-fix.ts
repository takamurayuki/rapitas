/**
 * security-alert-develop-fix
 *
 * Tells which Dependabot alerts are already fixed on origin/develop (GitHub
 * keeps them open until the release reaches the default branch) by reading the
 * lockfile there. Not responsible for filing rules or for fetching the ref.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../config/logger';
import type { SecurityAlert } from './security-alert-tasks';

const execFileAsync = promisify(execFile);
const log = createLogger('self-improvement:security-alert-develop-fix');

const GIT_TIMEOUT_MS = 30_000;
const FIX_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** Reads a repository-root-relative file as it is on origin/develop; throws when it cannot. */
export type ReadDevelopFile = (path: string) => Promise<string>;

function isSupported(manifestPath: string): boolean {
  const file = manifestPath.slice(manifestPath.lastIndexOf('/') + 1);
  return file === 'pnpm-lock.yaml' || file === 'bun.lock';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `<spec>` of every `<name>@<spec>` entry. */
function specsOf(entries: string[], name: string): string[] {
  return entries.filter((e) => e.startsWith(`${name}@`)).map((e) => e.slice(name.length + 1));
}

// NOTE: Both readers parse the whole file rather than matching lines, and return null for any
// unexpected shape: an entry that is skipped unnoticed would let an old version count as fixed.

/** Version specs of `name` in `packages` / `snapshots` of every document of a pnpm lockfile. */
function pnpmSpecs(text: string, name: string): string[] | null {
  const parsed: unknown = Bun.YAML.parse(text);
  const keys: string[] = [];
  for (const doc of Array.isArray(parsed) ? parsed : [parsed]) {
    // Other lockfile versions shape their keys differently and would be read only in part.
    if (!isRecord(doc) || !/^9(\.|$)/.test(String(doc.lockfileVersion))) return null;
    // `overrides` and `importers` are not read: they do not list what gets installed.
    for (const section of [doc.packages, doc.snapshots]) {
      if (section === undefined) continue;
      if (!isRecord(section)) return null;
      for (const key of Object.keys(section)) keys.push(key);
    }
  }
  // A peer suffix such as `(vite@1.0.0)` is not part of the version.
  return specsOf(keys, name).map((spec) => spec.split('(')[0]);
}

/** Version specs of `name` in every package entry of a bun.lock, nested keys included. */
function bunSpecs(text: string, name: string): string[] | null {
  // bun.lock has trailing commas; the first alternative keeps commas inside strings.
  const json = text.replace(
    /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g,
    (_match, str: string | undefined) => str ?? '',
  );
  const parsed: unknown = JSON.parse(json);
  if (!isRecord(parsed) || (parsed.lockfileVersion !== 0 && parsed.lockfileVersion !== 1)) {
    return null;
  }
  if (!isRecord(parsed.packages)) return null;
  const entries: string[] = [];
  for (const value of Object.values(parsed.packages)) {
    if (!Array.isArray(value) || typeof value[0] !== 'string') return null;
    entries.push(value[0]);
  }
  return specsOf(entries, name);
}

function isAtLeast(spec: string, fix: number[]): boolean {
  const m = VERSION_RE.exec(spec);
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const diff = Number(m[i + 1]) - fix[i];
    if (diff !== 0) return diff > 0;
  }
  // A prerelease of the fix version itself precedes the fix.
  return !m[4];
}

/**
 * Whether every installed version of the package is at or above the fix.
 * Anything that cannot be confirmed counts as not fixed, so it still gets filed.
 *
 * @param manifestPath - Lockfile path / ロックファイルのパス
 * @param text - Lockfile content / ロックファイルの内容
 * @param packageName - Exact package name / パッケージ名
 * @param fixVersion - First patched `X.Y.Z` / 直る版
 * @returns True only when confirmed fixed / 直っていると確かめられたときだけ true
 */
export function isFixedInLockfile(
  manifestPath: string,
  text: string,
  packageName: string,
  fixVersion: string,
): boolean {
  const fix = FIX_RE.exec(fixVersion);
  if (!fix || !isSupported(manifestPath)) return false;
  let specs: string[] | null;
  try {
    specs = manifestPath.endsWith('bun.lock')
      ? bunSpecs(text, packageName)
      : pnpmSpecs(text, packageName);
  } catch (err) {
    log.warn({ err, path: manifestPath }, 'Could not parse the lockfile; treating as open');
    return false;
  }
  const wanted = fix.slice(1).map(Number);
  // NOTE: The length check matters — `every` is true for an empty list.
  return specs !== null && specs.length > 0 && specs.every((spec) => isAtLeast(spec, wanted));
}

/**
 * Splits alerts into those still to fix and those already fixed on develop.
 * Each lockfile is read at most once per call.
 *
 * @param alerts - Open alerts / 開いている警告
 * @param readDevelopFile - Reader for origin/develop / develop の読み取り
 * @returns `pending` to file and `fixed` to skip / 起票対象と見送り対象
 */
export async function excludeFixedOnDevelop(
  alerts: SecurityAlert[],
  readDevelopFile: ReadDevelopFile,
): Promise<{ pending: SecurityAlert[]; fixed: SecurityAlert[] }> {
  const pending: SecurityAlert[] = [];
  const fixed: SecurityAlert[] = [];
  const texts = new Map<string, string | null>();
  for (const alert of alerts) {
    const { source, location: path, label, fixVersion } = alert;
    // Code scanning also runs on develop, so only Dependabot alerts lag behind it.
    if (source !== 'dependabot' || !fixVersion || !isSupported(path)) {
      pending.push(alert);
      continue;
    }
    let text = texts.get(path);
    if (text === undefined) {
      try {
        text = await readDevelopFile(path);
      } catch (err) {
        log.warn({ err, path }, 'Could not read the lockfile on origin/develop; treating as open');
        text = null;
      }
      texts.set(path, text);
    }
    const done = text !== null && isFixedInLockfile(path, text, label, fixVersion);
    (done ? fixed : pending).push(alert);
  }
  return { pending, fixed };
}

/**
 * Builds the develop reader on top of a git runner.
 *
 * @param runGit - Runs git with the given args and returns stdout / git 実行関数
 * @returns Reader of `origin/develop:<path>` (no fetch) / 読み取り関数
 */
export function createReadDevelopFile(
  runGit: (args: string[]) => Promise<string>,
): ReadDevelopFile {
  return (path) => runGit(['show', `origin/develop:${path}`]);
}

/** The real reader: local ref of the checkout the backend runs in, same repo gh reads. */
export const readDevelopFileFromGit: ReadDevelopFile = createReadDevelopFile(async (args) => {
  const { stdout } = await execFileAsync('git', args, {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
});
