/**
 * check-catalog/dependency-consistency
 *
 * The pure judgement of the version check (task 2097): specifiers, overrides
 * and resolved versions agree, and no version floor goes down. Not responsible
 * for reading files or for deciding that a change is dependency-only.
 * NOTE: Integrity hashes and transitive resolution are left to CI's frozen install.
 */
import {
  DEPENDENCY_SECTIONS,
  isRecord,
  parseLockfile,
  type LockKind,
  type LockModel,
} from './dependency-lockfiles';

export interface DirState {
  manifest: Record<string, unknown>;
  /** `overrides` of pnpm-workspace.yaml; empty without the file. */
  workspaceOverrides: Record<string, unknown>;
  lock: string;
}

export interface VersionResult {
  problems: string[];
  /** Number of things actually compared; 0 never passes. */
  counted: number;
}

const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const COMPARATOR_RE =
  /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const isVersion = (value: string) => VERSION_RE.test(value);
const lowest = (versions: string[]) => [...versions].sort(Bun.semver.order)[0]!;
const highest = (versions: string[]) => [...versions].sort(Bun.semver.order)[versions.length - 1]!;
/** 0.x releases break on the minor, so they form their own line. */
const majorOf = (version: string) => {
  const [major, minor] = version.split('.');
  return major === '0' ? `0.${minor}` : major!;
};

/** The smallest version a range admits, or null when it is not a version range. */
function floorOf(range: string): string | null {
  if (['', '*', 'x', 'X'].includes(range.trim())) return null;
  const floors: string[] = [];
  for (const alternative of range.split('||')) {
    const hyphen = /^\s*(\S+)\s+-\s+\S+\s*$/.exec(alternative);
    const tokens = hyphen
      ? [hyphen[1]!]
      : alternative
          .trim()
          .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
          .split(/\s+/);
    const lows: string[] = [];
    for (const token of tokens) {
      const m = COMPARATOR_RE.exec(token);
      if (!m) return null;
      if (m[1]?.startsWith('<')) continue;
      const parts = [m[2], m[3], m[4]].map((p) => (p && /^\d+$/.test(p) ? p : '0'));
      lows.push(`${parts.join('.')}${m[5] ?? ''}`);
    }
    floors.push(lows.length > 0 ? highest(lows) : '0.0.0');
  }
  return lowest(floors);
}

/** `name@<range>` override key; `nested` for the parent-scoped forms. */
function parseKey(key: string): { name: string; selector: string | null; nested: boolean } {
  const at = key.indexOf('@', 1);
  return {
    name: at < 0 ? key : key.slice(0, at),
    selector: at < 0 ? null : key.slice(at + 1),
    nested: /[^@<> |]>[^=]/.test(key),
  };
}

/** Declared `section:name` -> specifier; null when a specifier is not a string. */
function declaredSpecs(
  manifest: Record<string, unknown>,
  sections: readonly string[],
): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const section of sections) {
    const specs = manifest[section] ?? {};
    if (!isRecord(specs)) return null;
    for (const [name, spec] of Object.entries(specs)) {
      if (typeof spec !== 'string') return null;
      out.set(`${section}:${name}`, spec);
    }
  }
  return out;
}

const nameOf = (key: string) => key.slice(key.indexOf(':') + 1);
function overrideSource(kind: LockKind, state: DirState): Record<string, unknown> {
  if (kind !== 'pnpm-lock.yaml') {
    return isRecord(state.manifest.overrides) ? state.manifest.overrides : {};
  }
  const pnpm = state.manifest.pnpm;
  const own = isRecord(pnpm) && isRecord(pnpm.overrides) ? pnpm.overrides : {};
  return { ...own, ...state.workspaceOverrides };
}

/** Flat string overrides; the others are nested objects or `$` references. */
function flat(source: Record<string, unknown>): Map<string, string> {
  return new Map(
    Object.entries(source).filter(
      (e): e is [string, string] => typeof e[1] === 'string' && !e[1].startsWith('$'),
    ),
  );
}

/** One side, parsed. */
interface Side {
  declared: Map<string, string>;
  overrides: Map<string, string>;
  source: Record<string, unknown>;
  lock: LockModel;
}

