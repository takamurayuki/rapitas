/**
 * test-report-parsers
 *
 * Reads passed / failed test-case counts from the machine-readable reports of
 * Bun (JUnit XML) and Vitest (JSON). Not responsible for running commands or
 * judging pass/fail — see verification-test-measurement.ts.
 */
import { comparableNames, type FailedNames, type ReportItem } from './failed-item-names';

export function isCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function attr(tag: string, name: string): number | undefined {
  const m = tag.match(new RegExp(`\\s${name}="(\\d+)"`));
  return m ? Number(m[1]) : undefined;
}

export type Report = { passed: number; failed: number; files: string[] };

/** 完結した Vitest の集計を各ファイルのケース結果と照合する。 */
function vitestReport(raw: string): Report | undefined {
  const json = JSON.parse(raw);
  const keys = ['numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests'] as const;
  if (!json || !isCount(json.numTotalTests) || !keys.every((key) => isCount(json[key]))) return;
  if (keys.reduce((sum, key) => sum + json[key], 0) !== json.numTotalTests) return;
  if (!Array.isArray(json.testResults) || json.numPassedTests + json.numFailedTests === 0) return;
  const counts = { passed: 0, failed: 0, pending: 0, todo: 0 };
  const files: string[] = [];
  for (const result of json.testResults) {
    if (!result || typeof result.name !== 'string' || !Array.isArray(result.assertionResults))
      return;
    if (
      !['passed', 'failed'].includes(result.status) ||
      !Number.isFinite(result.endTime) ||
      result.endTime <= 0
    )
      return;
    for (const assertion of result.assertionResults) {
      const status = assertion?.status === 'skipped' ? 'pending' : assertion?.status;
      // NOTE: Object.hasOwn needs lib es2022; this package targets an older lib.
      if (!Object.prototype.hasOwnProperty.call(counts, status)) return;
      counts[status as keyof typeof counts]++;
    }
    if (result.assertionResults.length > 0) files.push(result.name);
  }
  if (Object.values(counts).some((count, i) => count !== json[keys[i]])) return;
  return { passed: json.numPassedTests, failed: json.numFailedTests, files };
}

/** Drops CDATA and comments, so captured output is never read as report structure. */
function stripMarkers(raw: string): string {
  // NOTE: Repeat until stable — one pass can expose a new marker (CodeQL
  // js/incomplete-multi-character-sanitization).
  let xml = raw;
  for (let prev = ''; prev !== xml; ) {
    prev = xml;
    xml = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  }
  return xml;
}

const TESTCASE_RE = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;

/** Bun のルート集計を完結した testcase 群と照合し、対象ファイルを返す。 */
function bunReport(raw: string): Report | undefined {
  const xml = stripMarkers(raw);
  const root = xml.match(
    /^\s*(?:<\?xml[^?]*\?>\s*)?(<testsuites\b[^>]*>)[\s\S]*<\/testsuites>\s*$/,
  )?.[1];
  if (!root) return;
  const stack: string[] = [];
  for (const tag of xml.matchAll(/<(\/?)([\w-]+)\b[^>]*>/g)) {
    if (tag[1]) {
      if (stack.pop() !== tag[2]) return;
    } else if (!tag[0].endsWith('/>')) stack.push(tag[2]);
  }
  if (stack.length) return;
  const tests = attr(root, 'tests');
  const failures = attr(root, 'failures');
  const errors = attr(root, 'errors') ?? 0;
  const skipped = attr(root, 'skipped');
  if (!isCount(tests) || !isCount(failures) || !isCount(errors) || !isCount(skipped)) return;
  const passed = tests - failures - errors - skipped;
  if (!isCount(passed) || tests - skipped <= 0) return;
  const cases = [...xml.matchAll(TESTCASE_RE)];
  if (cases.length !== tests) return;
  if (
    cases.filter((c) => /<failure\b/.test(c[2] ?? '')).length !== failures ||
    cases.filter((c) => /<error\b/.test(c[2] ?? '')).length !== errors ||
    cases.filter((c) => /<skipped\b/.test(c[2] ?? '')).length !== skipped
  )
    return;
  const files = cases.map((c) => c[1].match(/\bfile="([^"]+)"/)?.[1]);
  if (files.some((file) => !file)) return;
  return {
    passed,
    failed: failures + errors,
    files: (files as string[]).map(decodeXml),
  };
}

