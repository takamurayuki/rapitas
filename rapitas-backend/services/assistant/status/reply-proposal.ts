/**
 * ReplyProposal
 *
 * Reads "<id> の質問に A で答えて" or "推奨で答えて" into the confirmation card's
 * contents: which task, which question, which option preselected.
 *
 * Sends nothing. Answering a question is a person's decision, so the card is
 * what the person confirms, and the screen sends it through the human answer
 * route the task screen already uses — never ラピ's code
 * (capabilities.decisions.test.ts).
 */
// NOTE: 1603 (ラピの段階的な委任) is not merged. When it is, its shadow-answer
// record should read the same proposal; replace with 1603 when merged.
import { classifyByRule } from './status-intent';
import { digestQuestion, type QuestionOptionPoint } from './status-questions';
import { MAX_WAITING_TASKS, type StatusSource, type StatusTask } from './status-source';

/** Why a question was left unselected. */
export type ReplyNote = 'keyMissing' | 'noRecommendation' | 'freeText';

export interface ReplyQuestion {
  id: string;
  summary: string;
  options: QuestionOptionPoint[];
  recommended: string;
  recommendedReason: string;
  freeTextRequired: boolean;
  /** Preselected key, or null when the person has to choose. / 選択済みのkey */
  selectedKey: string | null;
  note?: ReplyNote;
}

export type ReplyDraft =
  | { status: 'ready'; taskId: number; title: string; kind?: string; questions: ReplyQuestion[] }
  | { status: 'choose'; candidates: Array<{ id: number; title: string }> }
  | { status: 'none' }
  | { status: 'notAwaiting'; taskId: number; title: string; workflowStatus: string | null }
  | { status: 'notFound'; taskId: number }
  | { status: 'noBlock'; taskId: number; title: string; firstLine: string | null };

export interface ReplyDraftInput {
  text: string;
  /** The task last shown in the thread, for a reply that names none. / 直前のタスク */
  recentTaskId?: number | null;
}

/**
 * Which task a reply is for, following the rule: a named task; else the only
 * waiting one; else the recent one if it is waiting; else let the person pick.
 */
async function resolveTask(
  source: StatusSource,
  named: number | null,
  recent: number | null,
): Promise<{ task: StatusTask } | ReplyDraft> {
  if (named !== null) {
    const task = (await source.getTasks([named]))[0];
    if (!task) return { status: 'notFound', taskId: named };
    if (task.workflowStatus !== 'awaiting_question') {
      return {
        status: 'notAwaiting',
        taskId: task.id,
        title: task.title,
        workflowStatus: task.workflowStatus,
      };
    }
    return { task };
  }
  const waiting = await source.listTasksByWorkflowStatus('awaiting_question');
  if (waiting.length === 0) return { status: 'none' };
  if (waiting.length === 1) return { task: waiting[0] };
  const recentTask = waiting.find((t) => t.id === recent);
  if (recentTask) return { task: recentTask };
  // The source returns one more than is listed; the card lists the oldest ones.
  const listed = waiting.slice(0, MAX_WAITING_TASKS);
  return { status: 'choose', candidates: listed.map((t) => ({ id: t.id, title: t.title })) };
}

/**
 * Propose a reply for the confirmation card.
 *
 * @param source - Where to read from / 読み取り元
 * @param input - The sentence and the recent task / 発話と直前のタスク
 * @returns What the card shows; nothing is sent / カードの内容（送信はしない）
 */
export async function proposeReply(
  source: StatusSource,
  input: ReplyDraftInput,
): Promise<ReplyDraft> {
  const rule = classifyByRule(input.text);
  const named = rule?.intent === 'reply' || rule?.intent === 'status' ? rule.taskId : null;
  const key = rule?.intent === 'reply' ? rule.key : null;
  const useRecommended = rule?.intent === 'reply' && rule.useRecommended;

  const resolved = await resolveTask(source, named, input.recentTaskId ?? null);
  if (!('task' in resolved)) return resolved;
  const { task } = resolved;

  const digest = digestQuestion((await source.readQuestion(task.id)) ?? '');
  if (digest.questions.length === 0) {
    return { status: 'noBlock', taskId: task.id, title: task.title, firstLine: digest.firstLine };
  }

  const questions = digest.questions.map((q): ReplyQuestion => {
    const base = { ...q, selectedKey: null as string | null };
    if (q.options.length === 0) return { ...base, note: 'freeText' };
    if (useRecommended) {
      return q.recommended
        ? { ...base, selectedKey: q.recommended }
        : { ...base, note: 'noRecommendation' };
    }
    if (key) {
      return q.options.some((o) => o.key === key)
        ? { ...base, selectedKey: key }
        : { ...base, note: 'keyMissing' };
    }
    return base;
  });

  return {
    status: 'ready',
    taskId: task.id,
    title: task.title,
    ...(digest.kind ? { kind: digest.kind } : {}),
    questions,
  };
}
