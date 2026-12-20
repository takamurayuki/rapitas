/**
 * check-catalog/dependency-lockfiles
 *
 * Reads bun.lock, pnpm-lock.yaml (v9) and package-lock.json (v2/v3) of a
 * single-package project into one shape, and version range strings into their
 * floors. Not responsible for judging whether a change is acceptable.
 *
 * NOTE: Any unexpected shape returns null for the whole file: an entry skipped
 * unnoticed would let an old version count as verified.
 */

/** Lockfile file names this module can read. */
export type LockKind = 'bun.lock' | 'pnpm-lock.yaml' | 'package-lock.json';
export const LOCK_KINDS: readonly LockKind[] = ['bun.lock', 'pnpm-lock.yaml', 'package-lock.json'];

/** What a lockfile records, independent of its format. */
export interface LockModel {
  /** `section:name` -> root specifier. */
  root: Map<string, string>;
  /** Recorded overrides; null when the format records none. */
  overrides: Map<string, string> | null;
  /** Direct dependency name -> resolved version (may not be a version). */
  direct: Map<string, string>;
  /** Package name -> every resolved version. */
  resolved: Map<string, string[]>;
}

/** Root dependency sections; pnpm importers carry no peerDependencies. */
export const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const COMPARATOR_RE =
  /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export const isVersion = (value: string) => VERSION_RE.test(value);
export const lowest = (versions: string[]) => [...versions].sort(Bun.semver.order)[0]!;
export const highest = (versions: string[]) =>
  [...versions].sort(Bun.semver.order)[versions.length - 1]!;

/** 0.x releases break on the minor, so they form their own line. */
export const majorOf = (version: string) => {
  const [major, minor] = version.split('.');
  return major === '0' ? `0.${minor}` : major!;
};

/** The smallest floor of each major line. */
export function lineFloors(floors: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const floor of floors) {
    const line = majorOf(floor);
    out.set(line, out.has(line) ? lowest([out.get(line)!, floor]) : floor);
  }
  return out;
}

/** The smallest version one comparator admits, or null when it admits none. */
function comparatorFloor(match: RegExpExecArray): string | null {
  const [, operator, ...rest] = match;
  const given = rest.slice(0, 3);
  const end = given.findIndex((part) => !part || !/^\d+$/.test(part));
  const count = end < 0 ? 3 : end;
  const parts = [0, 1, 2].map((i) => (i < count ? Number(given[i]) : 0));
  const prerelease = match[5] ?? '';
  if (operator !== '>') return `${parts.join('.')}${prerelease}`;
  // `>` excludes everything the written parts cover: `>1` starts at 2.0.0.
  if (count === 0) return null;
  if (count === 3 && prerelease) return `${parts.join('.')}${prerelease}.0`;
  parts[count - 1]! += 1;
  return `${parts.join('.')}${count === 3 ? '-0' : ''}`;
}

/**
 * The floor of every `||` alternative of a range.
 *
 * @param range - Version specifier / 版の指定
 * @returns One floor per alternative, or null when it is not a version range / 選択肢ごとの下限
 */
export function floorsOf(range: string): string[] | null {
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
      const match = COMPARATOR_RE.exec(token);
      if (!match) return null;
      if (match[1]?.startsWith('<')) continue;
      const low = comparatorFloor(match);
      if (low === null) return null;
      lows.push(low);
    }
    floors.push(lows.length > 0 ? highest(lows) : '0.0.0');
  }
  return floors;
}

/** An object of strings as a map; absent is empty, anything else is null. */
function stringMap(value: unknown): Map<string, string> | null {
  if (value === undefined) return new Map();
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  return entries.every(([, v]) => typeof v === 'string')
    ? new Map(entries as Array<[string, string]>)
    : null;
}

function add(resolved: Map<string, string[]>, name: string, version: string): void {
  const list = resolved.get(name);
  if (list) list.push(version);
  else resolved.set(name, [version]);
}

/** Split `name@version`, keeping a leading scope `@`; null without a version. */
function splitEntry(entry: string): [string, string] | null {
  const at = entry.indexOf('@', 1);
  return at < 0 ? null : [entry.slice(0, at), entry.slice(at + 1)];
}

function readRoot(holder: Record<string, unknown>): Map<string, string> | null {
  const root = new Map<string, string>();
  for (const section of DEPENDENCY_SECTIONS) {
    const specs = stringMap(holder[section]);
    if (!specs) return null;
    for (const [name, spec] of specs) root.set(`${section}:${name}`, spec);
  }
  return root;
}

