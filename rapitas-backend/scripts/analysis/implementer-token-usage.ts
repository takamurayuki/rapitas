#!/usr/bin/env bun
/**
 * implementer-token-usage.ts
 *
 * Reads per-execution usage, execution logs and stored prompts over HTTP GET and
 * prints Markdown tables to stdout (counts only, never prompt or log text). It
 * writes nothing; docs/research/implementer-token-usage.md is written by hand.
 *
 * Usage: bun run scripts/analysis/implementer-token-usage.ts
 *          [--base-url http://127.0.0.1:3001] [--days 7] [--to <ISO time>]
 */
import {
  aggregateUsage,
  summarizePrompts,
  type Distribution,
} from './implementer-token-usage-aggregate';
import { classifyRun, estimateSavings, parseToolLines } from './implementer-token-usage-classify';
import {
  fetchLogs,
  fetchPrompts,
  fetchUsage,
  type FetchLike,
} from './implementer-token-usage-fetch';

const DAY_MS = 86_400_000;
// Rows before the window are needed to subtract a session's earlier totals.
const LOOKBACK_DAYS = 14;
const THEMES: Record<number, string> = {
  1: 'rapitas',
  49: 'rapitas',
  35: 'TempoRaid',
  18: 'trendline',
};
const VERDICT_LABEL = {
  cumulative: '累計（増分を主にする）',
  'not-confirmed': '累計と確認できない（行の値を主にする）',
  undetermined: '判定不能（行の値を主にする）',
};

const num = (value: number | null) =>
  value === null ? '-' : Math.round(value).toLocaleString('en-US');
const percent = (part: number, whole: number) =>
  whole ? `${((part / whole) * 100).toFixed(1)}%` : '-';
const dist = (d: Distribution, empty: string) =>
  d.count ? `${d.count} / ${num(d.median)} / ${num(d.p90)}` : empty;

function table(header: string[], rows: Array<Array<string | number>>): void {
  console.log(`\n| ${header.join(' | ')} |`);
  console.log(`|${header.map(() => ' --- ').join('|')}|`);
  for (const row of rows) console.log(`| ${row.join(' | ')} |`);
}

/**
 * Read the command line options.
 *
 * @param argv - Arguments after the script path / スクリプト以降の引数
 * @returns Backend origin, window length and window end / 起点・日数・終了時刻
 * @throws {Error} When an option has no value or an unusable one / 値が無いか不正な場合
 */
export function parseArgs(argv: string[]) {
  const value = (name: string) => {
    const i = argv.indexOf(name);
    if (i === -1) return undefined;
    const next = argv[i + 1];
    // NOTE: Falling back to the default here would report a window nobody asked for.
    if (next === undefined || next.startsWith('--')) throw new Error(`${name} needs a value`);
    return next;
  };
  const days = Number(value('--days') ?? '7');
  const to = new Date(value('--to') ?? Date.now());
  if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a positive integer');
  if (Number.isNaN(to.getTime())) throw new Error('--to must be an ISO date time');
  return { baseUrl: value('--base-url') ?? 'http://127.0.0.1:3001', days, to };
}

/**
 * Read the backend and print the report tables.
 *
 * @param argv - Command line options / コマンドライン引数
 * @param get - GET implementation, replaced by tests / 取得関数
 * @throws {Error} When an option is invalid or a read is incomplete / 引数不正か取得不完全の場合
 */
