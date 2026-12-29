/**
 * isolated-result
 *
 * Rebuilds the isolated diagnostic run's result from an allow-list of keys and types, so a child's
 * HTTP response or stdout is never written to disk as-is (CodeQL js/http-to-file-access).
 * Not responsible for running the child or writing the file — see profile-isolated-run.ts.
 */

import { writeFile } from 'node:fs/promises';

const MAX_STRING = 2000;
const MAX_ITEMS = 1000;
const MAX_LOG_LINES = 40;
// C0 controls and DEL; tab (\u0009) and LF (\u000a) are kept so multi-line text stays readable.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

function cleanString(value: string): string {
  return value.replace(CONTROL, '').slice(0, MAX_STRING);
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? cleanString(v) : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const lines = (v: unknown, keep = MAX_LOG_LINES): string[] =>
  Array.isArray(v)
    ? v
        .filter((l): l is string => typeof l === 'string')
        .slice(-keep)
        .map(cleanString)
    : [];
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Contract of the two child HTTP responses: only listed keys survive, each with its expected type.
 * A listed key that is absent stays absent; one that has the wrong type becomes null.
 */
type Spec =
  | 'number'
  | 'string'
  | 'boolean'
  | { fields: { [key: string]: Spec } }
  | { list: Spec; max: number }
  | { nullable: Spec };

const NUMBERS = (...keys: string[]): { fields: { [key: string]: Spec } } => ({
  fields: Object.fromEntries(keys.map((k) => [k, 'number' as Spec])),
});

/** GET /health, as far as the isolated run reads it. */
export const HEALTH_SPEC: Spec = {
  fields: { ready: 'boolean', status: 'string', uptime: 'number', uptimeMs: 'number' },
};

/** GET /cpu-profile (CpuProfileReport) plus the error body of a refusal. */
export const PROFILE_SPEC: Spec = {
  fields: {
    error: 'string',
    pid: 'number',
    seconds: 'number',
    wallMs: 'number',
    process: NUMBERS('cpuMs', 'userMs', 'systemMs', 'percentOfOneCore', 'cpuCount'),
    js: NUMBERS('sampledMs', 'sampleCount', 'intervalMicros', 'percentOfProcessCpu'),
    gc: {
      fields: { available: 'boolean', reason: 'string', nonJsCpuMs: 'number', note: 'string' },
    },
    heap: {
      fields: {
        jsc: { nullable: NUMBERS('heapSize', 'heapCapacity', 'objectCount') },
        process: NUMBERS('rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers'),
      },
    },
    topFunctions: {
      list: {
        fields: {
          name: 'string',
          location: 'string',
          selfMs: 'number',
          selfPercent: 'number',
          totalPercent: 'number',
        },
      },
      max: 50,
    },
    topStacks: {
      list: { fields: { frames: { list: 'string', max: 100 }, percent: 'number', ms: 'number' } },
      max: 50,
    },
  },
};

/**
 * Rebuild an untrusted value from a contract, copying only listed keys of the expected type.
 *
 * @param value - Untrusted value / 信頼できない値
 * @param spec - Expected shape / 期待する形
 * @returns A fresh value of that shape, or null on a type mismatch / 組み直した値、型違いは null
 */
export function pickBySpec(value: unknown, spec: Spec): unknown {
  if (spec === 'number') return num(value);
  if (spec === 'string') return str(value);
  if (spec === 'boolean') return bool(value);
  if ('nullable' in spec) return value === null ? null : pickBySpec(value, spec.nullable);
  if ('list' in spec) {
    if (!Array.isArray(value)) return null;
    return value
      .slice(0, spec.max)
      .map((v) => pickBySpec(v, spec.list))
      .filter((v) => v !== null);
  }
  if (!isRecord(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, sub] of Object.entries(spec.fields)) {
    if (Object.prototype.hasOwnProperty.call(value, key)) out[key] = pickBySpec(value[key], sub);
  }
  return out;
}

/** The allow-listed shape written to the result file. */
export interface IsolatedResult {
  childPid: number | null;
  port: number | null;
  tempRoot: string | null;
  ttlSeconds: number | null;
  withSse: boolean | null;
  readyAfterMs: number | null;
  healthAtReady: unknown;
  operator: { status: number | null; body: unknown };
  refusals: { noHeader: number | null; ui: number | null; seconds26: number | null } | null;
  childExitCode: number | null;
  cpu: Array<{ atMs: number | null; phase: string | null; percentOfOneCore: number | null }>;
  portFreeAfterExit: boolean | null;
  logTail: string[];
  spawnRelatedLines: string[];
  failures: string[];
  ok: boolean | null;
}

/**
 * Build the result object from the run's raw observations.
 *
 * @param raw - Observations, including child-controlled values / 観測値（子由来の値を含む）
 * @returns A new object holding only allow-listed keys with checked types / 許可キーだけの新しい結果
 */
export function buildIsolatedResult(raw: Record<string, unknown>): IsolatedResult {
  const operator = isRecord(raw.operator) ? raw.operator : {};
  const refusals = isRecord(raw.refusals) ? raw.refusals : null;
  return {
    childPid: num(raw.childPid),
    port: num(raw.port),
    tempRoot: str(raw.tempRoot),
    ttlSeconds: num(raw.ttlSeconds),
    withSse: bool(raw.withSse),
    readyAfterMs: num(raw.readyAfterMs),
    healthAtReady: pickBySpec(raw.healthAtReady, HEALTH_SPEC),
    operator: {
      status: num(operator.status),
      body: pickBySpec(operator.body, PROFILE_SPEC),
    },
    refusals: refusals
      ? {
          noHeader: num(refusals.noHeader),
          ui: num(refusals.ui),
          seconds26: num(refusals.seconds26),
        }
      : null,
    childExitCode: num(raw.childExitCode),
    cpu: Array.isArray(raw.cpu)
      ? raw.cpu.slice(0, MAX_ITEMS).map((s) => {
          const o = isRecord(s) ? s : {};
          return {
            atMs: num(o.atMs),
            phase: str(o.phase),
            percentOfOneCore: num(o.percentOfOneCore),
          };
        })
      : [],
    portFreeAfterExit: bool(raw.portFreeAfterExit),
    logTail: lines(raw.logTail),
    spawnRelatedLines: lines(raw.spawnRelatedLines),
    failures: lines(raw.failures, MAX_ITEMS),
    ok: bool(raw.ok),
  };
}

/**
 * Write the rebuilt result to disk. This is the only way the isolated run persists its result.
 *
 * @param outPath - Destination file / 書き込み先
 * @param raw - Observations, including child-controlled values / 観測値
 * @returns The object that was written / 書き込んだ結果
 */
export async function writeIsolatedResult(
  outPath: string,
  raw: Record<string, unknown>,
): Promise<IsolatedResult> {
  const safe = buildIsolatedResult(raw);
  await writeFile(outPath, JSON.stringify(safe, null, 2), 'utf8');
  return safe;
}

/**
 * Entry of the isolated run's save step: collect the observations, rebuild them from the
 * allow-list and write the result. Nothing is written when collecting throws.
 *
 * @param outPath - Result file (a mkdtemp path or the operator's --out) / 結果ファイル
 * @param collect - Produces the raw observations, including child-controlled values / 観測値の収集
 * @returns The object that was written / 書き込んだ結果
 */
export async function collectAndSaveIsolatedResult(
  outPath: string,
  collect: () => Promise<Record<string, unknown>>,
): Promise<IsolatedResult> {
  return writeIsolatedResult(outPath, await collect());
}
