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
 * Destinations only the rules reach (task 1604): the status answer, the reply
 * card, the operation card and the note draft. Returned only to a client that says it can
 * draw them (`acceptsIntents`) — the mobile app does not send that and keeps the eight
 * destinations it knows. Of these, only `note` is also offered to the model.
 */
export const RULE_INTENTS = ['status', 'reply', 'operate', 'note'] as const;

export type RuleIntent = (typeof RULE_INTENTS)[number];

/** A destination the model may choose. */
export type ModelIntent = (typeof ROUTABLE_INTENTS)[number];

export type RoutableIntent = ModelIntent | RuleIntent;

export interface RoutedIntent {
  intent: RoutableIntent;
  /** Why she took it that way, shown so a wrong turn is readable. */
  reason: string;
}

/** Said when the model routes but will not say why. */
const NO_REASON_GIVEN = 'その言い方から判断しました。';

/** Keeps one chatty answer from filling the bubble. */
const MAX_REASON = 120;

/**
 * What the model is told.
 *
 * The first version listed the destinations with one example each and
 * measured 8/10, with both misses in the same place and the same direction:
 * a sentence describing work to be done went to `consult` whenever a task
 * happened to be open. Measured directly — "ラピに影を付ける" routes to
 * `create` with no task open and to `consult` with one. The context line was
 * swamping the sentence.
 *
 * The other miss was "…が崩れるのを直したい" landing on `watch` with no task
 * open: a stated problem read as a request to see problems.
 *
 * So the prompt discriminates rather than describes. `consult` now requires
 * the sentence to point AT the open task, not merely coexist with one; a
 * reported defect is something to fix and therefore `create`; and `watch` is
 * only for asking what needs attention, never for naming something that
 * does.
 */
const SYSTEM_PROMPT = `あなたは rapitas というタスク管理アプリのアシスタント「ラピ」です。
ユーザーの一文を読み、どの行き先に送るかだけを決めます。処理そのものは行き先が行います。

行き先:
- watch: 手当てが要るタスクが何かあるかを「尋ねている」とき。例「滞ってるものある?」「何か見るべきものは?」

- create: これからやること・直したいこと・作りたいことを「述べている」とき。不具合の報告もここ（直す対象だから）。例「〜が崩れるのを直したい」「〜を追加する」
- ask: 既存タスクの件数や一覧を「尋ねている」とき。例「ブロックは何件?」「〜のタスクを探して」
- tidy: 不要な「タスク」を消す・片付ける・整理するとき。例「古いタスクを消して」「タスクを整理したい」
- ideaTidy: アイデアボックスの「アイデア」をまとめる・片付ける・整理するとき。例「アイデアを整理して」「アイデアの重複をまとめて」
- consult: 文が「いま開いているタスクそのもの」を指しているとき。例「このタスクを分析して」「これの工数は?」
- roadmap: やりたいことが大きく、何から手を付けるか自体を一緒に考えたいとき。例「英語を続けられるようにしたい」「〜を実現したい」「段階的に進めたい」
- change: 既にあるタスクの状態・優先度・テーマ・期限を「変えて」と頼んでいるとき。例「〜を完了にして」「〜の優先度を上げて」「〜の期限を金曜にして」

間違えやすい境目（順に確認すること）:
1. consult を選んでよいのは、文の中に「このタスク」「これ」「今開いているもの」のように開いているタスクを**指す言葉がある**ときだけ。タスクが開いていても、その言葉が無ければ consult ではない。「ラピに影を付ける」はタスクが開いていても create。
2. 不具合や不満を述べた文は create。watch ではない。watch は「何かある?」と尋ねる文だけ。
3. 「〜を探して」「何件」は ask。
4. create と roadmap の境目:
   - create = 具体的な1つの変更。「〜を直す」「〜を追加する」「〜を付ける」。やることが1件に収まる。
   - roadmap = 習慣・能力・状態に到達したい。「〜を続けられるようにしたい」「〜できるようになりたい」「〜を実現したい」「〜を上達させたい」。到達までに複数の段取りが要る。
   迷ったら「これは1件のタスクで終わるか?」と自問する。終わらないなら roadmap。
5. change と create の境目: 既存のタスクを名指しして状態や期限を変える文は change。新しくやることを述べる文は create。消す・片付けるは tidy。
6. tidy と ideaTidy の境目: 整理する対象が「アイデア」なら ideaTidy、「タスク」なら tidy。

守ること:
1. 出力は JSON オブジェクトのみ。前後に説明文を付けない。
2. 行き先を1つだけ選ぶ。
3. どの行き先にも当てはまらないなら intent に "unknown" を入れる。無理に選ばない。
   リンク先を読む・要約する・翻訳する依頼も "unknown" にする（会話がページを読んで答える）。
   タスクと関係のない一般的な質問（一般知識・言葉の意味・計算・日常の質問・雑談）はどの行き先にも当てはまらない。"unknown" にする（会話でそのまま答える）。
4. reason には「なぜその行き先にしたか」を日本語で1文だけ書く。

JSON の形:
{ "intent": "watch" | "create" | "ask" | "tidy" | "consult" | "roadmap" | "change" | "ideaTidy" | "unknown", "reason": string }`;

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
  change: '優先度の変更の依頼と判断しました。',
  create: '起票の依頼と判断しました。',
};

