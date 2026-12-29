/**
 * lockfile-integrity
 *
 * Checks that a pnpm lockfile is structurally whole: no reference without an entry,
 * `packages` and `snapshots` in step, and no entry that no importer reaches (task 2270).
 * It does not compare dependency lists with the registry, so deleting a dependency line
 * whose target is still referenced elsewhere goes unnoticed.
 * NOTE: Bun.YAML.parse keeps the last of duplicate keys instead of throwing (bun 1.3.13),
 * so an earlier duplicate is not judged unless losing it breaks a rule above.
 */

/** A dependency reference read from `importers` or a snapshot. */
interface Ref {
  from: string;
  name: string;
  value: string;
}

type Mapping = Record<string, unknown>;

const TOP_KEYS = new Set([
  'lockfileVersion',
  'settings',
  'overrides',
  'catalogs',
  'patchedDependencies',
  'packageExtensionsChecksum',
  'pnpmfileChecksum',
  'ignoredOptionalDependencies',
  'time',
  'importers',
  'packages',
  'snapshots',
]);
const IMPORTER_GROUPS = new Set(['dependencies', 'devDependencies', 'optionalDependencies']);

const isMapping = (value: unknown): value is Mapping =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads the references and entry keys of a parsed lockfile. Anything of an unexpected
 * shape is reported: a deleted parent heading still parses, but moves its children.
 *
 * @param doc - Parsed lockfile mapping / 解析済みのロック
 * @returns References, entry keys and shape violations / 参照、項目キー、形の違反
 */
function readLock(doc: Mapping) {
  const importerRefs: Ref[] = [];
  const snapshots = new Map<string, Ref[]>();
  const shape: string[] = [];
  const unexpected = (place: string): void => void shape.push(`${place}: unexpected shape`);
  const entries = (value: unknown, place: string): [string, unknown][] => {
    if (isMapping(value)) return Object.entries(value);
    if (value !== undefined) unexpected(place);
    return [];
  };

  for (const key of Object.keys(doc)) if (!TOP_KEYS.has(key)) unexpected(key);

  for (const [importer, groups] of entries(doc.importers, 'importers')) {
    for (const [group, dependencies] of entries(groups, importer)) {
      if (!IMPORTER_GROUPS.has(group)) {
        unexpected(`${importer} ${group}`);
        continue;
      }
      for (const [name, detail] of entries(dependencies, `${importer} ${group}`)) {
        const { specifier: _, version, ...rest } = isMapping(detail) ? detail : ({} as Mapping);
        if (typeof version !== 'string' || Object.keys(rest).length > 0) {
          unexpected(`${importer} ${name}`);
        } else importerRefs.push({ from: importer, name, value: version });
      }
    }
  }

  const packageEntries = entries(doc.packages, 'packages');
  for (const [key, value] of packageEntries) {
    if (value !== null && !isMapping(value)) unexpected(key);
  }

  for (const [key, snapshot] of entries(doc.snapshots, 'snapshots')) {
    const refs: Ref[] = [];
    snapshots.set(key, refs);
    const unreadable = (): void => void shape.push(`${key}: unreadable dependency line`);
    if (!isMapping(snapshot)) {
      unreadable();
      continue;
    }
    for (const [field, value] of Object.entries(snapshot)) {
      if ((field === 'dependencies' || field === 'optionalDependencies') && isMapping(value)) {
        for (const [name, version] of Object.entries(value)) {
          if (typeof version === 'string') refs.push({ from: key, name, value: version });
          else unreadable();
        }
      } else if (field === 'transitivePeerDependencies' && Array.isArray(value)) {
        if (!value.every((item) => typeof item === 'string')) unreadable();
      } else if (field !== 'optional' || value !== true) unreadable();
    }
  }

  return { importerRefs, packages: new Set(packageEntries.map(([key]) => key)), snapshots, shape };
}

/**
 * Lists the structural violations of one pnpm lockfile.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @returns One message per violation / 違反ごとの説明
 */
export function lockIntegrity(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch {
    return ['lockfile: unreadable YAML'];
  }
  // An empty file parses to null; several documents parse to an array.
  const doc = parsed ?? {};
  if (!isMapping(doc)) return ['lockfile: not a single mapping'];

  const { importerRefs, packages, snapshots, shape } = readLock(doc);
  // A `link:` value names a directory, never an entry: it can neither dangle nor reach one.
  const isLink = ({ value }: Ref): boolean => value.startsWith('link:');
  const resolve = (ref: Ref): string | undefined =>
    // An npm alias writes the whole snapshot key as its value.
    isLink(ref)
      ? undefined
      : [`${ref.name}@${ref.value}`, ref.value].find((key) => snapshots.has(key));
  const dangling = [...importerRefs, ...[...snapshots.values()].flat()]
    .filter((ref) => !isLink(ref) && !resolve(ref))
    .map(({ from, name, value }) => `${from} -> ${name}@${value} has no snapshot`);

  const reached = new Set<string>();
  const queue = [...importerRefs];
  for (let i = 0; i < queue.length; i++) {
    const key = resolve(queue[i]);
    if (key === undefined || reached.has(key)) continue;
    reached.add(key);
    queue.push(...(snapshots.get(key) ?? []));
  }

  // `packages` keys carry no peer suffix.
  const bare = new Set([...snapshots.keys()].map((key) => key.split('(')[0]));
  return [
    // Finding nothing at all means the reader stopped matching, not that all is well.
    ...(importerRefs.length === 0 ? ['importers: no reference found'] : []),
    ...(packages.size === 0 ? ['packages: no entry found'] : []),
    ...(snapshots.size === 0 ? ['snapshots: no entry found'] : []),
    ...shape,
    ...dangling,
    ...[...packages].filter((key) => !bare.has(key)).map((key) => `${key} has no snapshot`),
    ...[...snapshots.keys()]
      .filter((key) => !packages.has(key.split('(')[0]))
      .map((key) => `${key} has no packages entry`),
    ...[...snapshots.keys()]
      .filter((key) => !reached.has(key))
      .map((key) => `${key} is unreachable`),
  ];
}
