/**
 * model-tier-table/model-overrides-store
 *
 * Reads and writes `model-overrides.json` in the data directory: rows layered
 * over the shipped tier table so a new model version needs no rebuild. A missing
 * or broken file means "shipped defaults only". Not responsible for merging
 * rows into the table (tier-table.ts) or for deciding which rows to add.
 */
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'fs';
import { dirname, join } from 'path';
import { createLogger } from '../../../config/logger';
import { getCycleLogFilePath } from '../../observability/cycle-event-logger';
import { assertModelOverridesWritable } from './model-overrides-write-guard';
import type { ModelTierEntry } from './tier-table-types';

const log = createLogger('model-tier-table:overrides');

/** File name of the overrides list inside the data directory. */
export const MODEL_OVERRIDES_FILE = 'model-overrides.json';

const FILE_VERSION = 1;

/** Overrides as read: rows plus a signature that changes whenever the file does. */
export interface ModelOverrides {
  entries: ModelTierEntry[];
  /** Generation plus `none` when the file is absent, otherwise path, mtime and size. */
  signature: string;
}

let testDir: string | null = null;
let cached: ModelOverrides | null = null;
// Bumped on every invalidation so a rewrite with the same mtime and size still changes the signature.
let generation = 0;
let fstatImpl: (fd: number) => Stats = fstatSync;

/**
 * Replace fstat (tests only): a real descriptor cannot be made to fail after open.
 *
 * @param impl - Replacement, or null for the real fstatSync / 差し替え関数
 */
export function setModelOverridesFstatForTest(impl: ((fd: number) => Stats) | null): void {
  fstatImpl = impl ?? fstatSync;
  invalidateModelOverrides();
}

/**
 * Point the store at a scratch directory (tests only).
 *
 * @param dir - Directory, or null to use the real data directory / ディレクトリ
 */
export function setModelOverridesDirForTest(dir: string | null): void {
  testDir = dir;
  invalidateModelOverrides();
}

/**
 * Data directory: the parent of the logs directory the cycle log lives in.
 *
 * @returns Absolute directory path / データディレクトリ
 */
export function getModelOverridesDir(): string {
  return testDir ?? dirname(dirname(getCycleLogFilePath()));
}

/**
 * Path of the overrides file.
 *
 * @returns Absolute file path / ファイルパス
 */
export function getModelOverridesPath(): string {
  return join(getModelOverridesDir(), MODEL_OVERRIDES_FILE);
}

/** Drop the cached read so the next lookup re-checks the file. */
export function invalidateModelOverrides(): void {
  generation += 1;
  cached = null;
}

const VENDORS = ['anthropic', 'openai', 'google'];
const TIERS = ['premium', 'standard', 'economy'];
const CLI_ALIASES = ['opus', 'sonnet', 'haiku'];
const ROLE_KEYS = ['execute', 'review', 'orchestrate', 'research'];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string');
const isNumberOrNull = (v: unknown): boolean =>
  v === null || (typeof v === 'number' && !Number.isNaN(v));

/**
 * Whether a parsed JSON value has every field of a tier-table row.
 *
 * @param v - Parsed value / 検査対象
 * @returns true when it is a usable row / 使える行なら true
 */
function isValidEntry(v: unknown): v is ModelTierEntry {
  if (!isRecord(v)) return false;
  const { price, roles } = v;
  return (
    typeof v.modelId === 'string' &&
    v.modelId.trim().length > 0 &&
    isStringArray(v.aliases) &&
    (v.cliAlias === null || (typeof v.cliAlias === 'string' && CLI_ALIASES.includes(v.cliAlias))) &&
    (v.codexCliModel === null || typeof v.codexCliModel === 'string') &&
    typeof v.displayName === 'string' &&
    typeof v.vendor === 'string' &&
    VENDORS.includes(v.vendor) &&
    typeof v.tier === 'string' &&
    TIERS.includes(v.tier) &&
    isRecord(price) &&
    isNumberOrNull(price.input) &&
    isNumberOrNull(price.output) &&
    isNumberOrNull(v.contextTokens) &&
    typeof v.speed === 'string' &&
    isRecord(roles) &&
    ROLE_KEYS.every((k) => typeof roles[k] === 'boolean') &&
    typeof v.notes === 'string' &&
    (v.status === 'current' || v.status === 'deprecated') &&
    typeof v.checkedAt === 'string' &&
    isStringArray(v.sources) &&
    isStringArray(v.unverified)
  );
}

