/**
 * check-catalog/dependency-checks
 *
 * The evidence a dependency-only change carries instead of a test run (task
 * 2097): `dependency-only` marks that only dependency declarations changed,
 * `dependency-versions` is the static version check, and
 * `dependency-no-named-tests` that the plan and criteria name no test. Not
 * responsible for accepting a claim (workflow/verify-claim.dependency-only.ts).
 *
 * NOTE: Anything that cannot be read withholds the mark, so the ordinary test
 * requirement stays. getAllChangedFiles only narrows: its failed git reads as
 * an empty list.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isShellSafePath } from '../shell-safe-path';
import {
  MAX_DETAIL_CHARS,
  type VerificationCheck,
  type VerificationCheckName,
} from '../verification-check-types';
import { runCmd } from '../verify-command-runner';
import { diffBaseRef } from '../verifier-changed-files';
import { checkVersions, type DirState } from './dependency-consistency';
import { DEPENDENCY_SECTIONS, isRecord, LOCK_KINDS } from './dependency-lockfiles';

type Runner = typeof runCmd;

const MANIFEST = 'package.json';
const WORKSPACE = 'pnpm-workspace.yaml';
const DEPENDENCY_FILES: readonly string[] = [MANIFEST, WORKSPACE, ...LOCK_KINDS];
const LIMITATION =
  '静的な確認のみ: integrity と推移依存の解決の正しさは CI の Frozen Install が確かめる';

const isDependencyFile = (file: string) => DEPENDENCY_FILES.includes(posix.basename(file));

/** NUL-separated git output as paths, or null when the command failed. */
async function paths(run: Runner, workdir: string, args: string): Promise<string[] | null> {
  const res = await run(`git ${args}`, workdir);
  return res.code === 0 ? res.stdout.split('\0').filter(Boolean) : null;
}

/** Every path the worktree, index or commits changed; null when any read failed. */
async function changedPaths(run: Runner, workdir: string, base: string): Promise<string[] | null> {
  const all = new Set<string>();
  for (const args of [
    `diff --no-renames --name-only -z ${base}`,
    `diff --cached --no-renames --name-only -z ${base}`,
    // Committed changes that the worktree and index cancel out.
    `diff --no-renames --name-only -z ${base} HEAD`,
    'ls-files -z --others --exclude-standard',
  ]) {
    const found = await paths(run, workdir, args);
    if (!found) return null;
    for (const file of found) all.add(file);
  }
  return [...all];
}

/** Keys whose order Node and TypeScript resolve by, so reordering them is a change. */
const ORDERED_KEYS = ['exports', 'imports', 'typesVersions'];

/** Whether two objects agree outside the named keys; key order alone is not a change. */
function sameRest(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const rest = (value: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k)));
  return (
    Bun.deepEquals(rest(before), rest(after), true) &&
    ORDERED_KEYS.every((k) => JSON.stringify(before[k]) === JSON.stringify(after[k]))
  );
}

/** Only dependency sections and overrides differ, and no direct dependency was removed. */
function dependencyEditOnly(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  const allowed = [...DEPENDENCY_SECTIONS, 'overrides', 'pnpm'];
  const pnpm = (m: Record<string, unknown>) => (isRecord(m.pnpm) ? m.pnpm : {});
  if (!sameRest(before, after, allowed)) return false;
  if (!sameRest(pnpm(before), pnpm(after), ['overrides'])) return false;
  const names = (m: Record<string, unknown>) =>
    DEPENDENCY_SECTIONS.flatMap((s) => Object.keys(isRecord(m[s]) ? m[s] : {}));
  const kept = new Set(names(after));
  // A removal is not a version bump: code may still import the package.
  return names(before).every((name) => kept.has(name));
}

interface Target {
  dir: string;
  locks: Array<(typeof LOCK_KINDS)[number]>;
}