function readBun(text: string): LockModel | null {
  // bun.lock has trailing commas; the first alternative keeps commas inside strings.
  const json = text.replace(
    /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g,
    (_match, str: string | undefined) => str ?? '',
  );
  const lock: unknown = JSON.parse(json);
  if (!isRecord(lock) || (lock.lockfileVersion !== 0 && lock.lockfileVersion !== 1)) return null;
  const { workspaces, packages } = lock;
  if (!isRecord(workspaces) || Object.keys(workspaces).join() !== '') return null;
  const holder = workspaces[''];
  if (!isRecord(holder) || !isRecord(packages)) return null;
  const root = readRoot(holder);
  const overrides = stringMap(lock.overrides);
  if (!root || !overrides) return null;
  const direct = new Map<string, string>();
  const resolved = new Map<string, string[]>();
  for (const [key, value] of Object.entries(packages)) {
    if (!Array.isArray(value) || typeof value[0] !== 'string') return null;
    const entry = splitEntry(value[0]);
    if (!entry) return null;
    direct.set(key, entry[1]);
    add(resolved, entry[0], entry[1]);
  }
  return { root, overrides, direct, resolved };
}

/** A peer suffix such as `(vite@1.0.0)` is not part of the version. */
const withoutPeers = (spec: string) => spec.split('(')[0]!;

function readPnpm(text: string): LockModel | null {
  const parsed: unknown = Bun.YAML.parse(text);
  const model: LockModel = {
    root: new Map(),
    overrides: new Map(),
    direct: new Map(),
    resolved: new Map(),
  };
  let importerSeen = false;
  for (const doc of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isRecord(doc) || !/^9(\.|$)/.test(String(doc.lockfileVersion))) return null;
    const overrides = stringMap(doc.overrides);
    if (!overrides) return null;
    for (const [key, value] of overrides) model.overrides!.set(key, value);
    if (doc.importers !== undefined) {
      if (!isRecord(doc.importers) || Object.keys(doc.importers).join() !== '.') return null;
      const holder = doc.importers['.'];
      if (!isRecord(holder)) return null;
      importerSeen = true;
      for (const section of DEPENDENCY_SECTIONS) {
        const entries = holder[section] ?? {};
        if (!isRecord(entries)) return null;
        for (const [name, entry] of Object.entries(entries)) {
          if (!isRecord(entry)) return null;
          const { specifier, version } = entry;
          if (typeof specifier !== 'string' || typeof version !== 'string') return null;
          model.root.set(`${section}:${name}`, specifier);
          model.direct.set(name, withoutPeers(version));
        }
      }
    }
    const keys = new Set<string>();
    for (const section of [doc.packages, doc.snapshots]) {
      if (section === undefined) continue;
      if (!isRecord(section)) return null;
      for (const key of Object.keys(section)) keys.add(withoutPeers(key));
    }
    for (const key of keys) {
      const entry = splitEntry(key);
      if (!entry) return null;
      add(model.resolved, entry[0], entry[1]);
    }
  }
  return importerSeen ? model : null;
}

function readNpm(text: string): LockModel | null {
  const lock: unknown = JSON.parse(text);
  if (!isRecord(lock) || (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3)) return null;
  const { packages } = lock;
  if (!isRecord(packages) || !isRecord(packages[''])) return null;
  const root = readRoot(packages['']);
  if (!root) return null;
  const direct = new Map<string, string>();
  const resolved = new Map<string, string[]>();
  const marker = 'node_modules/';
  for (const [key, value] of Object.entries(packages)) {
    if (key === '') continue;
    // A key outside node_modules is a workspace package.
    if (!key.startsWith(marker) || !isRecord(value)) return null;
    const folder = key.slice(key.lastIndexOf(marker) + marker.length);
    const name = typeof value.name === 'string' ? value.name : folder;
    const version = value.link === true ? `link:${String(value.resolved)}` : value.version;
    if (typeof version !== 'string') return null;
    if (key === `${marker}${folder}`) direct.set(folder, version);
    add(resolved, name, version);
  }
  return { root, overrides: null, direct, resolved };
}

/**
 * @param kind - Lockfile file name / ロックファイル名
 * @param text - Its content / 内容
 * @returns The model, or null when it cannot be read completely / 全部読めなければ null
 */
export function parseLockfile(kind: LockKind, text: string): LockModel | null {
  const readers = { 'bun.lock': readBun, 'pnpm-lock.yaml': readPnpm, 'package-lock.json': readNpm };
  try {
    return readers[kind](text);
  } catch {
    return null;
  }
}
