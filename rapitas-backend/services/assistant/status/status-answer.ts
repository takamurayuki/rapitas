/**
 * StatusAnswer
 *
 * ラピ's answer to "いま何が動いている？", "<id> はなぜ止まっている？",
 * "回答待ちの質問は？", "差し戻しは減っている？" and "CI はどうなった？",
 * composed from the database and the cycle log with no model in the path —
 * the facts in it are the ones the outside supervisor reads, not a
 * paraphrase of them (docs/design/rapi-supervisor.md, 事実はモデルを使わない).
 *
 * Every section is read on its own: a read that fails marks that section
 * failed and leaves the others, so "取得に失敗しました" and "ありません" are
 * never the same line.
 *
 * A numbered question also asks about the task's running agent, which records
 * the conversation (status-inquiry.ts) — the one write an answer makes.
 */
import { toBounceItem } from '../../self-improvement/bounce-breakdown';
import { BOUNCE_NUMERATOR_CAUSES } from './bounce-rate';
import {
  OVERLAP_EVENTS,
  HOLD_LOOKBACK_MS,
  describeHolds,
  failedReadNote,
  holdLine,
} from './status-hold';
import { digestQuestion, questionLines } from './status-questions';
import { bounces, ci } from './status-answer-metrics';
import { inquireStatus } from './status-inquiry';
import { dailyReport, unreadNotices } from './status-notices';
import {
  CYCLE_LOG_UNAVAILABLE,
  DAY_MS,
  awaitingApproval,
  awaitingCi,
  ciLine,
  ciQuery,
  reasonOf,
  section,
  taskLabel,
  themeHeading,
  themeSummaryLine,
  type StatusAnswer,
  type StatusSection,
} from './status-sections';
import type { StatusFocus } from './status-intent';
import type { CycleEvent, StatusSource, StatusTask } from './status-source';

export {
  CYCLE_LOG_UNAVAILABLE,
  type StatusAnswer,
  type StatusSection,
  type StatusSectionKey,
} from './status-sections';

async function running(
  source: StatusSource,
  events: CycleEvent[] | null,
): Promise<StatusSection[]> {
  const themes = await source.listActiveThemes().catch(() => null);
  const slots = await section('slots', async () => {
    if (!themes) throw new Error('themes');
    if (themes.length === 0) return { lines: ['動いている自動実行はありません'] };
    const ids = themes.flatMap((t) => [
      ...(t.currentTaskId ? [t.currentTaskId] : []),
      ...t.companionTaskIds,
    ]);
    const tasks = await source.getTasks(ids);
    const lines: string[] = [];
    // NOTE: a failed read is noted per task (verify R3); without it a slot
    // whose hold could not be read looked like a slot with no hold.
    const notes: string[] = events === null ? [CYCLE_LOG_UNAVAILABLE] : [];
    for (const theme of themes) {
      const order = [
        ...(theme.currentTaskId ? [theme.currentTaskId] : []),
        ...theme.companionTaskIds,
      ];
      // NOTE: every line carries the theme's status (nav85): without it a paused
      // theme's slots read exactly like a running one's.
      const head = themeHeading(theme);
      lines.push(themeSummaryLine(theme));
      if (order.length === 0) lines.push(`${head}: 枠は空いています`);
      for (const [i, id] of order.entries()) {
        const t = tasks.find((x) => x.id === id);
        const slot = i === 0 && theme.currentTaskId ? '先頭' : `${i + 1}件目`;
        if (!t) {
          lines.push(`${head}${slot}: #${id}（タスクが見つかりません）`);
          continue;
        }
        const holds = await describeHolds(source, t, events);
        notes.push(...holds.failed.map((f) => failedReadNote(t.id, f)));
        const why = holds.reasons.map(holdLine).join(' / ');
        lines.push(`${head}${slot}: ${taskLabel(t)}${why ? ` — ${why}` : ''}`);
      }
    }
    return { lines, ...(notes.length ? { notes } : {}) };
  });
  return [
    slots,
    await awaitingCi(source, themes),
    await awaitingApproval(source, themes),
    await unreadNotices(source),
    await dailyReport(source),
  ];
}

