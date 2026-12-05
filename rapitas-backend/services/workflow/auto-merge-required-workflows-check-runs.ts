/**
 * auto-merge-required-workflows-check-runs
 *
 * Pure rules for judging a required workflow from the head commit's check-runs,
 * and for telling whether a workflow can be dispatched at all.
 * NOT responsible for calling `gh` — auto-merge-required-workflows owns that.
 */
import { readFileSync } from 'node:fs';
import { QUALITY_GATES_FILE } from './quality-gates-definition';

/** One check-run, as returned by `GET /repos/{owner}/{repo}/commits/{sha}/check-runs`. */
export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  /** The app that reported it; only GitHub Actions counts as workflow evidence. */
  app?: { slug?: string } | null;
}

/**
 * Parse a check-runs response. A truncated page is rejected because a failure
 * could be hiding in the part that was not returned.
 *
 * @param stdout - Raw API response / APIの生レスポンス
 * @returns The check-runs, or null when unreadable. / check-run 一覧（読めない場合は null）
 */
export function parseCheckRuns(stdout: string): CheckRun[] | null {
  try {
    const parsed = JSON.parse(stdout) as { total_count?: unknown; check_runs?: unknown } | null;
    const runs = parsed?.check_runs;
    const total = parsed?.total_count;
    if (!Array.isArray(runs) || typeof total !== 'number' || total > runs.length) return null;
    const wellFormed = (runs as Array<Partial<CheckRun> | null>).every(
      (r) => typeof r?.name === 'string' && typeof r.status === 'string',
    );
    return wellFormed ? (runs as CheckRun[]) : null;
  } catch {
    // Not JSON: the caller treats null as unreadable and keeps waiting.
    return null;
  }
}

/**
 * Whether every required job actually ran and succeeded. Stricter than the
 * job-level verdict on a listed run: `skipped` and `neutral` do not count, and
 * every same-named check-run must be green (task 1730, PR #707).
 *
 * @param runs - Check-runs of the head commit / head コミットの check-run
 * @param requiredNames - Job names that must be present / 必須のジョブ名
 * @returns false when no name is required or any is absent or not green. / 全て成功か
 */
export function allRequiredSucceeded(runs: CheckRun[], requiredNames: string[]): boolean {
  if (requiredNames.length === 0) return false;
  return requiredNames.every((name) => {
    const same = runs.filter((r) => r.name === name && r.app?.slug === 'github-actions');
    return (
      same.length > 0 && same.every((r) => r.status === 'completed' && r.conclusion === 'success')
    );
  });
}

/**
 * The check-run names the gates file attributes to one workflow file.
 *
 * @param file - Workflow file name / ワークフローのファイル名
 * @param gatesFile - Path to quality-gates.json / ゲート定義ファイルのパス
 * @returns The names; empty when the definition cannot be read. / 名前一覧（読めない場合は空）
 */
export function readWorkflowCheckNames(
  file: string,
  gatesFile: string = QUALITY_GATES_FILE,
): string[] {
  try {
    const parsed = JSON.parse(readFileSync(gatesFile, 'utf8')) as {
      checks?: Array<{ name?: unknown; workflow?: unknown } | null>;
    };
    return (parsed.checks ?? []).flatMap((c) =>
      c?.workflow === file && typeof c.name === 'string' ? [c.name] : [],
    );
  } catch {
    // Fail closed: with no names the check-runs can never complete a workflow.
    return [];
  }
}

/** The whole scalar is the trigger name, bare or in matching quotes. */
const TRIGGER_SCALAR = /^(['"]?)workflow_dispatch\1$/;

/** A flow-mapping entry keyed by the trigger; a bare key needs a space or the end after `:`. */
const TRIGGER_FLOW_KEY = /^(?:workflow_dispatch\s*:(?=\s|$)|(['"])workflow_dispatch\1\s*:)/;

/**
 * Split a one-line `[...]` / `{...}` into its depth-1 entries, so that nested
 * values (`branches`, `paths`) stay inside the entry that owns them.
 * Returns null for anything it cannot read with certainty.
 */
function splitFlowEntries(value: string): string[] | null {
  const entries: string[] = [];
  const closers: string[] = [];
  let entry = '';
  let quote = '';
  // The last non-space character outside quotes; a quote may only open a new scalar.
  let previous = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quote) {
      entry += char;
      if (char !== quote) continue;
      quote = '';
      if (!/^\s*(?:[,:\]}]|$)/.test(value.slice(i + 1))) return null;
      continue;
    }
    if (char === '"' || char === "'") {
      if (!['[', '{', ',', ':'].includes(previous)) return null;
      quote = char;
    } else if (/[&*!|>]/.test(char)) {
      return null;
    } else if (char === '[' || char === '{') {
      closers.push(char === '[' ? ']' : '}');
      if (closers.length === 1) {
        previous = char;
        continue;
      }
    } else if (char === ']' || char === '}') {
      if (closers.pop() !== char) return null;
      if (closers.length === 0) {
        entries.push(entry.trim());
        return value.slice(i + 1).trim() ? null : entries;
      }
    } else if (char === ',' && closers.length === 1) {
      entries.push(entry.trim());
      entry = '';
      previous = char;
      continue;
    }
    entry += char;
    if (char.trim()) previous = char;
  }
  return null;
}

/** Whether the value written on the `on:` line itself names the trigger. */
function inlineDeclaresDispatch(value: string): boolean {
  // Escapes could hide a quote; treat the whole value as unreadable.
  if (value.includes('\\')) return false;
  if (!value.startsWith('[') && !value.startsWith('{')) return TRIGGER_SCALAR.test(value);
  const matcher = value.startsWith('[') ? TRIGGER_SCALAR : TRIGGER_FLOW_KEY;
  return splitFlowEntries(value)?.some((e) => matcher.test(e)) ?? false;
}

/**
 * Whether a workflow's `on:` declares `workflow_dispatch` as a direct trigger:
 * the scalar, an array element or a mapping key, never a nested setting. Written
 * by hand because the backend has no YAML dependency; an unrecognised layout
 * reads as false, so the error is a skipped dispatch, never a completed workflow.
 *
 * @param yaml - Workflow file content / ワークフロー定義の内容
 * @returns true when the trigger is declared. / 手動起動できるか
 */
export function hasWorkflowDispatch(yaml: string): boolean {
  const lines = yaml.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '$1').trimEnd());
  const onKey = /^(?:on|'on'|"on"):(?=\s|$)/;
  const start = lines.findIndex((l) => onKey.test(l));
  if (start < 0) return false;

  const inline = lines[start].replace(onKey, '').trim();
  if (inline) return inlineDeclaresDispatch(inline);

  let indent: number | null = null;
  let isList = false;
  let found = false;
  for (const line of lines.slice(start + 1)) {
    if (!line) continue;
    // The next top-level key ends the `on:` block; a list item may sit at column 0.
    if (!/^[\s-]/.test(line)) break;
    const child = line.trimStart();
    const current = line.length - child.length;
    if (indent === null) {
      indent = current;
      isList = child.startsWith('-');
    }
    // Deeper lines are branch/path values, not triggers.
    if (current !== indent) continue;
    // A flow collection opened on its own line is not a layout this reads.
    if (child.startsWith('[') || child.startsWith('{')) return false;
    // In a mapping, a `-` at the same indent is the previous key's list value.
    found ||= isList
      ? /^-\s+(['"]?)workflow_dispatch\1$/.test(child)
      : /^(['"]?)workflow_dispatch\1\s*:(?=\s|$)/.test(child);
  }
  return found;
}
