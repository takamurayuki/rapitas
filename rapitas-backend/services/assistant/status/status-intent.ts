/**
 * StatusIntent
 *
 * Decides by rule, before any model, the sentences a supervisor types most:
 * asking about status, replying to a question, operating on a task, changing
 * a priority and asking for a task to be filed.
 *
 * Rules rather than the model because a numbered question is exactly what
 * the model misroutes: "1600 はなぜ止まっている？" reads as `watch`, `ask` or
 * `consult` depending on what else is open, and a wrong turn there answers
 * the wrong question confidently. The same move fixed the idea tidy
 * (`IDEA_TIDY_RE`, 2026-11-17).
 *
 * Pure. Not responsible for answering anything.
 */
import { stripUrls } from '../../ai/page-reading/url-extraction';

/** What a status question is about. */
export type StatusFocus = 'running' | 'task' | 'questions' | 'bounces' | 'ci';

/** A supervisor operation ラピ prepares a confirmation card for. */
export type OperateKind = 'stop' | 'free-slot' | 'dependency';

/** What the rules decided. */
export type RuleRoute =
  | { intent: 'status'; focus: StatusFocus; taskId: number | null }
  | { intent: 'reply'; taskId: number | null; key: string | null; useRecommended: boolean }
  | { intent: 'operate'; kind: OperateKind; taskId: number | null; dependsOn: number[] }
  | { intent: 'change' }
  | { intent: 'create' };

/** Full-width digits, letters and punctuation folded to their ASCII form. */
function normalize(text: string): string {
  return text.normalize('NFKC').trim();
}

