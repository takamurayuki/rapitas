/**
 * Viewpoint Shadow Report
 *
 * Prints, per review round of one task, the production findings next to the
 * `issue` rows of each viewpoint shadow seat. Does NOT judge whether a shadow
 * finding equals a production one — a person reads the table.
 * Usage: bun run scripts/analysis/viewpoint-shadow-report.ts <taskId> [--base-url <url>]
 */
import {
  fetchJuryRunIds,
  fetchShadowRecords,
  type StoredShadowRecord,
} from './viewpoint-shadow-report-fetch';
import type { FetchLike } from './implementer-token-usage-fetch';
import { VIEWPOINT_SEATS } from '../../services/agents/verification/viewpoint-shadow/viewpoint-shadow-types';

const CELL_MAX = 200;

export interface Round {
  reviewedAt: string;
  diffFingerprint: string;
  juryRunId: number | null;
  records: StoredShadowRecord[];
}

interface Extras {
  unreadable: number;
  juryNote: string | null;
}

/**
 * Bundle records into rounds: one round = one (fingerprint, reviewedAt) pair.
 *
 * @param records - Valid records of one task / 1タスクの記録
 * @param byFingerprint - Production review ids by fingerprint / 指紋から本番記録の id
 * @returns Rounds, oldest first / 古い順の周回
 */
export function groupRounds(
  records: StoredShadowRecord[],
  byFingerprint: Map<string, number>,
): Round[] {
  const rounds = new Map<string, Round>();
  for (const record of records) {
    const key = `${record.diffFingerprint}\u0000${record.reviewedAt}`;
    const round = rounds.get(key) ?? {
      reviewedAt: record.reviewedAt,
      diffFingerprint: record.diffFingerprint,
      juryRunId: null,
      records: [],
    };
    round.records.push(record);
    rounds.set(key, round);
  }
  for (const round of rounds.values()) {
    const own = round.records.find((r) => typeof r.juryRunId === 'number')?.juryRunId ?? null;
    round.juryRunId = own ?? byFingerprint.get(round.diffFingerprint) ?? null;
  }
  return [...rounds.values()].sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt));
}

/** One table cell: no pipes or line breaks, cut at CELL_MAX characters. */
function cell(value: unknown): string {
  const text = String(value ?? '')
    // NOTE: Backslash first — otherwise a literal `\|` in the input would un-escape the pipe that follows.
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > CELL_MAX ? `${text.slice(0, CELL_MAX)}…` : text;
}

function table(header: string[], rows: string[][]): string[] {
  return [
    `| ${header.join(' | ')} |`,
    `|${header.map(() => ' --- ').join('|')}|`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ];
}

function findingText(finding: Record<string, unknown>): string {
  for (const key of ['summary', 'title', 'message', 'description']) {
    if (typeof finding[key] === 'string') return finding[key] as string;
  }
  return JSON.stringify(finding);
}

/** Keep the newest record per seat; a second record for a seat is noted, never shown twice. */
function latestPerSeat(records: StoredShadowRecord[], notes: string[]): StoredShadowRecord[] {
  const latest = new Map<string, StoredShadowRecord>();
  for (const record of records) {
    const kept = latest.get(record.seat);
    if (kept) notes.push(`${record.seat}: 同じ席の記録が重複（eventId の新しい方を表示）`);
    if (!kept || record.eventId > kept.eventId) latest.set(record.seat, record);
  }
  return [...latest.values()];
}

