/**
 * criteria-review
 *
 * The completion-criteria review the researcher writes into research.md
 * (#1561): with the code in front of it, the researcher judges whether a
 * correct piece of work could be shown done against the acceptance criteria
 * — checkable in the working copy, consistent with the constraints and the
 * out of scope, enough to show the goals met, read only one way — and
 * proposes a rewrite when not. Done in research rather than as a separate
 * model call, because only someone who has read the code can tell whether a
 * named test exists or already fails, and because a confirmed rewrite then
 * needs no second research run.
 *
 * Holds the instruction, the finding kinds and the parser. Pure. Not
 * responsible for acting on a review (`research-criteria-review.ts`).
 */

/** What kind of problem a finding is — the unit the evidence is kept in. */
export const REVIEW_FINDING_KINDS = [
  'unverifiable', // the agent cannot check it in its working copy (CI, merge, production, a person)
  'contradiction', // conflicts with a constraint or with what is out of scope
  'insufficient', // met, the goals could still be unmet
  'ambiguous', // could be read two ways, so a reviewer may judge it either way
  'unrelated', // about something other than this task
  'open_ended', // a negative or "all" criterion whose scenes to check are not listed
  'prior_artifact', // names only an earlier phase's artifact as where to look
  'unobtainable_evidence', // asks for a past record the working copy may not have
  'independent_limits', // two or more related limits or waits fixed as separate numbers
] as const;

/** One of {@link REVIEW_FINDING_KINDS}. */
export type ReviewFindingKind = (typeof REVIEW_FINDING_KINDS)[number];

/** One problem with one criterion (or with the set, when index is null). */
export interface ReviewFinding {
  index: number | null;
  kind: ReviewFindingKind;
  problem: string;
}

/** The review's answer. */
export interface CriteriaReview {
  verdict: 'ok' | 'revise';
  findings: ReviewFinding[];
  /** The whole set rewritten, when the verdict is revise. */
  proposed: string[];
  /** replaces[j]: 0-based numbers of the criteria proposed[j] takes the place of. */
  replaces?: number[][];
}

/** Transition cause every review is recorded under. */
export const CRITERIA_REVIEWED_CAUSE = 'criteria_reviewed';

/**
 * What a split needs to follow a rewrite: both wordings and how they pair up.
 *
 * @param criteria - The criteria reviewed / 点検した完了条件
 * @param review - The review / 点検結果
 * @returns Metadata fields; none unless a rewrite is proposed / 記録する項目
 */
export function reviewWording(criteria: string[], review: CriteriaReview): Record<string, unknown> {
  if (review.verdict !== 'revise') return {};
  return {
    original: criteria,
    proposed: review.proposed,
    ...(review.replaces ? { replaces: review.replaces } : {}),
  };
}

/** The fence label the researcher's machine-readable block carries. */
export const REVIEW_BLOCK_LABEL = 'criteria-review';