function parseOverrides(text: string, path: string): ModelTierEntry[] {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.version !== FILE_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(`unexpected shape (expected version ${FILE_VERSION} with an entries array)`);
  }
  const valid = parsed.entries.filter(isValidEntry);
  const dropped = parsed.entries.length - valid.length;
  if (dropped > 0) log.error({ path, dropped }, 'model-overrides: dropped invalid rows');
  return valid;
}

/**
 * Read the overrides, re-reading only when the file's mtime or size changed.
 * Never throws: a broken file logs one error (per file state) and yields no rows.
 *
 * @returns Valid rows and the file signature / 有効な行と署名
 */
export function readModelOverrides(): ModelOverrides {
  const path = getModelOverridesPath();
  // Open first and inspect the open descriptor: checking by path and then reading
  // by path would let the file change in between (js/file-system-race).
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
    if (code === 'ENOENT') {
      // Absent file is the normal "shipped defaults" state; not an error.
      cached = { entries: [], signature: `${generation}:none` };
      return cached;
    }
    const signature = `${generation}:open-error:${code}`;
    if (cached?.signature === signature) return cached;
    log.error({ path, err }, 'model-overrides: cannot open, using shipped defaults only');
    cached = { entries: [], signature };
    return cached;
  }
  let signature = `${generation}:fstat-error`;
  try {
    const stat = fstatImpl(fd);
    signature = `${generation}:${path}:${stat.mtimeMs}:${stat.size}`;
    if (cached && cached.signature === signature) return cached;
    cached = { entries: parseOverrides(readFileSync(fd, 'utf8'), path), signature };
  } catch (err) {
    // fstat/read/parse failures all fall back to the shipped defaults; one log per file state.
    if (cached?.signature !== signature) {
      log.error({ path, err }, 'model-overrides: unreadable, using shipped defaults only');
    }
    cached = { entries: [], signature };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // nothing left to recover: the data was already read or abandoned
    }
  }
  return cached;
}

/** Strict view of the overrides file: unlike readModelOverrides it never forgives a bad row. */
export type ModelOverridesInspection =
  | { state: 'absent' }
  | { state: 'ok'; entries: ModelTierEntry[] }
  | { state: 'corrupt'; reason: string };

/**
 * Read the overrides file strictly so a writer can tell "nothing here" from "broken".
 * An empty `entries` list is ok; invalid JSON, a wrong shape or any invalid row is corrupt.
 *
 * @returns absent, ok with every row, or corrupt with a reason / 状態
 */
export function inspectModelOverrides(): ModelOverridesInspection {
  let text: string;
  try {
    text = readFileSync(getModelOverridesPath(), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
    return code === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'corrupt', reason: `unreadable: ${code}` };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.version !== FILE_VERSION || !Array.isArray(parsed.entries)) {
      return { state: 'corrupt', reason: 'unexpected shape' };
    }
    if (!parsed.entries.every(isValidEntry)) return { state: 'corrupt', reason: 'invalid row' };
    return { state: 'ok', entries: parsed.entries };
  } catch {
    return { state: 'corrupt', reason: 'invalid JSON' };
  }
}

/**
 * Replace the overrides file atomically (temp file in the same directory, then rename).
 *
 * @param entries - Rows to persist / 保存する行
 * @throws {Error} When a working copy targets the production data directory / 作業用コピーから本番へ書くとき
 */
export function writeModelOverrides(entries: readonly ModelTierEntry[]): void {
  const dir = getModelOverridesDir();
  assertModelOverridesWritable(dir, import.meta.dir);
  mkdirSync(dir, { recursive: true });
  const path = getModelOverridesPath();
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: FILE_VERSION, entries }, null, 2), 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // temp file never created
    }
    throw err;
  }
  invalidateModelOverrides();
}
