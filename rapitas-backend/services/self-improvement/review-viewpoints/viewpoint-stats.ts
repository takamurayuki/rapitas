/**
 * review-viewpoints/viewpoint-stats
 *
 * Findings, injections and recurrences per viewpoint type, the daily self-verify
 * misses, the stalled types and the daily report section (task 1586). Pure.
 */
import { localDateStamp } from '../../reporting/daily-report-core';
import {
  LEARNED_PREFIX,
  type ViewpointInjection,
  type ViewpointObservation,
} from './viewpoint-catalog';
import { describeViewpoint } from './viewpoint-select';

const DAY = 86_400_000;
const STALL_WINDOW_DAYS = 14;
const STALL_MIN_INJECTED = 3;
const STALL_MIN_RECURRED = 2;
const MISS_DAYS = 7;
const MAX_ROWS = 15;

/** Counts of one type. */
export interface ViewpointStat {
  typeId: string;
  name: string;
  findings: number;
  injectedTasks: number;
  recurredTasks: number;
  recurredFindings: number;
}

/** A type whose recurrence rate is not falling. */
export interface StalledViewpoint {
  typeId: string;
  injected: number;
  recurred: number;
  previousInjected: number;
  previousRecurred: number;
}

/** Self-verify misses of one day and type. */
export interface DailyMiss {
  date: string;
  typeId: string;
  misses: number;
}

const byTime = (rows: readonly ViewpointObservation[]) =>
  [...rows].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

/** Findings of a task that came after the viewpoint was shown to it. */
function recurrences(
  observations: readonly ViewpointObservation[],
  injection: ViewpointInjection,
  until?: Date,
): ViewpointObservation[] {
  return observations.filter(
    (o) =>
      o.taskId === injection.taskId &&
      o.typeId === injection.typeId &&
      o.occurredAt > injection.injectedAt &&
      (!until || new Date(o.occurredAt) <= until),
  );
}

/**
 * Per-type counts, most findings first.
 *
 * @param observations - Findings / 指摘
 * @param injections - Earliest injection per task and type / 注入
 * @returns Stats / 型ごとの集計
 */
export function viewpointStats(
  observations: readonly ViewpointObservation[],
  injections: readonly ViewpointInjection[],
): ViewpointStat[] {
  const rows = byTime(observations);
  const types = new Set(rows.map((o) => o.typeId));
  return [...types]
    .map((typeId) => {
      const mine = rows.filter((o) => o.typeId === typeId);
      const shown = injections.filter((i) => i.typeId === typeId);
      const again = shown.map((i) => recurrences(mine, i));
      return {
        typeId,
        name: describeViewpoint(typeId, mine).name,
        findings: mine.length,
        injectedTasks: new Set(shown.map((i) => i.taskId)).size,
        recurredTasks: again.filter((r) => r.length > 0).length,
        recurredFindings: again.reduce((n, r) => n + r.length, 0),
      };
    })
    .sort((a, b) => b.findings - a.findings || a.typeId.localeCompare(b.typeId));
}

/**
 * Types whose recurrence rate did not fall between the previous 14 days and the
 * latest 14, with enough injections in both to judge.
 *
 * @param observations - Findings / 指摘
 * @param injections - Injections / 注入
 * @param now - Current time / 現在時刻
 * @returns Stalled types / 再発が減らない型
 */
export function stalledViewpoints(
  observations: readonly ViewpointObservation[],
  injections: readonly ViewpointInjection[],
  now: Date,
): StalledViewpoint[] {
  const edge = new Date(now.getTime() - STALL_WINDOW_DAYS * DAY);
  const start = new Date(edge.getTime() - STALL_WINDOW_DAYS * DAY);
  const window = (typeId: string, from: Date, to: Date) => {
    const shown = injections.filter((i) => {
      const at = new Date(i.injectedAt);
      return i.typeId === typeId && at > from && at <= to;
    });
    return {
      injected: shown.length,
      recurred: shown.filter((i) => recurrences(observations, i, to).length > 0).length,
    };
  };
  const out: StalledViewpoint[] = [];
  for (const typeId of new Set(injections.map((i) => i.typeId))) {
    const recent = window(typeId, edge, now);
    const previous = window(typeId, start, edge);
    if (recent.injected < STALL_MIN_INJECTED || recent.recurred < STALL_MIN_RECURRED) continue;
    if (previous.injected === 0) continue;
    if (recent.recurred / recent.injected < previous.recurred / previous.injected) continue;
    out.push({
      typeId,
      ...recent,
      previousInjected: previous.injected,
      previousRecurred: previous.recurred,
    });
  }
  return out.sort((a, b) => b.recurred - a.recurred || a.typeId.localeCompare(b.typeId));
}