/** The before/after inputs of one directory, or null when it is out of scope. */
async function readStates(
  run: Runner,
  workdir: string,
  base: string,
  changed: Set<string>,
  { dir, locks }: Target,
): Promise<Array<[Target['locks'][number], DirState, DirState]> | null> {
  const at = (name: string) => (dir === '.' ? name : `${dir}/${name}`);
  const both = async (name: string): Promise<[string, string] | null> => {
    const file = at(name);
    const now = readFileSync(join(workdir, file), 'utf8');
    if (!changed.has(file)) return [now, now];
    const old = await run(`git show "${base}:${file}"`, workdir);
    return old.code === 0 ? [old.stdout, now] : null;
  };
  const manifestText = await both(MANIFEST);
  if (!manifestText) return null;
  const [before, after] = manifestText.map((t) => JSON.parse(t) as unknown);
  if (!isRecord(before) || !isRecord(after) || !dependencyEditOnly(before, after)) return null;
  let overrides: Array<Record<string, unknown>> = [{}, {}];
  if (existsSync(join(workdir, at(WORKSPACE)))) {
    const text = await both(WORKSPACE);
    if (!text) return null;
    const [old, now] = text.map((t) => (Bun.YAML.parse(t) ?? {}) as unknown);
    if (!isRecord(old) || !isRecord(now)) return null;
    if (!sameRest(old, now, ['overrides'])) return null;
    overrides = [old, now].map((y) => (isRecord(y.overrides) ? y.overrides : {}));
  }
  const states: Array<[Target['locks'][number], DirState, DirState]> = [];
  for (const kind of locks) {
    const lock = await both(kind);
    if (!lock) return null;
    states.push([
      kind,
      { manifest: before, workspaceOverrides: overrides[0]!, lock: lock[0] },
      { manifest: after, workspaceOverrides: overrides[1]!, lock: lock[1] },
    ]);
  }
  return states;
}

/** The inputs of every changed directory, or null when the change is not dependency-only. */
async function collect(
  run: Runner,
  workdir: string,
  preferredBaseBranch: string | null | undefined,
) {
  const base = await diffBaseRef(workdir, preferredBaseBranch);
  // 'HEAD' means no fork point was found, so committed changes would be invisible.
  if (base === 'HEAD') return null;
  const changed = await changedPaths(run, workdir, base);
  if (!changed || changed.length === 0) return null;
  const usable = (f: string) =>
    isDependencyFile(f) && isShellSafePath(f) && existsSync(join(workdir, f));
  if (!changed.every(usable)) return null;
  // Ignored lockfiles are not part of the project, so they are never read.
  const listed = await paths(run, workdir, 'ls-files -z --cached --others --exclude-standard');
  if (!listed) return null;
  const states = [];
  for (const dir of new Set(changed.map((f) => posix.dirname(f)))) {
    const at = (name: string) => (dir === '.' ? name : `${dir}/${name}`);
    const locks = LOCK_KINDS.filter(
      (k) => listed.includes(at(k)) && existsSync(join(workdir, at(k))),
    );
    if (locks.length === 0 || existsSync(join(workdir, at('yarn.lock')))) return null;
    const read = await readStates(run, workdir, base, new Set(changed), { dir, locks });
    if (!read) return null;
    states.push(...read.map(([kind, before, after]) => ({ dir, kind, before, after })));
  }
  return states;
}

const check = (name: VerificationCheckName, problems: string[], details: string) => ({
  name,
  ran: true,
  ok: problems.length === 0,
  errorCount: problems.length,
  details: [...problems, details].join('\n').slice(0, MAX_DETAIL_CHARS),
});

/**
 * The dependency checks of one job; empty unless the change is dependency-only.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path the job saw / ジョブが見た全変更パス
 * @param namedTests - From namedTestMentions; null when unknown / 名指し
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @param run - Command runner, replaceable to inject failures / コマンド実行
 * @returns The checks, or [] / 検査。該当しなければ空
 */
export async function dependencyEvidence(
  workdir: string,
  allChanged: string[],
  namedTests: readonly string[] | null,
  preferredBaseBranch?: string | null,
  run: Runner = runCmd,
): Promise<VerificationCheck[]> {
  if (allChanged.length === 0 || !allChanged.every(isDependencyFile)) return [];
  let states: Awaited<ReturnType<typeof collect>>;
  try {
    states = await collect(run, workdir, preferredBaseBranch);
  } catch {
    // An unreadable or unparsable input withholds the mark.
    return [];
  }
  if (!states) return [];
  let problems: string[];
  let counted = 0;
  try {
    problems = states.flatMap(({ dir, kind, before, after }) => {
      const result = checkVersions(kind, before, after);
      counted += result.counted;
      return result.problems.map((p) => `${dir}: ${p}`);
    });
  } catch (err) {
    problems = [`版の検査が失敗した: ${err instanceof Error ? err.message : String(err)}`];
  }
  return [
    check('dependency-only', [], 'dependency-only: only dependency declarations changed'),
    check('dependency-versions', problems, `確かめた件数: ${counted}。${LIMITATION}`),
    ...(namedTests !== null && namedTests.length === 0
      ? [check('dependency-no-named-tests', [], 'dependency-no-named-tests: no test is named')]
      : []),
  ];
}