function renderRound(index: number, round: Round): string[] {
  const out = [
    `## 周回 ${index + 1}`,
    '',
    `- reviewedAt: ${round.reviewedAt}`,
    `- diffFingerprint: ${round.diffFingerprint || '(空)'}`,
    `- juryRunId: ${round.juryRunId ?? 'null'}`,
    '',
  ];
  const notes: string[] = [];
  const production = round.records[0].productionFindings;
  const first = JSON.stringify(production);
  if (round.records.some((r) => JSON.stringify(r.productionFindings) !== first)) {
    notes.push('席間で本番の指摘が不一致（先頭の記録を表示）');
  }
  if (production.length === 0) out.push('本番の指摘: なし', '');
  else {
    out.push(
      '本番の指摘',
      '',
      ...table(
        ['severity', 'kind', 'summary'],
        production.map((f) => [cell(f.severity), cell(f.kind ?? f.category), cell(findingText(f))]),
      ),
      '',
    );
  }
  const issueRows: string[][] = [];
  const present = new Set<string>();
  for (const record of latestPerSeat(round.records, notes)) {
    if (record.seat !== 'all') present.add(record.seat);
    if (record.outcome !== 'complete') {
      notes.push(
        `${record.seat}: ${record.outcome}${record.reason ? `（${cell(record.reason)}）` : ''}`,
      );
      continue;
    }
    for (const row of record.rows) {
      if (row.verdict !== 'issue') continue;
      issueRows.push([
        record.seat,
        cell(row.target),
        cell(row.severity),
        cell(row.summary),
        cell(row.evidence),
      ]);
    }
  }
  const skipped = round.records.some((r) => r.outcome === 'skipped');
  if (!skipped && present.size < VIEWPOINT_SEATS.length) {
    notes.push(`席が 3 未満（${present.size} 席のみ記録あり）`);
  }
  if (issueRows.length === 0) out.push('各席の issue: なし', '');
  else {
    out.push(
      '各席の issue',
      '',
      ...table(['seat', 'target', 'severity', 'summary', 'evidence'], issueRows),
      '',
    );
  }
  if (notes.length) out.push('注記', '', ...notes.map((n) => `- ${n}`), '');
  return out;
}

/**
 * Build the Markdown report.
 *
 * @param taskId - Task id / タスク番号
 * @param rounds - Rounds from {@link groupRounds} / 周回
 * @param extras - Unreadable count and lookup note / 読めない件数と注記
 * @returns Markdown text / Markdown 本文
 */
export function renderReport(taskId: number, rounds: Round[], extras: Extras): string {
  const out = [`# 観点別の影の記録: タスク ${taskId}`, ''];
  if (rounds.length === 0) out.push('記録なし', '');
  rounds.forEach((round, i) => out.push(...renderRound(i, round)));
  if (extras.unreadable > 0) out.push(`読めない記録: ${extras.unreadable} 件`, '');
  if (extras.juryNote) out.push(extras.juryNote, '');
  return out.join('\n');
}

/**
 * Read the command line.
 *
 * @param argv - Arguments after the script path / スクリプト以降の引数
 * @returns Task id and backend origin / タスク番号と起点
 * @throws {Error} When the task id is missing or not a positive integer, or an option has no value / 不正な引数
 */
export function parseArgs(argv: string[]) {
  const i = argv.indexOf('--base-url');
  let baseUrl = 'http://127.0.0.1:3001';
  if (i !== -1) {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error('--base-url needs a value');
    baseUrl = next;
  }
  const raw = argv.find((a, idx) => !a.startsWith('--') && (i === -1 || idx !== i + 1));
  const taskId = Number(raw);
  if (raw === undefined || !Number.isInteger(taskId) || taskId < 1) {
    throw new Error(
      'usage: viewpoint-shadow-report <taskId> [--base-url <url>] (taskId: positive integer)',
    );
  }
  return { taskId, baseUrl };
}

/**
 * Fetch, bundle and print the report.
 *
 * @param argv - Command line options / コマンドライン引数
 * @param fetchFn - GET implementation / 取得関数
 * @param write - Output sink / 出力先
 * @throws {Error} When the read is incomplete / 取得が不完全な場合
 */
export async function main(
  argv: string[],
  fetchFn: FetchLike = fetch as unknown as FetchLike,
  write: (text: string) => void = (text) => process.stdout.write(text),
): Promise<void> {
  const { taskId, baseUrl } = parseArgs(argv);
  const { records, unreadable } = await fetchShadowRecords(baseUrl, taskId, fetchFn);
  const jury = await fetchJuryRunIds(baseUrl, taskId, fetchFn);
  write(
    `${renderReport(taskId, groupRounds(records, jury.byFingerprint), { unreadable, juryNote: jury.note })}\n`,
  );
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
