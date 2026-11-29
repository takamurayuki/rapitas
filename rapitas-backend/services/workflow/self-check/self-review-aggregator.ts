/**
 * self-review-aggregator
 *
 * The pure part of bundling the lens reviewers' findings (task 1587): the
 * higher model's prompt, the parsing of its reply and the binding of that reply
 * to the candidates it was given, so it cannot invent findings or locations.
 * Calls no model and reads no file (self-review-panel.ts does both).
 */
import {
  SCENARIO_PERSPECTIVES,
  type ScenarioPerspective,
} from '../../agents/verification/review-criteria';
import { normalizeFindingPath } from './self-review-evidence';
import { findingKey, type SelfReviewFinding } from './self-review-runner';

/** One reviewer finding, addressed by id so the aggregator can cite it. */
export type PanelCandidate = SelfReviewFinding & { id: string };

/** Counts where every candidate went: candidates = kept + merged + both drops. */
export interface PanelStats {
  candidates: number;
  kept: number;
  merged: number;
  droppedByAggregator: number;
  droppedByEvidence: number;
}

/** One aggregator group whose location matches one of its own sources. */
export interface AggregatedGroup {
  sources: string[];
  finding: SelfReviewFinding & { file: string; line: number };
}

/** The reply, with every candidate id it referred to. */
export interface ParsedAggregation {
  referenced: string[];
  groups: AggregatedGroup[];
}

const SEVERITIES = ['minor', 'major', 'blocker'] as const;
const MAX_TEXT = 400;

/**
 * Build the bundling prompt.
 *
 * @param candidates - Reviewer findings with ids / ID付きの指摘候補
 * @param diffText - Line-numbered diff / 行番号付きの差分
 * @returns Prompt text / プロンプト本文
 */
export function buildAggregatorPrompt(candidates: PanelCandidate[], diffText: string): string {
  const list = candidates
    .map((c) =>
      JSON.stringify({
        id: c.id,
        perspective: c.perspective,
        severity: c.severity,
        criterion: c.criterion,
        summary: c.summary,
        evidence: c.evidence,
        file: c.file ?? null,
        line: c.line ?? null,
      }),
    )
    .join('\n');
  return `複数の担当が同じ差分を別の観点で確かめました。指摘の候補を束ねてください。合否は決めません。

- 同じ抜けを指す候補は1つにまとめる。
- 差分で根拠を確かめられない候補は出力に含めない。
- 候補にない指摘を足さない。\`sources\` にはまとめた候補の id を必ず書く。
- \`file\` と \`line\` は、まとめた候補のいずれかの組をそのまま使う。
- 差分の行頭の「番号|」が、変更後のファイルの行番号です。

## 指摘の候補
${list}

## 差分
\`\`\`diff
${diffText}
\`\`\`

## 出力（JSON オブジェクトのみ）
{"findings":[{"sources":["c1"],"severity":"blocker"|"major"|"minor","perspective":"${SCENARIO_PERSPECTIVES.join('|')}","criterion":"受入基準N","summary":"何が抜けているか1文","evidence":"根拠","file":"path/to/file.ts","line":42}]}`;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim().slice(0, MAX_TEXT) : '';
}

/** The highest severity among the given ones. */
function worst(severities: SelfReviewFinding['severity'][]): SelfReviewFinding['severity'] {
  return SEVERITIES[Math.max(...severities.map((s) => SEVERITIES.indexOf(s)))]!;
}

function keyOf(f: Pick<SelfReviewFinding, 'perspective' | 'criterion' | 'paths'>, line: number) {
  // The line keeps one dismissal from clearing another finding of the same file.
  return `${findingKey(f)}|L${line}`;
}

function toGroup(item: Record<string, unknown>, sources: PanelCandidate[]): AggregatedGroup | null {
  const file = normalizeFindingPath(str(item.file));
  const line = typeof item.line === 'number' ? item.line : Number.NaN;
  const origin = sources.find((c) => c.file === file && c.line === line);
  if (!file || !origin) return null;
  const perspective = (SCENARIO_PERSPECTIVES as readonly string[]).includes(str(item.perspective))
    ? (str(item.perspective) as ScenarioPerspective)
    : origin.perspective;
  const severity = (SEVERITIES as readonly string[]).includes(str(item.severity))
    ? (str(item.severity) as SelfReviewFinding['severity'])
    : worst(sources.map((c) => c.severity));
  const criterion = str(item.criterion) || origin.criterion;
  const paths = [file, ...new Set(sources.flatMap((c) => c.paths).filter((p) => p !== file))];
  return {
    sources: sources.map((c) => c.id),
    finding: {
      key: keyOf({ perspective, criterion, paths }, line),
      perspective,
      scenarioId: origin.scenarioId,
      severity,
      criterion,
      summary: str(item.summary) || origin.summary,
      evidence: str(item.evidence) || origin.evidence,
      paths: paths.slice(0, 5),
      file,
      line,
    },
  };
}

/**
 * Parse the aggregator's reply and bind each group to its candidates: unknown
 * ids are ignored, and a group whose file/line is not one of its own sources'
 * is discarded (its ids still count as referenced).
 *
 * @param text - Raw model reply / モデルの応答
 * @param candidates - Candidates given to the model / 渡した候補
 * @returns Groups, or null when there is no JSON object with a findings array / 束ねた組（解析不能なら null）
 */
export function parseAggregatorReply(
  text: string,
  candidates: PanelCandidate[],
): ParsedAggregation | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = (JSON.parse(text.slice(start, end + 1)) as { findings?: unknown }).findings;
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const referenced = new Set<string>();
  const groups: AggregatedGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const ids = Array.isArray(record.sources) ? [...new Set(record.sources.map(str))] : [];
    const sources = ids.flatMap((id) => byId.get(id) ?? []);
    if (sources.length === 0) continue;
    for (const c of sources) referenced.add(c.id);
    const group = toGroup(record, sources);
    if (group) groups.push(group);
  }
  return { referenced: [...referenced], groups };
}

/**
 * Keep the groups whose location was verified, merge equal keys and count where
 * every candidate went. A candidate belongs to at most one finding.
 *
 * @param parsed - Parsed reply / 解析結果
 * @param candidates - Candidates given to the model / 渡した候補
 * @param hashes - Per group, the cited file's hash or null when the location does not exist / 組ごとのハッシュ
 * @returns Findings with `fileHash`, and the stats / 指摘と内訳
 */
export function finalizeAggregation(
  parsed: ParsedAggregation,
  candidates: PanelCandidate[],
  hashes: (string | null)[],
): { findings: SelfReviewFinding[]; stats: PanelStats } {
  const used = new Set<string>();
  const kept = new Map<string, SelfReviewFinding>();
  parsed.groups.forEach((group, i) => {
    const fileHash = hashes[i];
    const fresh = group.sources.filter((id) => !used.has(id));
    if (!fileHash || fresh.length === 0) return;
    for (const id of fresh) used.add(id);
    const existing = kept.get(group.finding.key);
    kept.set(
      group.finding.key,
      existing
        ? { ...existing, severity: worst([existing.severity, group.finding.severity]) }
        : { ...group.finding, fileHash },
    );
  });
  return {
    findings: [...kept.values()],
    stats: {
      candidates: candidates.length,
      kept: kept.size,
      merged: used.size - kept.size,
      droppedByAggregator: candidates.length - parsed.referenced.length,
      droppedByEvidence: parsed.referenced.length - used.size,
    },
  };
}