async function oneTask(
  source: StatusSource,
  id: number,
  events: CycleEvent[] | null,
  question: string,
): Promise<StatusSection[]> {
  let found: StatusTask | null = null;
  const head = await section('task', async () => {
    found = (await source.getTasks([id]))[0] ?? null;
    return { lines: [found ? taskLabel(found) : `#${id} のタスクは見つかりません`] };
  });
  const t = found as StatusTask | null;
  if (!t) return [head];
  const now = source.now();
  return [
    head,
    await section('agent', () => inquireStatus(source, { taskId: t.id, question })),
    await section('hold', async () => {
      const report = await describeHolds(source, t, events);
      const notes = [
        ...(report.cycleLogUnavailable ? [CYCLE_LOG_UNAVAILABLE] : []),
        ...report.failed.map((f) => failedReadNote(t.id, f)),
      ];
      return {
        lines: report.reasons.length ? report.reasons.map(holdLine) : ['保留の記録はありません'],
        ...(notes.length ? { notes } : {}),
      };
    }),
    ...(t.workflowStatus === 'awaiting_question'
      ? [
          await section('questions', async () => ({
            lines: questionLines(digestQuestion((await source.readQuestion(t.id)) ?? '')),
          })),
        ]
      : []),
    await section('ci', async () => {
      const rows = await source.listTransitions(ciQuery(new Date(now.getTime() - DAY_MS), t.id));
      return {
        lines: rows.length ? rows.slice(-3).map(ciLine) : ['直近24時間の CI の記録はありません'],
      };
    }),
    await section('bounces', async () => {
      const rows = await source.listTransitions({
        since: new Date(now.getTime() - 7 * DAY_MS),
        taskId: t.id,
        causes: BOUNCE_NUMERATOR_CAUSES,
      });
      return {
        lines: rows.length
          ? [
              `直近7日の差し戻し: ${rows.length}件`,
              ...rows
                .slice(-3)
                .map(
                  (r) =>
                    `${r.cause}（${toBounceItem(r.metadata, r.taskId).kind}）: ${reasonOf(r.metadata) || '理由の記録なし'}`,
                ),
            ]
          : ['直近7日の差し戻しはありません'],
      };
    }),
  ];
}

async function questions(source: StatusSource): Promise<StatusSection[]> {
  return [
    await section('questions', async () => {
      // NOTE: every waiting task (plan R4). A capped read with a "there are
      // more" note still left the 21st question unreachable from the chat.
      const waiting = await source.listTasksByWorkflowStatus('awaiting_question', { all: true });
      if (waiting.length === 0) return { lines: ['回答待ちの質問はありません'] };
      const lines: string[] = [];
      for (const t of waiting) {
        lines.push(`#${t.id} ${t.title}`);
        lines.push(
          ...questionLines(digestQuestion((await source.readQuestion(t.id)) ?? '')).map(
            (l) => `  ${l}`,
          ),
        );
      }
      return { lines };
    }),
  ];
}

/**
 * Answer one status question.
 *
 * @param source - Where to read from / 読み取り元
 * @param route - What the question is about, the task when it names one, and the
 *   sentence asked (kept on the inquiry record) / 問いの対象と入力文
 * @returns The answer, section by section / 節ごとの回答
 */
export async function answerStatus(
  source: StatusSource,
  route: { focus: StatusFocus; taskId: number | null; question?: string },
): Promise<StatusAnswer> {
  const now = source.now();
  const needsLog = route.focus === 'running' || route.focus === 'task';
  const events = needsLog
    ? await source
        .readCycleEvents(new Date(now.getTime() - HOLD_LOOKBACK_MS), OVERLAP_EVENTS)
        .catch(() => null)
    : [];
  let sections: StatusSection[];
  if (route.focus === 'task' && route.taskId !== null)
    sections = await oneTask(source, route.taskId, events, route.question ?? '');
  else if (route.focus === 'questions') sections = await questions(source);
  else if (route.focus === 'bounces') sections = await bounces(source);
  else if (route.focus === 'ci') sections = await ci(source);
  else sections = await running(source, events);
  return { focus: route.focus, taskId: route.taskId, sections, checkedAt: now.toISOString() };
}