/** What the researcher is told to add to research.md (ja). */
export const RESEARCH_CRITERIA_REVIEW_JA = `## 完了条件の点検（必須）
調査の最後に、タスク情報の「明示された受入条件」を、読んだコードに照らして点検し、research.md に \`## 完了条件の点検\` として書いてください。エージェントは作業用コピーの中でファイルとローカルのコマンドだけを使って確かめます。CI の結果、マージ後、本番、人の操作は確かめられません。
- unverifiable: 作業用コピーの中で確かめられない（存在しないテストを名指ししている、変更前から落ちているテストを含む、なども）
- contradiction: 制約や範囲外と矛盾する
- insufficient: すべて満たしても、ゴールを満たしたとは言えない
- ambiguous: 読み方が二通りあり、判定が割れる
- unrelated: このタスクと関係がない
- open_ended: 否定形や「すべての」で書かれ、確かめる場面が列挙されていない。書き直しは場面を表で列挙し「表の行で確かめる。表に無い場面は範囲外」とする。例: 「表示できない案は選べない」。場面が表で列挙済みなら当たらない
- prior_artifact: 前の段階の成果物だけを置き場所に指定している。書き直しは「research.md か verify.md に」とする。例: 「research.md に原因の表がある」。置き場所が両方書かれていれば当たらない
- unobtainable_evidence: 作業場所から手に入るか分からない過去の記録を証拠に求めている。書き直しは「取れなければ、今回の再現で代える」を足す。例: 「失敗時の監査ファイルを示す」。代わりの手段が書かれていれば当たらない
- independent_limits: 互いに関係する上限や待ち時間を、別々の数字で2つ以上決めている。書き直しは片方をもう片方から計算で決める。例: 読み取りの上限15秒と停止側の待ち10秒。計算で決めた値や無関係な数字は当たらない
正しい作業が差し戻される、または誤った作業が通る原因になるものだけを指摘し、言い回しの好みは指摘しないでください。最後に次のブロックを必ず付けてください（index は受入条件の0始まりの番号、条件の組全体なら null）。見直しが必要なら proposed に受入条件の全体の書き直しを、確認方法を添えて入れてください。そのとき replaces は必須です。replaces[j] は proposed[j] が置き換える受入条件の番号（0始まり）の配列で、proposed と同じ件数にし、新しく足した条件は [] と書いてください。問題がなければ verdict を "ok"、proposed を空にしてください。
\`\`\`json ${REVIEW_BLOCK_LABEL}
{"verdict":"ok"|"revise","findings":[{"index":0,"kind":"unverifiable","problem":"..."}],"proposed":["..."],"replaces":[[0]]}
\`\`\``;

/** What the researcher is told to add to research.md (en). */
export const RESEARCH_CRITERIA_REVIEW_EN = `## Completion criteria review (required)
At the end of research, check the task's explicit acceptance criteria against the code you read and write a \`## 完了条件の点検\` section in research.md. The agent verifies only with files and local commands in its working copy; it cannot see CI results, post-merge state, production or a person's action.
- unverifiable: cannot be checked in the working copy (including naming a test that does not exist, or one that already fails before the change)
- contradiction: conflicts with a constraint or with what is out of scope
- insufficient: all met, the goals could still be unmet
- ambiguous: can be read two ways, so a verdict may go either way
- unrelated: not about this task
- open_ended: a negative or "all" criterion whose scenes to check are not listed. Rewrite: list the scenes in a table and say "check the table rows; scenes not in the table are out of scope". e.g. "an option that cannot be shown cannot be chosen". Not flagged when the scenes are already tabled
- prior_artifact: names only an earlier phase's artifact as where to look. Rewrite: "in research.md or verify.md". e.g. "research.md has a table of causes". Not flagged when both places are named
- unobtainable_evidence: asks for a past record that may not be reachable from the working copy. Rewrite: add "if it cannot be fetched, reproduce it in this run instead". e.g. "show the audit file from the failure". Not flagged when a substitute is given
- independent_limits: fixes two or more related limits or waits as separate numbers. Rewrite: derive one from the other by calculation. e.g. a 15 s read limit and a separate 10 s stop wait. Not flagged when one is computed from the other or they are unrelated
Flag only what would send correct work back or let wrong work pass, not wording preferences. End with this block (index is the 0-based criterion number, null for the set as a whole). When a revision is needed, put the whole rewritten set, each with how to check it, in proposed. replaces is then required: replaces[j] lists the 0-based criterion numbers proposed[j] takes the place of, one entry per proposed item, [] for a newly added one. Otherwise verdict "ok" and an empty proposed.
\`\`\`json ${REVIEW_BLOCK_LABEL}
{"verdict":"ok"|"revise","findings":[{"index":0,"kind":"unverifiable","problem":"..."}],"proposed":["..."],"replaces":[[0]]}
\`\`\``;

/**
 * The review in a JSON text, or null when it cannot be read as one.
 *
 * @param text - Text holding the JSON object / JSON を含む文字列
 * @param count - How many criteria were reviewed / 点検した条件の数
 * @returns The review, or null / 点検結果
 */