export async function main(
  argv: string[],
  get: FetchLike = (url) => fetch(url, { signal: AbortSignal.timeout(60_000) }),
): Promise<void> {
  const { baseUrl, days, to } = parseArgs(argv);
  const from = new Date(to.getTime() - days * DAY_MS);
  const lookback = new Date(from.getTime() - LOOKBACK_DAYS * DAY_MS);

  const usage = await fetchUsage(baseUrl, lookback, to, get);
  const result = aggregateUsage(usage.rows, { from, to });
  const { excluded } = result;

  console.log(`## 期間と件数\n`);
  console.log(`- 期間: ${from.toISOString()} から ${to.toISOString()}（createdAt）`);
  console.log(`- 取得開始: ${lookback.toISOString()}、取得件数 ${usage.rows.length}`);
  console.log(`- ツール記録の開始: ${usage.recordingSince}`);
  const excludedTotal = excluded.unfinished + excluded.otherRole + excluded.noStart;
  console.log(
    `- 期間内 ${result.windowCount} = 対象 ${result.targets.length} + 除外 ${excludedTotal}` +
      `（実行中 ${excluded.unfinished}、役割対象外 ${excluded.otherRole}、開始日時なし ${excluded.noStart}）`,
  );
  console.log(
    `- 対象のうち: 使用量が未記録 ${result.usageUnrecorded}、手数が未記録 ${result.turnsUnrecorded}、` +
      `ツール記録あり ${result.toolRecorded}`,
  );
  const themes = new Map<string, number>();
  for (const row of result.targets) {
    const theme = THEMES[row.themeId ?? -1] ?? 'その他';
    themes.set(theme, (themes.get(theme) ?? 0) + 1);
  }
  console.log(`- テーマ別の対象件数: ${[...themes].map(([k, v]) => `${k} ${v}`).join('、')}`);

  console.log(`\n## 累計の判定`);
  table(
    ['実行役', '組', '後が前以上', '判定'],
    [...result.verdicts].map(([agent, v]) => [
      agent,
      v.pairs || '実績なし',
      percent(v.nonDecreasing, v.pairs),
      VERDICT_LABEL[v.verdict],
    ]),
  );
  const { total, atMostFive } = result.codexLowCalls;
  console.log(
    `\n- codex の llmCallCount が5以下の行: ${atMostFive}/${total}（${percent(atMostFive, total)}）`,
  );

  console.log(`\n## 分布（件数 / 中央値 / 90パーセンタイル）`);
  table(
    ['役割', '実行役', 'モデル', '実行', '手数', 'キャッシュの読み込み', '使用量が未記録'],
    result.groups.map((g) => [
      g.role,
      g.agentType,
      g.model,
      g.runs,
      dist(g.turns, '未記録'),
      dist(g.cache, '未記録'),
      g.usageUnrecorded,
    ]),
  );
  table(
    ['役割', '実行役', 'モデル', '行の合算', '増分の合計'],
    result.groups.map((g) => [g.role, g.agentType, g.model, num(g.rowSum), num(g.incrementSum)]),
  );
  const { rework } = result;
  console.log(
    `\n- 差し戻し後の実行: ${rework.runs} 件、読み込み ${num(rework.tokens)}` +
      `（全体 ${num(rework.totalTokens)} の ${percent(rework.tokens, rework.totalTokens)}）`,
  );

  console.log(`\n## 道具の呼び出し（記録のある実行）`);
  table(
    ['役割', '実行', '読み取り', '検索', 'コマンド', '編集', 'その他'],
    result.toolTotals.map((t) => [t.role, t.runs, t.read, t.search, t.command, t.edit, t.other]),
  );

  type TopRun = (typeof result.top)[number] &
    ReturnType<typeof classifyRun> & { toolLines: number; shell: number };
  const top: TopRun[] = [];
  for (const row of result.top) {
    const calls = parseToolLines(await fetchLogs(baseUrl, row.id, get));
    const shell = calls.filter((c) => c.tool === 'Bash' || c.tool === 'PowerShell').length;
    top.push({ ...row, ...classifyRun({ ...row, calls }), toolLines: calls.length, shell });
  }
  const count = (value: number | null) => (value === null ? '未記録' : value);
  console.log(`\n## 上位20件`);
  table(
    [
      '実行',
      'タスク',
      '役割',
      'モデル',
      '読み込み',
      '手数',
      '出所',
      '読み直し',
      'テスト',
      '調べ直し',
      '差し戻し',
      '主因',
    ],
    top.map((r) => [
      r.id,
      r.taskId,
      r.role,
      r.modelName ?? 'モデル不明',
      num(r.cacheSelected),
      r.turns ?? '未記録',
      r.source,
      count(r.repeatReads),
      count(r.testRepeats),
      count(r.searches),
      r.isRework ? 'あり' : 'なし',
      r.primary,
    ]),
  );
  const tally = (values: string[]) =>
    [...new Set(values)].map((v) => `${v} ${values.filter((x) => x === v).length}`).join('、');
  console.log(`\n- 主因: ${tally(top.map((r) => r.primary))}`);
  console.log(`- 出所: ${tally(top.map((r) => r.source))}`);
  console.log(`- 差し戻しあり: ${top.filter((r) => r.isRework).length}/${top.length}`);
  console.log(
    `- 上位20件の読み込み合計: ${num(top.reduce((s, r) => s + (r.cacheSelected ?? 0), 0))}`,
  );
  const totalOf = (key: 'toolLines' | 'shell' | 'shellReads') =>
    top.reduce((s, r) => s + (r[key] ?? 0), 0);
  console.log(
    `- ログの道具の呼び出し ${totalOf('toolLines')} 回のうち、コマンド ${totalOf('shell')} 回、` +
      `うちファイルをシェルで読むコマンド ${totalOf('shellReads')} 回`,
  );
  const savings = estimateSavings(top);
  console.log(
    `- 回数と読み込みの上限見積もり: 読み直し ${savings.repeatReads.calls} 回 ${num(savings.repeatReads.tokens)}、` +
      `テスト ${savings.testRepeats.calls} 回 ${num(savings.testRepeats.tokens)}、` +
      `調べ直し ${savings.searches.calls} 回 ${num(savings.searches.tokens)}、` +
      `シェルでの読み取り ${savings.shellReads.calls} 回 ${num(savings.shellReads.tokens)}、` +
      `手数が無く除いた実行 ${savings.runsWithoutTurns}`,
  );

  const prompts = summarizePrompts(await fetchPrompts(baseUrl, from, to, get));
  console.log(`\n## 指示文の内訳（推定トークンの中央値 / 割合）`);
  console.log(`\n- 区切れず除いた指示文: ${prompts.excluded}`);
  for (const group of prompts.groups) {
    console.log(
      `\n### ${group.role} ${group.agentType}（${group.count} 件、全体の中央値 ${num(group.totalMedian)}）`,
    );
    table(
      ['部品', '中央値', '割合'],
      group.parts.map((p) => [p.part, num(p.median), percent(p.share, 1)]),
    );
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