/** Undoes one level of XML entity escaping (one pass, so `&amp;lt;` stays `&lt;`). */
function decodeXml(text: string): string {
  return text.replace(
    /&(amp|quot|apos|lt|gt);/g,
    (_, entity: string) => ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' })[entity]!,
  );
}

export function readReport(runner: 'bun' | 'vitest', raw: string): Report | undefined {
  try {
    return runner === 'bun' ? bunReport(raw) : vitestReport(raw);
  } catch {
    return undefined;
  }
}

/** Every testcase of a Bun report; `classname` holds the whole parent chain. */
function bunItems(raw: string): ReportItem[] {
  return [...stripMarkers(raw).matchAll(TESTCASE_RE)].map((c) => {
    const [classname, name] = ['classname', 'name'].map(
      (key) => c[1]!.match(new RegExp(`\\s${key}="([^"]*)"`))?.[1] ?? '',
    ) as [string, string];
    // NOTE: Bun escapes classname twice and joins the parents with " > ", innermost first.
    const parents = decodeXml(decodeXml(classname)).split(' > ').reverse();
    return {
      path: [classname, name],
      titles: [...parents, decodeXml(name)],
      failed: /<(failure|error)\b/.test(c[2] ?? ''),
    };
  });
}

/** Every assertion of a Vitest report. */
function vitestItems(raw: string): ReportItem[] {
  const results: unknown = JSON.parse(raw)?.testResults;
  if (!Array.isArray(results)) return [];
  return results
    .flatMap((r) => (Array.isArray(r?.assertionResults) ? r.assertionResults : []))
    .filter((a) => a && typeof a === 'object')
    .map((a) => {
      // NOTE: An untitled item keeps an empty key; dropping it would shorten the list.
      const path = [...(a.ancestorTitles ?? []), a.title ?? a.fullName ?? ''].map(String);
      return { path, titles: path, failed: a.status === 'failed' };
    });
}

/**
 * Names the failed test items of a report, parent suites included. Unlike the
 * counts this needs no complete report: a name that can be read is usable.
 *
 * @param runner - Runner that wrote the report / レポートを書いたランナー
 * @param raw - Report file content / レポート本文
 * @param cwd - Directory the test ran in / 実行ディレクトリ
 * @param file - The test file that was run / 実行したテストファイル
 * @returns Failed keys and the ambiguity flag; empty when unreadable / 失敗項目と比較不能の印。読めなければ空
 */
export function readFailedNames(
  runner: 'bun' | 'vitest',
  raw: string,
  cwd: string,
  file: string,
): FailedNames {
  try {
    return comparableNames(runner === 'bun' ? bunItems(raw) : vitestItems(raw), cwd, file);
  } catch {
    return { names: [], ambiguous: false };
  }
}

/**
 * Count passed test cases from a completed report.
 * Bun: root `<testsuites>` tests - failures - errors - skipped.
 * Vitest: `numPassedTests` of a finished run. Returns undefined for anything
 * incomplete, malformed or without executed cases (never a guessed number).
 *
 * @param runner - Runner that wrote the report / レポートを書いたランナー
 * @param raw - Report file content / レポート本文
 * @returns Passed case count, or undefined when not trustworthy / 通過ケース数。信頼できなければ undefined
 */
export function parsePassedCount(runner: 'bun' | 'vitest', raw: string): number | undefined {
  return readReport(runner, raw)?.passed;
}
