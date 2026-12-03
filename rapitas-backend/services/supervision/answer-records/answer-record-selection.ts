/**
 * answer-record-selection
 *
 * Recovers, from text, which option an operator chose and why: from the answer
 * appended to question.md, or from the instruction a plan revision recorded.
 * Pure; no I/O. Not responsible for locating the text.
 */
import type { ParsedQuestion, ParsedQuestionOption } from '../../workflow/question-options-parser';

// NOTE: A smaller copy of restoreFromBody in scripts/supervisor-agreement-selection.ts.
// services must not import from scripts; that script keeps its own finer reasons.
const KEY_DELIMITERS = /^(?:$|[:：（(\s.。、])/;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A recovered choice and how it was read. */
export interface RestoredChoice {
  key: string;
  source: 'key' | 'label';
}

function chosenLine(q: ParsedQuestion, body: string, multi: boolean): string | null {
  const lines = body.split('\n').map((l) => l.trim());
  const idPrefix = new RegExp(`^${escape(q.id)}\\s*[:：]\\s*`);
  const start = lines.findIndex((l) => new RegExp(`^## ${escape(q.id)}\\s*[:：]`).test(l));
  const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && l.startsWith('## '));
  const section = start < 0 ? null : lines.slice(start + 1, end < 0 ? undefined : end);
  const content = (section ?? lines).filter((l) => l !== '' && !l.startsWith('## '));
  // Several questions sharing one text: only a line naming this id is this question's.
  const line = multi && !section ? content.find((l) => idPrefix.test(l)) : content[0];
  if (line === undefined) return null;
  const text = line
    .replace(idPrefix, '')
    .replace(/^選択\s*[:：]\s*/, '')
    .trim();
  return text === '' ? null : text;
}

// Words that, in the clause right after an option, set that option aside
// (止める必要はない / 止めるのではなく / 認めない / 却下 / 不要 …).
const SETS_ASIDE = /ない|なく|ず(?:に|$)|不要|却下|反対|不可|拒否|見送|やめ|避け|ダメ|だめ|不採用/;

/**
 * Whether `rest`, the text after an option was named, keeps that option chosen.
 * Not when the clause that follows sets it aside, nor when another option is
 * named afterwards (a correction); either way the choice cannot be told.
 */
function stillChosen(q: ParsedQuestion, chosen: ParsedQuestionOption, rest: string): boolean {
  const own = chosen.label !== '' && rest.startsWith(chosen.label) ? chosen.label.length : 0;
  const after = rest.slice(own).replace(/[（(][^）)]*[）)]/g, '');
  const clause = after.split(/[。．.、,\n]/)[0];
  if (SETS_ASIDE.test(clause)) return false;
  return !q.options.some(
    (o) =>
      o !== chosen && o.label !== '' && !chosen.label.includes(o.label) && after.includes(o.label),
  );
}

function longest<T>(hits: T[], len: (t: T) => number): T | null {
  const max = Math.max(0, ...hits.map(len));
  const top = hits.filter((h) => len(h) === max);
  return top.length === 1 ? top[0] : null;
}

function matchText(q: ParsedQuestion, text: string): RestoredChoice | null {
  const byKey = longest(
    q.options.filter(
      (o) => text.startsWith(o.key) && KEY_DELIMITERS.test(text.slice(o.key.length)),
    ),
    (o) => o.key.length,
  );
  const byLabel = longest(
    q.options.filter((o) => o.label !== '' && text.startsWith(o.label)),
    (o) => o.label.length,
  );
  if (byKey && byLabel && byKey.key !== byLabel.key) return null;
  // NOTE: A prefix match alone took 「止める必要はない。続ける。」 as 止める;
  // the rest of the text must not set the named option aside.
  if (byKey) {
    const rest = text.slice(byKey.key.length).replace(/^[:：\s.。、]+/, '');
    return stillChosen(q, byKey, rest) ? { key: byKey.key, source: 'key' } : null;
  }
  if (byLabel) {
    return stillChosen(q, byLabel, text.slice(byLabel.label.length))
      ? { key: byLabel.key, source: 'label' }
      : null;
  }
  return null;
}

/**
 * The option chosen for one question, read from the appended answer body.
 *
 * @param q - The question as asked. / 回答前の質問
 * @param body - The appended answer text. / 回答本文
 * @param multi - True when the block holds several questions. / 質問が複数か
 * @returns The chosen key, or null when it cannot be told. / 選択、判定できなければ null
 */
export function restoreChoice(
  q: ParsedQuestion,
  body: string,
  multi: boolean,
): RestoredChoice | null {
  const text = chosenLine(q, body, multi);
  return text === null ? null : matchText(q, text);
}

/**
 * The option a plan revision was routed by, read from its instruction
 * (`質問「<summary>」…選択: <label>（…）。回答本文: …`).
 *
 * @param questions - The questions as asked. / 回答前の質問
 * @param instruction - `metadata.instruction` of the revision. / 改訂の指示文
 * @returns The question id and chosen key, or null. / 質問idと選択、無ければ null
 */
export function restoreFromInstruction(
  questions: ParsedQuestion[],
  instruction: string,
): { questionId: string; key: string } | null {
  const summary = instruction.match(/質問「([\s\S]*?)」への回答/)?.[1];
  const chosen = instruction.match(/選択:\s*([\s\S]*?)。回答本文:/)?.[1]?.trim();
  if (!chosen) return null;
  const candidates = questions.filter((q) => summary === undefined || q.summary === summary);
  const hits = candidates.flatMap((q) =>
    q.options
      .filter((o) => o.label !== '' && chosen.startsWith(o.label))
      .map((o) => ({ q, o, questionId: q.id, key: o.key, len: o.label.length })),
  );
  const hit = longest(hits, (h) => h.len);
  if (!hit || !stillChosen(hit.q, hit.o, chosen.slice(hit.len))) return null;
  return { questionId: hit.questionId, key: hit.key };
}

/**
 * The answer body carried in a revision instruction.
 *
 * @param instruction - `metadata.instruction` of the revision. / 改訂の指示文
 * @returns The body, or null when absent or `なし`. / 回答本文
 */
export function instructionAnswer(instruction: string): string | null {
  const idx = instruction.indexOf('回答本文:');
  if (idx < 0) return null;
  const body = instruction.slice(idx + '回答本文:'.length).trim();
  return body === '' || body === 'なし' ? null : body;
}

/**
 * The reason given in an answer: the text after `理由:`, else the whole answer.
 *
 * @param answer - The answer text. / 回答本文
 * @returns The reason, or null when empty. / 理由
 */
export function extractReason(answer: string | null): string | null {
  if (answer === null) return null;
  const m = answer.match(/理由\s*[:：]\s*([\s\S]*)/);
  const reason = (m ? m[1] : answer).trim();
  return reason === '' ? null : reason;
}
