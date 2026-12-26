/**
 * StatusSections
 *
 * The shared pieces of a status answer: the section shape, the per-section
 * failure guard and the line formats every focus uses. Not responsible for
 * choosing what an answer contains — see status-answer.ts.
 */
import type { StatusFocus } from './status-intent';
import { MAX_TRANSITIONS } from './status-source';
import type { StatusSource, StatusTask, StatusTransition, ThemeSlots } from './status-source';
import { getGithubOutageSnapshot } from '../../workflow/github-outage/state';
import { maskStringValue } from '../../observability/decision-trace/mask';

export type StatusSectionKey =
  | 'slots'
  | 'awaitingCi'
  | 'awaitingApproval'
  | 'task'
  | 'agent'
  | 'hold'
  | 'questions'
  | 'ci'
  | 'bounces'
  | 'bounceRate'
  | 'unreadNotices'
  | 'dailyReport';

export interface StatusSection {
  key: StatusSectionKey;
  lines: string[];
  /** The read behind this section failed. / 取得失敗 */
  failed?: boolean;
  /** Caveats: what could not be checked, and definitions. / 注記 */
  notes?: string[];
}

export interface StatusAnswer {
  focus: StatusFocus;
  taskId: number | null;
  sections: StatusSection[];
  checkedAt: string;
}

/** Said when the cycle log cannot be read. */
export const CYCLE_LOG_UNAVAILABLE = 'サイクルログを読めませんでした（PR との重なりは未確認）';
export const FETCH_FAILED = '取得に失敗しました';
export const DAY_MS = 86_400_000;

/** CI-related transition causes and how each reads. */
export const CI_LABELS: Record<string, string> = {
  auto_merge_success: '通過・マージ済み',
  ci_repair: 'CI 失敗・修正中',
  auto_merge_failed: 'マージ失敗',
  auto_merge_blocked: 'マージ保留',
  auto_merge_recovered: '回復',
  auto_merge_conflict_local_merged: '競合を手元で合わせて push 済み',
};
export const CI_CONFLICT_PREFIX = 'auto_merge_conflict';

export const DIRECTION_TEXT = {
  down: '減っている',
  up: '増えている',
  flat: '横ばい',
  insufficient: '判断できる件数がありません',
} as const;

/** "#id 題名（段階: x）". */
export function taskLabel(t: StatusTask): string {
  return `#${t.id} ${t.title}（状態: ${t.status} / 段階: ${t.workflowStatus ?? 'なし'}）`;
}

/** How each ThemeAutoRun status reads. An unknown value is shown as it is. */
const THEME_STATUS_LABELS: Record<string, string> = {
  running: '実行中',
  paused: '一時停止中',
  stopping: '停止処理中',
};

/** Most characters of a theme's last error a slots line shows (the same cut as `reasonOf`). */
export const LAST_ERROR_MAX_CHARS = 120;

// NOTE: shapes the shared maskStringValue lets through, applied to the last
// error only. That line is saved to the conversation space with the status
// card, so a leak there outlives the answer (fix1, review should-fix). Kept
// here rather than in decision-trace/mask.ts, whose other callers (audit
// records, error capture, plan deviation) would change what they persist.
// NOTE: these run BEFORE the shared mask. Each is a superset of a shared
// shape (sk- with hyphens, every ghp_ length), so running the shared one first
// would cut a key mid-way and leave its tail ("sk-<20>-tail" → "[REDACTED]-tail").
const LAST_ERROR_TOKEN_RES: RegExp[] = [
  // sk-proj-… / sk-ant-api03-…: the shared /sk-[A-Za-z0-9]{20,}/ stops at the first hyphen.
  /sk-[A-Za-z0-9_-]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  // gho_ / ghu_ / ghs_ / ghr_, and ghp_ of a length other than 36.
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
];