/** What the model returns, before any of it is believed. */
interface RawRoute {
  intent?: unknown;
  reason?: unknown;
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
  // NOTE: the rules run before the idea tidy (plan step order 1-6): "アイデアを
  // 整理するタスクを起票して" asks to file a task, not to tidy ideas.
  // Only for a client that can draw the new cards, so a client that cannot
  // (mobile) sees exactly the routing it had before.
  if (acceptsIntents && acceptsIntents.length > 0) {
    // Before the other rules: "CI の仕組みをノートに…" must not become a status answer.
    const takesNote = acceptsIntents.includes('note');
    if (takesNote && isNoteRequest(utterance)) {
      logger.info({ utterance, intent: 'note' }, 'routed by rule');
      return { intent: 'note', reason: RULE_REASON.note };
    }
    const rule = takesNote ? classifyForNoteClient(utterance) : classifyByRule(utterance);
    if (
      rule &&
      (rule.intent === 'change' || rule.intent === 'create' || acceptsIntents.includes(rule.intent))
    ) {
      logger.info({ utterance, intent: rule.intent }, 'routed by rule');
      return { intent: rule.intent, reason: RULE_REASON[rule.intent] };
    }
  }
  if (IDEA_TIDY_RE.test(words)) {
    logger.info({ utterance }, 'routed to the idea tidy by rule');
    return { intent: 'ideaTidy', reason: IDEA_TIDY_REASON };
  }

  // Stated rather than left for the model to infer: `consult` is the one
  // destination that can fail to exist, and routing to a tab that is not in
  // the bar strands the user on nothing.
  const context = hasOpenTask
    ? 'いまタスクが開かれています。consult を選べますが、文がそのタスクを指している場合だけです。'
    : 'いまタスクは開かれていません。consult は選べません。';

  const userContent = `${context}\n\n入力:\n${replaceUrls(utterance, '(リンク)')}`;
  const offersNote = acceptsIntents?.includes('note') ?? false;
  const systemPrompt = offersNote ? `${SYSTEM_PROMPT}${NOTE_ROUTE_PROMPT}` : SYSTEM_PROMPT;
  const allowed: readonly string[] = offersNote ? [...ROUTABLE_INTENTS, 'note'] : ROUTABLE_INTENTS;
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
    return null;
  }
  // Not awaited and records only: the local model's answer never decides (task 1628).
  startIntentShadow({
    systemPrompt,
    userContent,
    primaryRaw: raw,
    primaryMs,
    hasOpenTask,
    allowed,
    parse: extractJson,
  });
  if (!raw) return null;

  const intent = raw.intent;
  if (typeof intent !== 'string') return null;
  if (!allowed.includes(intent)) {
    // Covers "unknown" and anything invented. Both mean the same thing here:
    // leave the tabs to it.
    logger.info({ intent, utterance }, 'no destination');
    return null;
  }
  if (intent === 'consult' && !hasOpenTask) {
    logger.info({ utterance }, 'routed to the open task with none open');
    return null;
  }

  const reason =
    typeof raw.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim().slice(0, MAX_REASON)
      : NO_REASON_GIVEN;

  logger.info({ intent, utterance }, 'routed');
  return { intent: intent as RoutableIntent, reason };
}