function readSide(kind: LockKind, state: DirState, sections: readonly string[]): Side | null {
  const lock = parseLockfile(kind, state.lock);
  const declared = declaredSpecs(state.manifest, sections);
  if (!lock || !declared) return null;
  const source = overrideSource(kind, state);
  return { declared, overrides: flat(source), source, lock };
}

/** Recorded specifiers and overrides match package.json, and resolve within them. */
function checkAfter(kind: LockKind, side: Side, result: VersionResult): void {
  const { declared, overrides, source, lock } = side;
  const pnpm = kind === 'pnpm-lock.yaml';
  const overrideValues = (name: string) =>
    [...overrides].filter(([k]) => parseKey(k).name === name).map(([, v]) => v);
  for (const [key, spec] of declared) {
    const name = nameOf(key);
    const recorded = lock.root.get(key);
    const same = recorded === spec || (pnpm && overrideValues(name).includes(recorded ?? ''));
    if (!same) {
      result.problems.push(`${name}: 指定 ${spec} と記録 ${recorded ?? 'なし'} が違う`);
      continue;
    }
    if (key.startsWith('peerDependencies:')) continue;
    const applied = pnpm ? recorded! : (overrides.get(name) ?? spec);
    if (floorOf(applied) === null) continue;
    const version = lock.direct.get(name);
    result.counted += 1;
    if (!version || !isVersion(version) || !Bun.semver.satisfies(version, applied)) {
      result.problems.push(`${name}: 解決版 ${version ?? 'なし'} が指定 ${applied} を満たさない`);
    }
  }
  for (const key of lock.root.keys()) {
    if (!declared.has(key)) result.problems.push(`${nameOf(key)}: package.json に無い記録がある`);
  }
  if (!lock.overrides) return;
  const keys = new Set([...Object.keys(source), ...lock.overrides.keys()]);
  for (const key of keys) {
    if (source[key] !== lock.overrides.get(key)) {
      result.problems.push(`override ${key}: ロックファイルの記録と違う`);
    }
  }
}

/** Changed overrides must be checkable, and reflected in the resolved versions. */
function checkAppliedOverrides(before: Side, after: Side, result: VersionResult): void {
  for (const key of new Set([...Object.keys(before.source), ...Object.keys(after.source)])) {
    if (JSON.stringify(before.source[key]) === JSON.stringify(after.source[key])) continue;
    const { name, selector, nested } = parseKey(key);
    const sides = [before, after].filter((s) => key in s.source);
    if (nested || sides.some((s) => floorOf(s.overrides.get(key) ?? '') === null)) {
      result.problems.push(`override ${key}: この形の変更は確かめられない`);
      continue;
    }
    const value = after.overrides.get(key);
    // A removed version override is judged by checkOverrideFloors.
    if (value === undefined) continue;
    for (const version of after.lock.resolved.get(name) ?? []) {
      if (!isVersion(version)) continue;
      if (selector && !Bun.semver.satisfies(version, selector)) continue;
      result.counted += 1;
      if (!Bun.semver.satisfies(version, value)) {
        result.problems.push(`override ${key}: 解決版 ${version} に効いていない`);
      }
    }
  }
}

/** Specifier floors per name never go down. */
function checkSpecFloors(before: Side, after: Side, result: VersionResult): void {
  const byName = (side: Side) => {
    const out = new Map<string, string[]>();
    for (const [key, spec] of side.declared) {
      out.set(nameOf(key), [...(out.get(nameOf(key)) ?? []), spec]);
    }
    return out;
  };
  const old = byName(before);
  for (const [name, specs] of byName(after)) {
    const previous = old.get(name);
    const floors = specs.map(floorOf);
    if (floors.includes(null)) {
      if (specs.some((s) => floorOf(s) === null && !previous?.includes(s))) {
        result.problems.push(`${name}: 版でない指定に変わっていて確かめられない`);
      }
      continue;
    }
    const oldFloors = previous?.map(floorOf);
    if (!oldFloors) continue;
    result.counted += 1;
    if (oldFloors.includes(null)) {
      result.problems.push(`${name}: 版でない指定からの変更は確かめられない`);
    } else if (Bun.semver.order(lowest(floors as string[]), lowest(oldFloors as string[])) < 0) {
      result.problems.push(`${name}: 指定の下限が下がっている (${previous} -> ${specs})`);
    }
  }
}