// NOTE: runs AFTER the shared mask. Run first, it took the "Bearer" of
// "token: Bearer x" as the value and left x, which the shared Bearer rule then
// no longer saw (fix2, rereview must-fix). After it, "token: [REDACTED]" is
// matched again and stays "[REDACTED]". The value is a quoted string (spaces
// allowed), or an optional auth scheme plus one word, so "token: Basic x" and
// password="a b" lose the whole value. The name may be quoted ("api_key": …).
// The name stays; only the value is replaced.
// NOTE: after a scheme the value may itself be name=value pairs
// ('Token token="x"', 'Digest username="u", response="x"'). With only a bare
// word there, "token=" was taken as the value and the quoted secret was left
// (fix3, rereview2 must-fix), so every comma-joined pair is taken whole.
// NOTE: a pair's name may be an earlier "[REDACTED]": the shared Bearer rule
// takes "Bearer token" of 'Bearer token="x"' and leaves '[REDACTED]="x"'
// (fix4, rereview3 must-fix).
// NOTE: spaces around "=" are allowed for an unquoted value too. fix4 required
// it to follow "=" directly, which left x of 'token= x' (rereview4 must-fix).
// Known limit, accepted: "Basic dXNl= denied" reads as a pair and masks
// "denied" as well; that over-masks but never leaks.
const QUOTED = String.raw`"[^"\n]*"|'[^'\n]*'`;
const BARE = String.raw`[^\s"'&,;]+`;
const PARAM = String.raw`(?:[A-Za-z0-9_-]+|\[REDACTED\])\s*=\s*(?:${QUOTED}|${BARE})`;
const PARAMS = String.raw`${PARAM}(?:\s*,\s*${PARAM})*`;
const SCHEME_VALUE = String.raw`(?:Bearer|Basic|Token|Digest)\s+(?:${PARAMS}|${QUOTED}|${BARE})`;
const LAST_ERROR_NAMED_VALUE_RE = new RegExp(
  String.raw`\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|apikey|authorization))(["']?\s*[=:]\s*)(?:${QUOTED}|${SCHEME_VALUE}|${PARAMS}|${BARE})`,
  'gi',
);
// A value an earlier step orphaned with no secret-shaped name in front
// ('GET /x [REDACTED]="x"', '[REDACTED] = x'). "=" after a redaction is a
// strong enough sign that spaces around it are allowed here.
const LAST_ERROR_ORPHAN_VALUE_RE = new RegExp(
  String.raw`\[REDACTED\]\s*=\s*(?:${QUOTED}|${BARE})(?:\s*,\s*${PARAM})*`,
  'g',
);

// NOTE: the steps are repeated until the text stops changing, because each
// step can leave a shape only another step catches (fix4: three rounds of
// order fixes). "[REDACTED]" is a fixed point of every step, so two passes
// settle every case the tests know; the cap only bounds a runaway.
const LAST_ERROR_MAX_PASSES = 3;

/** One pass of every masking step, in order. */
function maskLastErrorOnce(text: string): string {
  let masked = text;
  for (const re of LAST_ERROR_TOKEN_RES) masked = masked.replace(re, '[REDACTED]');
  masked = maskStringValue(masked).masked;
  masked = masked.replace(LAST_ERROR_NAMED_VALUE_RE, '$1$2[REDACTED]');
  return masked.replace(LAST_ERROR_ORPHAN_VALUE_RE, '[REDACTED]');
}

/** The last error with secret-shaped values replaced, before any cut. */
function maskLastError(text: string): string {
  let masked = text;
  for (let pass = 0; pass < LAST_ERROR_MAX_PASSES; pass += 1) {
    const next = maskLastErrorOnce(masked);
    if (next === masked) break;
    masked = next;
  }
  return masked;
}

/**
 * "テーマ「名前」（一時停止中）" — the prefix of every slots line of a theme, so
 * a paused theme never reads as a running one, not even on an empty slot.
 *
 * @param theme - The theme's auto-run / テーマの自動実行
 * @returns The prefix / 行の頭
 */
export function themeHeading(theme: Pick<ThemeSlots, 'themeName' | 'status'>): string {
  const label = THEME_STATUS_LABELS[theme.status] ?? `状態: ${theme.status}`;
  return `テーマ「${theme.themeName}」（${label}）`;
}

/**
 * The theme's own line: processed count, and the last error when there is one.
 *
 * @param theme - The theme's auto-run / テーマの自動実行
 * @returns One line / 1行
 */