export function parseCriteriaReview(text: string, count: number): CriteriaReview | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let raw: { verdict?: unknown; findings?: unknown; proposed?: unknown; replaces?: unknown };
  try {
    raw = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (raw.verdict !== 'ok' && raw.verdict !== 'revise') return null;
  const isNumber = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < count;
  const findings: ReviewFinding[] = (Array.isArray(raw.findings) ? raw.findings : []).flatMap(
    (f): ReviewFinding[] => {
      const o = f as { index?: unknown; kind?: unknown; problem?: unknown };
      if (!(REVIEW_FINDING_KINDS as readonly unknown[]).includes(o.kind)) return [];
      if (typeof o.problem !== 'string' || !o.problem.trim()) return [];
      const index = isNumber(o.index) ? o.index : null;
      return [{ index, kind: o.kind as ReviewFindingKind, problem: o.problem.trim() }];
    },
  );
  const pairs = Array.isArray(raw.replaces) ? raw.replaces : null;
  // Paired before empty items are dropped, so the numbers do not shift.
  const items = (Array.isArray(raw.proposed) ? raw.proposed : []).flatMap((s, j) => {
    const text = typeof s === 'string' ? s.trim() : '';
    const of: unknown = pairs?.[j];
    return text ? [{ text, of: Array.isArray(of) ? of.filter(isNumber) : [] }] : [];
  });
  const proposed = items.map((i) => i.text);
  // A "revise" with nothing to say, or with no rewrite to offer, cannot be
  // acted on; treat it as no finding rather than stopping the task for it.
  if (raw.verdict === 'revise' && (findings.length === 0 || proposed.length === 0)) {
    return { verdict: 'ok', findings: [], proposed: [] };
  }
  if (raw.verdict === 'ok') return { verdict: 'ok', findings, proposed: [] };
  return {
    verdict: 'revise',
    findings,
    proposed,
    ...(pairs ? { replaces: items.map((i) => i.of) } : {}),
  };
}

/**
 * Fill a rewrite that lists only the changed criteria back out to the whole set.
 *
 * NOTE: The prompt asks for the whole set, but a reviewer sometimes returns only
 * what it changed. Written as-is, that shrank tasks 1920 and 1921 from four
 * criteria to one. A criterion no `replaces` entry names is kept in its place,
 * unless a finding calls it unrelated; without `replaces` nothing can be told
 * apart, so the rewrite is left alone.
 *
 * @param original - The criteria reviewed / 点検した完了条件
 * @param review - The parsed review / 読み取った点検結果
 * @returns The review with a whole-set rewrite / 全体を持つ点検結果
 */
export function completeRewrite(original: string[], review: CriteriaReview): CriteriaReview {
  const pairs = review.replaces;
  if (review.verdict !== 'revise' || !pairs) return review;
  const named = new Set(pairs.flat());
  const dropped = new Set(
    review.findings.flatMap((f) => (f.kind === 'unrelated' && f.index !== null ? [f.index] : [])),
  );
  if (original.every((_, i) => named.has(i) || dropped.has(i))) return review;
  const proposed: string[] = [];
  const replaces: number[][] = [];
  const placed = new Set<number>();
  const place = (j: number) => {
    if (placed.has(j)) return;
    placed.add(j);
    proposed.push(review.proposed[j]);
    replaces.push(pairs[j] ?? []);
  };
  original.forEach((text, i) => {
    if (named.has(i)) pairs.forEach((of, j) => of.includes(i) && place(j));
    else if (!dropped.has(i)) {
      proposed.push(text);
      replaces.push([i]);
    }
  });
  review.proposed.forEach((_, j) => place(j));
  return { ...review, proposed, replaces };
}

/**
 * The researcher's review block in research.md, or null when there is none.
 *
 * @param researchMd - research.md / 調査結果
 * @param criteria - The task's acceptance criteria, or only how many there are (a count cannot complete a partial rewrite) / 受入条件、または件数
 * @returns The review, or null / 点検結果
 */
export function extractResearchCriteriaReview(
  researchMd: string,
  criteria: number | string[],
): CriteriaReview | null {
  const fence = new RegExp(
    '```json[ \\t]+' + REVIEW_BLOCK_LABEL + '[^\\n]*\\n([\\s\\S]*?)```',
    'i',
  );
  const m = researchMd.match(fence);
  if (!m) return null;
  if (typeof criteria === 'number') return parseCriteriaReview(m[1], criteria);
  const review = parseCriteriaReview(m[1], criteria.length);
  return review && completeRewrite(criteria, review);
}
