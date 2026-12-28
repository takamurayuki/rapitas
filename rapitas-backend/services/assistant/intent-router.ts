/**
 * IntentRouter
 *
 * One sentence in, one of ラピ's destinations out.
 *
 * The tab bar was the only way in, and it cannot stay short: four of her five
 * modes are useful from anywhere, so hiding by page does not slow the growth,
 * and merging only works while two things happen to be one job. A single
 * input that routes by intent does not grow at all — a new capability becomes
 * another destination, not another tab.
 *
 * Routing is safe to let a model decide because **no destination writes
 * anything**. Each one reads and shows; the two that can eventually change
 * something — filing a task, deleting tasks — ask for confirmation of their
 * own after you arrive. So the cost of a wrong turn is a wasted read, and the
 * cost of refusing to turn is nothing at all, because the tabs still work.
 *
 * That asymmetry decides the behaviour here: when it does not know, it says
 * so. A shrug costs a click; a confident wrong answer costs the belief that
 * she understood.
 *
 * Not responsible for doing anything at the destination — see the routes
 * under `routes/ai/`.
 */
import { sendAIMessage } from '../../utils/ai-client';
import { createLogger } from '../../config/logger';
import { classifyByRule, classifyForNoteClient, isNoteRequest } from './status/status-intent';
import { NOTE_ROUTE_PROMPT } from './note/note-route-prompt';
import { SYSTEM_PROMPT } from './intent-router-prompt';
import {
  OPEN_ROUTE_PROMPT,
  goalListForModel,
  resolveOpenScreen,
  type OpenScreen,
} from './open/open-screen';
import { isOpenScreenKind } from './open/open-screen.guards.generated';
import { replaceUrls, stripUrls } from '../ai/page-reading/url-extraction';
import { startIntentShadow } from './shadow/intent-shadow';

const logger = createLogger('assistant-router');

/**
 * Where a sentence can be sent.
 *
 * These are ラピ's panel modes, named the same, because the destination of a
 * routed sentence is a tab she switches to — the input is a front door to
 * what is already there, not a second implementation of it.
 */
export const ROUTABLE_INTENTS = [
  'watch',
  'create',
  'ask',
  'tidy',
  'consult',
  'roadmap',
  'change',
  'ideaTidy',
] as const;

/**
 * Destinations beyond the eight (task 1604): the status answer, the reply card,
 * the operation card, the note draft and opening a screen (task 2272). Returned only
 * to a client that says it can draw them (`acceptsIntents`) — the mobile app declares
 * `status` only (nav85) and keeps the eight destinations it knows for the rest. The
 * first three come from the rules; `note` and `open` only from the model.
 */
export const RULE_INTENTS = ['status', 'reply', 'operate', 'note', 'open'] as const;

export type RuleIntent = (typeof RULE_INTENTS)[number];

/** A destination the model may choose. */
export type ModelIntent = (typeof ROUTABLE_INTENTS)[number];

export type RoutableIntent = ModelIntent | RuleIntent;

export interface RoutedIntent {
  intent: RoutableIntent;
  /** Why she took it that way, shown so a wrong turn is readable. */
  reason: string;
  /** For `open`: the screen to show, or null when it cannot be opened. / 開く画面 */
  open?: OpenScreen | null;
}

/** Said when the model routes but will not say why. */
const NO_REASON_GIVEN = 'その言い方から判断しました。';

/** Keeps one chatty answer from filling the bubble. */
const MAX_REASON = 120;

/**
 * A sentence that names ideas and asks to organise them. Decided by rule:
 * 「アイデアを整理して」 went to the task tidy when only the model judged it,
 * because 整理 matched the task tidy's description (2026-11-17).
 */
const IDEA_TIDY_RE =
  /アイデア.*(整理|まとめ|片付け|片づけ|重複|掃除)|(整理|まとめ|片付け|片づけ|掃除).*アイデア/;

/** Reason shown when the rule, not the model, decided. */
const IDEA_TIDY_REASON = 'アイデアの整理を頼まれたため。';

/**
 * The decision inbox question (task 1537), decided by rule so the answer does
 * not depend on the model: 「判断が必要なものは？」, ignoring spaces and the
 * trailing punctuation. `watch` is the card that shows the inbox.
 */
const DECISION_INBOX_UTTERANCE = '判断が必要なものは';
const DECISION_INBOX_REASON = '人の判断が必要な項目を尋ねられたため。';

function isDecisionInboxQuestion(utterance: string): boolean {
  const bare = utterance.replace(/[\s\u3000]+/g, '').replace(/[?？。.!！、,]+$/u, '');
  return bare === DECISION_INBOX_UTTERANCE;
}

/** Reason shown when the status/reply/operate rules decided. */
const RULE_REASON: Record<RuleIntent | 'change' | 'create', string> = {
  status: '状況の問い合わせと判断しました。',
  reply: '質問への回答の依頼と判断しました。',
  operate: 'タスクの操作の依頼と判断しました。',
  note: 'ノートにまとめる依頼と判断しました。',
  open: '画面を開く依頼と判断しました。',
  change: '優先度の変更の依頼と判断しました。',
  create: '起票の依頼と判断しました。',
};

/** What the model returns, before any of it is believed. */
interface RawRoute {
  intent?: unknown;
  reason?: unknown;
  screen?: unknown;
  id?: unknown;
}

/** Pull the first JSON object out of a reply that may be fenced or chatty. */
function extractJson(text: string): RawRoute | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as RawRoute;
  } catch {
    return null;
  }
}

