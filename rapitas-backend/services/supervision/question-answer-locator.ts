/**
 * question-answer-locator
 *
 * Recovers, for each answer of one task, the question.md as it was just before
 * the answer and the appended answer body, by diffing archived versions. Shared
 * by the read-only agreement script and ラピ's evidence gathering (answer records).
 * NOT responsible for reading the DB or scoring agreement.
 */

// Clock skew allowed between a transition and the archive its append caused.
const SKEW_MS = 5_000;
const MARKER = '\n\n## 回答\n';

/** One superseded question.md version. / question.md の過去版 */
export interface QuestionVersionRow {
  content: string;
  archivedAt: Date;
}

/** Result of locating one answer: pre, body, and why either could not be fixed. */
export interface LocatedAnswer {
  /** question.md just before the answer; null when it cannot be fixed. */
  questionBefore: string | null;
  /** Appended answer body; null when it cannot be recovered. */
  answerText: string | null;
  versionError?: 'answer_version_ambiguous';
  answerError?: 'answer_version_ambiguous' | 'answer_body_unrecoverable';
}

/**
 * Locate, for every answer of one task, the question.md just before it and the
 * appended body, by version diff. pre is the newest version archived by T+5s
 * and after the previous answer; post is the next version (else the current
 * file) and must start with pre. Anything not decidable is flagged, never guessed.
 *
 * @param versions - Archived question.md versions of the task. / 過去版
 * @param current - Current question.md, never used as pre. / 現行内容
 * @param answers - Every answer transition of the task (any source). / 全回答遷移
 * @returns Per answer id: the located pieces, or null when no pre exists. / 回答id別の結果
 */
export function locateAnswers(
  versions: QuestionVersionRow[],
  current: string | null,
  answers: { id: number; at: Date }[],
): Map<number, LocatedAnswer | null> {
  const ms = (d: Date) => d.getTime();
  const sorted = [...versions].sort((a, b) => ms(a.archivedAt) - ms(b.archivedAt));
  const sameTime = (v: QuestionVersionRow) =>
    sorted.filter((r) => ms(r.archivedAt) === ms(v.archivedAt)).length > 1;
  const preOf = (a: { at: Date }) => {
    const prev = Math.max(
      -Infinity,
      ...answers.filter((o) => ms(o.at) < ms(a.at)).map((o) => ms(o.at)),
    );
    const cands = sorted.filter(
      (v) => ms(v.archivedAt) <= ms(a.at) + SKEW_MS && ms(v.archivedAt) > prev,
    );
    return cands[cands.length - 1];
  };
  const pres = new Map(answers.map((a) => [a.id, preOf(a)]));
  const locate = (a: { id: number; at: Date }): LocatedAnswer | null => {
    const pre = pres.get(a.id);
    if (!pre) return null;
    const shared = answers.some(
      (o) => o.id !== a.id && Math.abs(ms(o.at) - ms(a.at)) <= SKEW_MS && pres.get(o.id) === pre,
    );
    if (shared || sameTime(pre)) {
      return { questionBefore: null, answerText: null, versionError: 'answer_version_ambiguous' };
    }
    const next = sorted[sorted.indexOf(pre) + 1];
    const post = next?.content ?? current;
    const rest = post != null && post.startsWith(pre.content) ? post.slice(pre.content.length) : '';
    const base = { questionBefore: pre.content, answerText: null };
    if (next && sameTime(next)) return { ...base, answerError: 'answer_version_ambiguous' };
    if (!rest.startsWith(MARKER)) return { ...base, answerError: 'answer_body_unrecoverable' };
    const body = rest.slice(MARKER.length);
    const end = body.indexOf(MARKER);
    return { ...base, answerText: end < 0 ? body : body.slice(0, end) };
  };
  return new Map(answers.map((a) => [a.id, locate(a)]));
}