export function themeSummaryLine(theme: ThemeSlots): string {
  // NOTE: masked before the cut, as status-inquiry does: a cut secret no longer matches.
  const error = maskLastError(theme.lastError ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const shown =
    error.length > LAST_ERROR_MAX_CHARS ? `${error.slice(0, LAST_ERROR_MAX_CHARS)}…` : error;
  return `${themeHeading(theme)}: 処理済み ${theme.processedCount}件${shown ? ` — 最終エラー: ${shown}` : ''}`;
}

export function reasonOf(metadata: string | null): string {
  try {
    const m = JSON.parse(metadata ?? '{}') as { reason?: unknown };
    return typeof m.reason === 'string' ? m.reason.slice(0, 120) : '';
  } catch {
    return '';
  }
}

export function hhmm(d: Date): string {
  // JST, the operator's clock.
  return new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
}

/** One CI result line. */
export function ciLine(r: StatusTransition): string {
  // An exact label wins over the prefix: not every conflict cause is a failure.
  const label =
    CI_LABELS[r.cause ?? ''] ??
    (r.cause?.startsWith(CI_CONFLICT_PREFIX) ? 'マージ失敗または保留（競合）' : r.cause);
  const reason = reasonOf(r.metadata);
  return `#${r.taskId} ${label}${reason ? `: ${reason}` : ''}（${hhmm(r.createdAt)}）`;
}

export async function section(
  key: StatusSectionKey,
  build: () => Promise<Omit<StatusSection, 'key'>>,
): Promise<StatusSection> {
  try {
    return { key, ...(await build()) };
  } catch {
    return { key, lines: [FETCH_FAILED], failed: true };
  }
}

export const ciQuery = (since: Date, taskId?: number) => ({
  since,
  ...(taskId !== undefined ? { taskId } : {}),
  causes: Object.keys(CI_LABELS),
  causePrefixes: [CI_CONFLICT_PREFIX],
});

/**
 * Task 1731: the tasks the GitHub outage gate holds or re-checks, so Rapi can say WHY a PR waits.
 *
 * @returns One line per waiting task, or none / 待っているタスクの行
 */
export function githubOutageLines(): string[] {
  const { waiting, publishWaits } = getGithubOutageSnapshot();
  return [
    ...waiting.map((w) =>
      w.phase === 'rechecking'
        ? `GitHub の復旧後の確かめ直し中: #${w.taskId} PR #${w.prNumber}`
        : `GitHub の障害で待っています（${w.kind === 'outage' ? '障害中' : '障害の疑い'}、${hhmm(new Date(w.episodeStartedAt))} から）: #${w.taskId} PR #${w.prNumber}`,
    ),
    // Task 1732: a publication wait may have no PR yet.
    ...publishWaits.map(
      (w) =>
        `GitHub の障害で待っています（公開待ち、${hhmm(new Date(w.since))} から）: #${w.taskId}`,
    ),
  ];
}

export async function awaitingCi(
  source: StatusSource,
  themesIn: Awaited<ReturnType<StatusSource['listActiveThemes']>> | null,
) {
  return section('awaitingCi', async () => {
    const themes = themesIn ?? (await source.listActiveThemes());
    const waits = (await Promise.all(themes.map((t) => source.listAwaitingCi(t.themeId)))).flat();
    return {
      lines: [
        ...githubOutageLines(),
        ...(waits.length
          ? waits.map((w) => `CI 待ち: #${w.taskId} ${w.title}（${hhmm(new Date(w.since))} から）`)
          : ['CI 待ちのタスクはありません']),
      ],
    };
  });
}

/** How each approval-wait cause reads. */
const APPROVAL_WAIT_LABELS: Record<
  Awaited<ReturnType<StatusSource['listAwaitingApproval']>>[number]['cause'],
  string
> = {
  plan_growth_hold: '計画の作り直しが上限',
  plan_forbidden_change_hold: '人の確認が必要な変更',
  manual_plan_rejected: '却下され改訂待ち',
  manual_approval: '手動の承認待ち',
};

export async function awaitingApproval(
  source: StatusSource,
  themesIn: Awaited<ReturnType<StatusSource['listActiveThemes']>> | null,
) {
  return section('awaitingApproval', async () => {
    const themes = themesIn ?? (await source.listActiveThemes());
    // A slot holder already shows in the slots section.
    const held = new Set(themes.flatMap((t) => [t.currentTaskId, ...t.companionTaskIds]));
    const waits = (await source.listAwaitingApproval()).filter((w) => !held.has(w.taskId));
    return {
      lines: waits.length
        ? waits.map((w) => {
            const detail = w.detail ? `: ${w.detail.slice(0, 120)}` : '';
            return `承認待ち: #${w.taskId} ${w.title} — ${APPROVAL_WAIT_LABELS[w.cause]}${detail}（${hhmm(new Date(w.since))} から）`;
          })
        : ['承認待ちのタスクはありません'],
    };
  });
}

/**
 * The note a transition read needs when it came back at its ceiling: the
 * source kept the newest rows, so older ones are missing (verify R4).
 *
 * @param rows - What the read returned / 読み取った遷移
 * @returns The note, or none / 注記
 */
export function incompleteNotes(rows: readonly unknown[]): string[] {
  return rows.length >= MAX_TRANSITIONS
    ? [`遷移が上限の${MAX_TRANSITIONS}件に達しました。古い分は数えておらず、集計は不完全です`]
    : [];
}