/** Override floors per (name, major) never go down and no pair disappears. */
function checkOverrideFloors(before: Side, after: Side, result: VersionResult): void {
  const group = (side: Side) => {
    const out = new Map<string, string>();
    for (const [key, value] of side.overrides) {
      const floor = floorOf(value);
      if (floor === null) continue;
      const id = `${parseKey(key).name} (major ${majorOf(floor)})`;
      out.set(id, out.has(id) ? highest([out.get(id)!, floor]) : floor);
    }
    return out;
  };
  const now = group(after);
  for (const [id, floor] of group(before)) {
    result.counted += 1;
    const next = now.get(id);
    if (!next || Bun.semver.order(next, floor) < 0) {
      result.problems.push(`override ${id}: 下限の低下か消失 (${floor} -> ${next ?? 'なし'})`);
    }
  }
}

/** Resolved versions never drop: direct ones, overall and within a major line. */
function checkResolvedFloors(before: Side, after: Side, result: VersionResult): void {
  // Checked by itself: an older nested copy would hide it from the minimum.
  for (const name of new Set([...after.declared.keys()].map(nameOf))) {
    const [was, is] = [before, after].map((s) => s.lock.direct.get(name) ?? '');
    if (isVersion(was!) && isVersion(is!) && Bun.semver.order(is!, was!) < 0) {
      result.problems.push(`${name}: 直接依存の解決版が下がっている (${was} -> ${is})`);
    }
  }
  for (const [name, versions] of after.lock.resolved) {
    const previous = before.lock.resolved.get(name);
    if (!previous) continue;
    const old = previous.filter(isVersion);
    if (old.length === 0) continue;
    result.counted += 1;
    if (versions.some((v) => !isVersion(v) && !previous.includes(v))) {
      result.problems.push(`${name}: 版でない解決先が現れた`);
    }
    const now = versions.filter(isVersion);
    if (now.length === 0) continue;
    const dropped = (a: string[], b: string[]) => Bun.semver.order(lowest(b), lowest(a)) < 0;
    const lineDropped = [...new Set(now.map(majorOf))].some((major) => {
      const [was, is] = [old, now].map((list) => list.filter((v) => majorOf(v) === major));
      return was!.length > 0 && dropped(was!, is!);
    });
    if (dropped(old, now) || lineDropped) {
      result.problems.push(`${name}: 解決版が下がる (${old} -> ${now})`);
    }
  }
}

/**
 * Judge one directory and one lockfile format.
 *
 * @param kind - Lockfile file name / ロックファイル名
 * @param before - Inputs at the diff base / 分岐元の内容
 * @param after - Inputs in the worktree / 作業ツリーの内容
 * @returns Problems and the number of things compared / 問題と確かめた件数
 */
export function checkVersions(kind: LockKind, before: DirState, after: DirState): VersionResult {
  const pnpm = kind === 'pnpm-lock.yaml';
  const sections = DEPENDENCY_SECTIONS.filter((s) => !pnpm || s !== 'peerDependencies');
  const old = readSide(kind, before, sections);
  const now = readSide(kind, after, sections);
  if (!old || !now) return { problems: [`${kind}: 解析できない`], counted: 0 };
  const result: VersionResult = { problems: [], counted: 0 };
  const peers = (s: DirState) => JSON.stringify(s.manifest.peerDependencies ?? {});
  if (pnpm && peers(before) !== peers(after)) {
    result.problems.push('pnpm の peerDependencies の変更は確かめられない');
  }
  checkAfter(kind, now, result);
  checkAppliedOverrides(old, now, result);
  checkSpecFloors(old, now, result);
  checkOverrideFloors(old, now, result);
  checkResolvedFloors(old, now, result);
  if (result.counted === 0) result.problems.push(`${kind}: 確かめた件数が0件`);
  return result;
}