/**
 * Self-verify misses per local day and type over the last week; one rejection
 * counts once per type and day.
 *
 * @param observations - Findings / 指摘
 * @param now - Current time / 現在時刻
 * @returns Newest day first / 新しい日が先
 */
export function dailyMisses(observations: readonly ViewpointObservation[], now: Date): DailyMiss[] {
  const days = new Set(
    Array.from({ length: MISS_DAYS }, (_, i) => localDateStamp(new Date(now.getTime() - i * DAY))),
  );
  const seen = new Map<string, Set<string>>();
  for (const o of observations) {
    if (!o.selfVerifyMiss) continue;
    const date = localDateStamp(new Date(o.occurredAt));
    if (!days.has(date)) continue;
    const key = `${date}|${o.typeId}`;
    seen.set(key, (seen.get(key) ?? new Set()).add(o.reasonKey));
  }
  return [...seen]
    .map(([key, reasons]) => {
      const [date, typeId] = key.split('|') as [string, string];
      return { date, typeId, misses: reasons.size };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.typeId.localeCompare(b.typeId));
}

const row = (cells: Array<string | number>) =>
  `| ${cells.map((c) => String(c).replace(/\|/g, '／')).join(' | ')} |`;

/**
 * The daily report section.
 *
 * @param p - Stats, misses and stalled types / 集計
 * @returns Markdown / Markdown の節
 */
export function formatViewpointSection(p: {
  stats: readonly ViewpointStat[];
  misses: readonly DailyMiss[];
  stalled: readonly StalledViewpoint[];
}): string {
  const head = '## 過去に指摘された観点';
  if (p.stats.length === 0) return `${head}\n\n記録された指摘はありません。`;
  const name = (typeId: string) => p.stats.find((s) => s.typeId === typeId)?.name ?? typeId;
  const total = (rows: readonly ViewpointStat[]) => rows.reduce((n, s) => n + s.findings, 0);
  const learned = p.stats.filter((s) => s.typeId.startsWith(LEARNED_PREFIX));
  const lines = [
    head,
    '',
    `直近90日の指摘 ${total(p.stats)}件（うち一覧外の型 ${total(learned)}件）。` +
      '再発は、観点を入れたタスクで同じ型が後から指摘されたものです。',
    '',
    row(['型', '指摘', '注入タスク', '再発（タスク/件）']),
    row(['---', '---', '---', '---']),
  ];
  for (const s of p.stats.slice(0, MAX_ROWS)) {
    // A learned type seen once cannot show a trend; never read it as improved.
    const once = s.typeId.startsWith(LEARNED_PREFIX) && s.findings === 1;
    const again = once ? '判定不能' : `${s.recurredTasks}/${s.recurredFindings}`;
    lines.push(row([s.name, s.findings, s.injectedTasks, again]));
  }
  if (p.stats.length > MAX_ROWS) lines.push('', `ほか ${p.stats.length - MAX_ROWS} 型。`);
  if (p.misses.length > 0) {
    lines.push('', '### 日ごとの自己検証の見落とし（直近7日）', '');
    lines.push(row(['日付', '型', '件数']), row(['---', '---', '---']));
    for (const m of p.misses) lines.push(row([m.date, name(m.typeId), m.misses]));
  }
  if (p.stalled.length > 0) {
    lines.push('', '### 文言を見直す候補（再発が減らない型）', '');
    for (const s of p.stalled) {
      lines.push(
        `- ${name(s.typeId)}: 直近14日 ${s.recurred}/${s.injected}、前の14日 ${s.previousRecurred}/${s.previousInjected}`,
      );
    }
  }
  return lines.join('\n');
}