/**
 * What the rules alone would answer. Only for a client that declares `acceptsIntents`,
 * so a client that declares none sees exactly the routing it had before.
 *
 * NOTE: the rules run before the idea tidy (plan step order 1-6): "アイデアを
 * 整理するタスクを起票して" asks to file a task, not to tidy ideas.
 */
function routeByRule(
  utterance: string,
  words: string,
  acceptsIntents: readonly string[] | undefined,
  takesNote: boolean,
): RoutedIntent | null {
  if (acceptsIntents && acceptsIntents.length > 0) {
    const rule = takesNote ? classifyForNoteClient(utterance) : classifyByRule(utterance);
    if (
      rule &&
      (rule.intent === 'change' || rule.intent === 'create' || acceptsIntents.includes(rule.intent))
    ) {
      logger.info({ utterance, intent: rule.intent }, 'rule matched');
      return { intent: rule.intent, reason: RULE_REASON[rule.intent] };
    }
  }
  if (IDEA_TIDY_RE.test(words)) {
    logger.info({ utterance }, 'idea tidy rule matched');
    return { intent: 'ideaTidy', reason: IDEA_TIDY_REASON };
  }
  return null;
}

/**
 * Decide where a sentence should go.
 *
 * @param text - What the user typed / 入力された一文
 * @param hasOpenTask - Whether the open-task destination exists right now / 「このタスク」が成立するか
 * @param acceptsIntents - Rule-only destinations the client can draw; absent keeps the old routing / 受け取れる追加の行き先
 * @returns The destination and why, or null when it will not guess / 行き先と理由（判断できなければ null）
 */
export async function routeIntent(
  text: string,
  hasOpenTask: boolean,
  acceptsIntents?: readonly string[],
): Promise<RoutedIntent | null> {
  const utterance = text.trim();
  // A bare link is for the conversation to read, and the words inside a link
  // must not pick a destination.
  const words = stripUrls(utterance).trim();
  if (!words) return null;
  if (isDecisionInboxQuestion(utterance)) {
    logger.info({ utterance }, 'routed to the decision inbox by rule');
    return { intent: 'watch', reason: DECISION_INBOX_REASON };
  }
  const takesNote = acceptsIntents?.includes('note') ?? false;
  const takesOpen = acceptsIntents?.includes('open') ?? false;
  // NOTE: a sentence with a note word is never decided by rule; the model judges negation and quoting.
  const leftToModel = takesNote && isNoteRequest(utterance);
  const ruled = leftToModel ? null : routeByRule(utterance, words, acceptsIntents, takesNote);
  // NOTE: a rule's words also appear in goal names ("CI のゴールを開いて"), so a client
  // that can open screens asks the model first and keeps the rule's answer otherwise.
  if (ruled && !takesOpen) return ruled;

  // Stated rather than left for the model to infer: `consult` is the one
  // destination that can fail to exist, and routing to a tab that is not in
  // the bar strands the user on nothing.
  const context = hasOpenTask
    ? 'いまタスクが開かれています。consult を選べますが、文がそのタスクを指している場合だけです。'
    : 'いまタスクは開かれていません。consult は選べません。';

  const goals = takesOpen ? await goalListForModel() : '';
  const userContent = `${context}${goals}\n\n入力:\n${replaceUrls(utterance, '(リンク)')}`;
  const systemPrompt = [
    SYSTEM_PROMPT,
    takesNote ? NOTE_ROUTE_PROMPT : '',
    takesOpen ? OPEN_ROUTE_PROMPT : '',
  ].join('');
  const allowed: readonly string[] = [
    ...ROUTABLE_INTENTS,
    ...(takesNote ? ['note'] : []),
    ...(takesOpen ? ['open'] : []),
  ];
  let raw: RawRoute | null = null;
  let primaryMs = 0;
  try {
    const startedAt = performance.now();
    const response = await sendAIMessage({
      provider: 'ollama',
      systemPrompt,
      maxTokens: 256,
      messages: [{ role: 'user', content: userContent }],
    });
    primaryMs = performance.now() - startedAt;
    raw = extractJson(response.content);
  } catch (err) {
    logger.info({ err }, 'routing unavailable');
    return ruled;
  }
  // Not awaited and records only: the local model's answer never decides (task 1628).
  // A turn a rule already covers is not one the model decides, so it is not compared.
  if (!ruled) {
    startIntentShadow({
      systemPrompt,
      userContent,
      primaryRaw: raw,
      primaryMs,
      hasOpenTask,
      allowed,
      parse: extractJson,
    });
  }
  const reason =
    typeof raw?.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim().slice(0, MAX_REASON)
      : NO_REASON_GIVEN;
  if (takesOpen && raw?.intent === 'open' && isOpenScreenKind(raw.screen)) {
    logger.info({ utterance, screen: raw.screen }, 'routed to open a screen');
    return { intent: 'open', reason, open: await resolveOpenScreen(raw.screen, raw.id) };
  }
  if (ruled) return ruled;
  if (!raw) return null;

  const intent = raw.intent;
  if (typeof intent !== 'string') return null;
  // `open` reaches here only with a screen outside the closed list.
  if (!allowed.includes(intent) || intent === 'open') {
    // Covers "unknown" and anything invented. Both mean the same thing here:
    // leave the tabs to it.
    logger.info({ intent, utterance }, 'no destination');
    return null;
  }
  if (intent === 'consult' && !hasOpenTask) {
    logger.info({ utterance }, 'routed to the open task with none open');
    return null;
  }

  logger.info({ intent, utterance }, 'routed');
  return { intent: intent as RoutableIntent, reason };
}