/** Every task number in the sentence, in order. Numbers inside a link are not task numbers. */
export function taskIdsIn(text: string): number[] {
  return [...normalize(stripUrls(text)).matchAll(/#?(\d{2,6})/g)].map((m) => Number(m[1]));
}

const REPLY_RE = /(答えて|答えといて|回答して|回答しておいて|で回答|返答して)/;
const RECOMMENDED_RE = /(推奨|おすすめ|お勧め|オススメ)/;
// Imperative forms only: "止まっている" asks why, "止めて" asks to stop.
const STOP_RE = /(止めて|とめて|停止して|停止させて|中止して|中断して)/;
const FREE_SLOT_RE = /枠.*(空けて|あけて|開けて|解放して|譲って|外して)/;
const DEPENDENCY_RE = /依存.*(させて|して|登録|追加|足して|付けて|つけて)|の後に(やって|回して)/;
const PRIORITY_RE = /優先度.*(上げて|下げて|にして|変えて|変更して)|優先度を?(高く|低く)/;
const CREATE_RE =
  /(起票して|起票しといて|起票しておいて|起票を?お願い|タスクを?(作って|立てて|切って))/;
const BOUNCE_RE = /差し戻し|差戻し/;
const CI_RE = /(^|[^a-z])ci([^a-z]|$)/i;
const QUESTIONS_RE = /(回答待ち|質問は|質問ある|質問がある|待っている質問|答えを待)/;
// Only consulted for a sentence that names a task, so "何してる？" alone stays with the model.
const TASK_STATUS_RE =
  /(なぜ|なんで|止ま|状況|状態|進捗|どうなって|どう\?|どこまで|(何|なに)を?(して|やって)(る|た|ます|い(る|た|ます))|(何|なに)に(詰ま|つま))/;
const RUNNING_RE =
  /((いま|今|現在).*(動いて|実行中|走って|進んで|状況|状態))|何が動いて|動いているもの|実行中のタスク|タスクの状況/;
// nav85: "自動実行の状況は？" — the auto-run named together with a word that asks how it is.
const AUTO_RUN_STATUS_RE = /状況|状態|どうなって|進捗|動いて|止まって/;
// NOTE: imperatives and how-to wording STOP_RE and the other rules do not catch
// ("自動実行の状況を見てストップ", "…状況画面を開いて"). They share the words but
// ask for something else, so the sentence is left to the model rather than
// answered as a status card — the rule stays narrow on purpose (design nav85 §4).
const AUTO_RUN_NOT_STATUS_RE =
  /ストップ|停止(して|させ|する|を)|一時停止(?!中)|中止|中断|再開|開始(して|する|を)|始めて|はじめて|開いて|ひらいて|開けて|閉じて|切り替|切りかえ|設定|有効|無効|オンに|オフに|作成|追加|削除|どうやって|どこで|方法|やり方|仕組み/;
// "状況を見て一時停止" / "見てキャンセル": a 見て followed by more words asks to
// act after looking. 見てほしい / 見てください still ask to be shown.
const LOOK_THEN_ACT_RE = /見て(?!(ほし|欲し|くだ|下さ|くれ|もら|ね|よ|$))\S/;
const TAIL_PUNCT_RE = /[\s。．.!！?？〜~ー…]+$/;
const TAIL_POLITE_RE =
  /(ください|下さい|ほしい|欲しい|くれる|くれない|くれます|くれ|もらえる|もらえます|もらえない|おいて)$/;
// The te-forms that end a question rather than a request: "教えて" asks to be
// told, "どうなって？" / "動いて？" ask how it is, "…について" is a topic.
const TAIL_ASKING_TE_RE =
  /(教えて|見せて|聞かせて|知らせて|どうなって|動いて|止まって|走って|進んで|について)$/;

/**
 * Whether the sentence ends as a request ("…を開いて", "…を作成してほしい")
 * other than one to be told. Such a sentence asks for an action the rules do
 * not know, so it is left to the model whatever status words it carries.
 */
function endsAsRequest(s: string): boolean {
  const tail = s
    .replace(TAIL_PUNCT_RE, '')
    .replace(/(か|かな|ね|よ)$/, '')
    .replace(TAIL_POLITE_RE, '');
  return /(て|んで|いで)$/.test(tail) && !TAIL_ASKING_TE_RE.test(tail);
}

// A unit or counter right after a number: "10分前から", "20件", "50%". Checked
// on the normalized sentence, so ％ and full-width digits are already ASCII.
const QUANTITY_UNIT_RE =
  /^\s*(分|時間|時|秒|件|つ|個|回|%|円|日|週間|週|か月|ヶ月|ヵ月|カ月|ケ月|年|人|本|行|倍|度)/;

/**
 * The first task number of an auto-run sentence, skipping amounts.
 *
 * NOTE: the same matches as `taskIdsIn`, minus a number followed by a unit or
 * counter — "自動実行は10分前から動いてる？" became taskId 10 (fix2, rereview
 * should-fix). A `#` number is always a task. Only the auto-run route uses
 * this; `taskIdsIn` and the other rules keep their numbers.
 *
 * @param s - The normalized sentence / 正規化した一文
 * @returns The first number that is not an amount, or null / 数量でない最初の番号（無ければ null）
 */
function autoRunTaskId(s: string): number | null {
  for (const m of s.matchAll(/(#?)(\d{2,6})/g)) {
    const after = s.slice((m.index ?? 0) + m[0].length);
    if (m[1] === '#' || !QUANTITY_UNIT_RE.test(after)) return Number(m[2]);
  }
  return null;
}

/**
 * Route a sentence naming the auto-run, at the running rule's place (design nav85 §4).
 *
 * NOTE: it decides every 自動実行 sentence that reaches this point, before
 * RUNNING_RE: "今の自動実行の状況画面を開いて" matched RUNNING_RE first and
 * became a running card. A numbered sentence is about that task —
 * TASK_STATUS_RE has no "動いて", and adding it there would also move the
 * desktop's numbered sentences without 自動実行 (fix1, review must-fix 1/2).
 *
 * @param s - The normalized sentence / 正規化した一文
 * @returns The status route, null for the model, or undefined when the sentence does not name the auto-run / 状況の振り分け（モデルへは null、自動実行の文でなければ undefined）
 */
function autoRunRoute(s: string): RuleRoute | null | undefined {
  if (!s.includes('自動実行')) return undefined;
  if (AUTO_RUN_NOT_STATUS_RE.test(s) || LOOK_THEN_ACT_RE.test(s) || endsAsRequest(s)) return null;
  if (!AUTO_RUN_STATUS_RE.test(s) && !RUNNING_RE.test(s)) return null;
  const taskId = autoRunTaskId(s);
  return taskId !== null
    ? { intent: 'status', focus: 'task', taskId }
    : { intent: 'status', focus: 'running', taskId: null };
}

/** The option key a reply names: "A で答えて" → "A". */
function replyKey(text: string): string | null {
  const stripped = text.replace(/#?\d{2,6}/g, ' ');
  const m = stripped.match(/(?:^|[^A-Za-z])([A-Za-z])\s*(?:で|を|に|案)/);
  return m ? m[1].toUpperCase() : null;
}

/**
 * Decide a sentence by rule, or leave it to the model.
 *
 * Checked in a fixed order: reply, operate, change, create, status. The order
 * is the decision — "差し戻しを減らすタスクを起票して" mentions bounces but asks
 * for a task, so create must win over the bounce status.
 *
 * @param text - What the user typed / 入力された一文
 * @returns The rule's route, or null to fall through to the model / 規則の判定（該当なしは null）
 */
export function classifyByRule(text: string): RuleRoute | null {
  // A link's words and numbers say nothing about what is being asked.
  const s = normalize(stripUrls(text));
  if (!s) return null;
  const ids = taskIdsIn(s);
  const first = ids[0] ?? null;

  if (REPLY_RE.test(s)) {
    return {
      intent: 'reply',
      taskId: first,
      key: replyKey(s),
      useRecommended: RECOMMENDED_RE.test(s),
    };
  }
  if (STOP_RE.test(s)) return { intent: 'operate', kind: 'stop', taskId: first, dependsOn: [] };
  if (FREE_SLOT_RE.test(s)) {
    return { intent: 'operate', kind: 'free-slot', taskId: first, dependsOn: [] };
  }
  if (DEPENDENCY_RE.test(s)) {
    return { intent: 'operate', kind: 'dependency', taskId: first, dependsOn: ids.slice(1) };
  }
  if (PRIORITY_RE.test(s)) return { intent: 'change' };
  if (CREATE_RE.test(s)) return { intent: 'create' };

  if (first !== null && TASK_STATUS_RE.test(s)) {
    return { intent: 'status', focus: 'task', taskId: first };
  }
  if (QUESTIONS_RE.test(s)) return { intent: 'status', focus: 'questions', taskId: null };
  if (BOUNCE_RE.test(s)) return { intent: 'status', focus: 'bounces', taskId: null };
  if (CI_RE.test(s)) return { intent: 'status', focus: 'ci', taskId: null };
  const autoRun = autoRunRoute(s);
  if (autoRun !== undefined) return autoRun;
  if (RUNNING_RE.test(s)) return { intent: 'status', focus: 'running', taskId: null };
  return null;
}

/**
 * `classifyByRule` for a client that accepts notes, where "まとめて" is the
 * usual way to ask for one.
 *
 * NOTE: STOP_RE's "とめて" also matches inside "まとめて", so that word is taken
 * out first. Other clients keep the routing they had.
 *
 * @param text - What the user typed / 入力された一文
 * @returns The rule's route, or null / 規則の判定（該当なしは null）
 */
export function classifyForNoteClient(text: string): RuleRoute | null {
  return classifyByRule(text.replace(/まとめて/g, '整理'));
}

/**
 * Whether a sentence with a note word must be kept from the other rules and
 * handed to the model.
 *
 * This does NOT decide `note`: only the model judges negation and quoting.
 * Filing, changing a priority and a numbered reply/operate stay with the rules;
 * the same words without a number do not ("依存注入を…ノートにまとめて" matches
 * the dependency rule).
 *
 * @param text - What the user typed / 入力された一文
 * @returns True when the model should route the sentence / モデルに振り分けさせるなら true
 */
export function isNoteRequest(text: string): boolean {
  const s = normalize(stripUrls(text));
  if (!s.includes('ノート') && !s.includes('教材')) return false;
  const rule = classifyForNoteClient(text);
  if (!rule || rule.intent === 'status') return true;
  if (rule.intent === 'reply' || rule.intent === 'operate') return rule.taskId === null;
  return false;
}
