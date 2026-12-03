/**
 * answer-question
 *
 * ラピ's entry point for answering a question.md (task 1606). With
 * `useKnowledge: true` it gathers decision evidence and passes it to the model
 * as fenced DATA; with `false` it answers without any evidence section, so
 * task 1603's shadow answers can compare the two. A contradiction that needs a
 * human escalates WITHOUT calling the model. The decision text always carries
 * the evidence refs / dates / relevance, or `根拠なし`. Both modes read the
 * supervisor lessons and the question body; unreadable lessons escalate.
 * NOT responsible for saving the answer or for shadow-answer bookkeeping
 * (services/supervision/shadow).
 */
import { createLogger } from '../../../config/logger';
import { sendAIMessage } from '../../../utils/ai-client';
import {
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
} from '../../workflow/question-options-parser';
import { gatherDecisionEvidence } from './gather-decision-evidence';
import { EVIDENCE_NONE_TEXT, toEvidenceView, wrapEvidenceForPrompt } from './evidence-render';
import type { DecisionTarget, EvidenceBundle } from './evidence-types';
import {
  loadLessons,
  wrapLessonsForPrompt,
  wrapQuestionBodyForPrompt,
  type LessonsReader,
} from '../lessons-source';

const log = createLogger('assistant:answer-question');

/** Calls a model; returns its raw text. Injected in tests. */
export type AnswerChooser = (input: { systemPrompt: string; prompt: string }) => Promise<string>;

/** Input of {@link answerQuestionWithEvidence}. */
export interface AnswerQuestionInput {
  /** question.md body (must contain a `json:options` block). */
  questionMarkdown: string;
  taskId?: number | null;
  themeId?: number | null;
  files?: string[];
  gate?: DecisionTarget['gate'];
  useKnowledge: boolean;
  /** Bound of the question body given to the model; the lessons-source default when absent. */
  bodyMaxChars?: number;
  asOf?: Date;
  excludeTransitionId?: number;
  chooser?: AnswerChooser;
  lessonsReader?: LessonsReader;
  now?: Date;
}

/** Outcome of one ラピ answer. */
export interface RapiAnswer {
  outcome: 'answered' | 'escalate';
  reason?:
    | 'no_options_block'
    | 'lessons_unavailable'
    | 'needs_human'
    | 'evidence_unavailable'
    | 'model_unavailable'
    | 'invalid_choice';
  selections: Array<{ questionId: string; selectedKey: string; reason: string }>;
  /** Human-readable decision with its evidence (refs, dates, relevance) or `根拠なし`. */
  decisionText: string;
  evidence: EvidenceBundle | null;
  usedKnowledge: boolean;
}

const SYSTEM_PROMPT = [
  'あなたは開発タスクの監督「ラピ」です。question.md の各質問に対し、選択肢の key を1つ選びます。',
  '出力は JSON のみ: {"selections":[{"questionId":"Q1","selectedKey":"A","reason":"1〜2文","refs":["K-12"]}]}',
  '根拠に使った過去の記録の番号を refs に入れ、使わなかったら空配列にする。',
].join('\n');

/**
 * Strip the parts of a question.md that already contain the answer: the
 * appended `## 回答` section(s) and the `## 使用知識` declaration. The rest is
 * what the question asked, so it is all the search may see (T1).
 *
 * @param md - question.md body. / 質問の本文
 * @returns Text for the search. / 検索に使う文
 */
export function questionSearchText(md: string): string {
  const cut = md.search(/^#{1,3}\s*回答\s*$/m);
  const before = cut < 0 ? md : md.slice(0, cut);
  return before
    .replace(/^#{1,3}\s*(?:使用知識|Knowledge Used)\s*$[\s\S]*?(?=^#{1,3}\s|(?![\s\S]))/gim, '')
    .replace(/^```json:options[^\S\r\n]*\r?\n[\s\S]*?^```[^\S\r\n]*$/gm, '')
    .trim();
}

const PATH_RE = /[\w.@-]+(?:\/[\w.@-]+)+\.[a-z]{1,5}\b/gi;

/** Paths mentioned in the question, for the structural facet filter. */
function pathsIn(text: string): string[] {
  return [...new Set(text.match(PATH_RE) ?? [])].slice(0, 20);
}

function questionText(block: ParsedQuestionBlock): string {
  return block.questions
    .map((q) => {
      const opts = q.options.map(
        (o) => `  - ${o.key}: ${o.label}${o.consequence ? `（${o.consequence}）` : ''}`,
      );
      return `${q.id}: ${q.summary}\n${opts.join('\n')}`;
    })
    .join('\n\n');
}

const defaultChooser: AnswerChooser = async ({ systemPrompt, prompt }) => {
  // 'ollama' is the house routing for auxiliary work (local model, then the subscription CLI).
  const res = await sendAIMessage({
    provider: 'ollama',
    systemPrompt,
    maxTokens: 1024,
    messages: [{ role: 'user', content: prompt }],
  });
  return res.content;
};

function parseChoices(raw: string, block: ParsedQuestionBlock): RapiAnswer['selections'] | null {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[0]) as { selections?: unknown };
    if (!Array.isArray(parsed.selections)) return null;
    const out: RapiAnswer['selections'] = [];
    for (const q of block.questions) {
      const s = (parsed.selections as Record<string, unknown>[]).find(
        (x) => x?.questionId === q.id,
      );
      const key = typeof s?.selectedKey === 'string' ? s.selectedKey : null;
      if (!key || !q.options.some((o) => o.key === key)) return null;
      out.push({
        questionId: q.id,
        selectedKey: key,
        reason: typeof s?.reason === 'string' ? s.reason.slice(0, 300) : '',
      });
    }
    return out;
  } catch {
    return null;
  }
}

function evidenceSection(evidence: EvidenceBundle | null, now: Date): string {
  if (!evidence) return `根拠: ${EVIDENCE_NONE_TEXT}（知識を引かない回答）`;
  if (evidence.status !== 'ok') return `根拠: ${evidence.text}`;
  const lines = toEvidenceView(evidence, now).items.map(
    (i) =>
      `- ${i.ref}（${i.date}、関連度 ${i.relevance.toFixed(2)}）${i.note ? `（${i.note}）` : ''}`,
  );
  if (lines.length === 0 || evidence.withheld.length > 0) return `根拠:\n${evidence.text}`;
  return `根拠:\n${lines.join('\n')}`;
}

/**
 * Answer a question.md as ラピ, with or without past knowledge.
 *
 * @param input - Question, scope, knowledge switch, cut-off. / 質問と条件
 * @returns The answer or an escalation, with the decision text. / 回答または人への回付
 */
export async function answerQuestionWithEvidence(input: AnswerQuestionInput): Promise<RapiAnswer> {
  const now = input.now ?? new Date();
  const questionMarkdown = input.questionMarkdown.split(
    /^#{1,3}[^\S\r\n]+回答[^\S\r\n]*\r?$/m,
    1,
  )[0];
  const block = parseQuestionOptionsBlock(questionMarkdown);
  const usedKnowledge = input.useKnowledge;
  if (!block) {
    return {
      outcome: 'escalate',
      reason: 'no_options_block',
      selections: [],
      decisionText: '選択肢のブロックがないため人に回す',
      evidence: null,
      usedKnowledge,
    };
  }
  // NOTE: Read before the evidence search, so an answer that is not going to be
  // given leaves no recall record behind (task 1744).
  const lessons = await loadLessons(input.lessonsReader);
  if (lessons.status !== 'ok') {
    return {
      outcome: 'escalate',
      reason: 'lessons_unavailable',
      selections: [],
      decisionText: `監督の教訓を読めなかったため人に回す（${lessons.reason}）。`,
      evidence: null,
      usedKnowledge,
    };
  }
  const qText = questionText(block);
  const prose = questionSearchText(questionMarkdown)
    .replace(/^#{1,3}[^\S\r\n]+質問[^\S\r\n]*\r?$/gm, '')
    .trim();
  const summaries = [...new Set(block.questions.map((q) => q.summary.trim()))];
  const searchText = [prose, ...summaries.filter((s) => !prose.includes(s))]
    .filter(Boolean)
    .join('\n');
  const evidence = input.useKnowledge
    ? await gatherDecisionEvidence(
        {
          kind: 'question',
          text: searchText.slice(0, 3000),
          taskId: input.taskId,
          themeId: input.themeId,
          files: [...(input.files ?? []), ...pathsIn(searchText)],
          questionKind: block.kind ?? null,
          ...(input.gate ? { gate: input.gate } : {}),
          asOf: input.asOf,
          excludeTransitionId: input.excludeTransitionId,
        },
        { now },
      )
    : null;
  const evidenceText = evidenceSection(evidence, now);
  // NOTE: a failed read is not 根拠なし. If the knowledge source (which also
  // carries the contradiction check) or every source failed, the question goes
  // to a person instead of being answered without the knowledge it needs.
  if (
    evidence &&
    (evidence.status === 'unavailable' || evidence.failedSources.includes('knowledge'))
  ) {
    return {
      outcome: 'escalate',
      reason: 'evidence_unavailable',
      selections: [],
      decisionText: `過去の知識を読めなかったため人に回す（根拠なしではない）。\n${evidenceText}`,
      evidence,
      usedKnowledge,
    };
  }
  if (evidence?.needsHuman) {
    return {
      outcome: 'escalate',
      reason: 'needs_human',
      selections: [],
      decisionText: `食い違う知識があり、どちらを採るかを人が決める必要がある。\n${evidenceText}`,
      evidence,
      usedKnowledge,
    };
  }
  const prompt = [
    wrapLessonsForPrompt(lessons.text),
    prose ? wrapQuestionBodyForPrompt(prose, input.bodyMaxChars) : '',
    qText,
    evidence ? wrapEvidenceForPrompt(evidence.text) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  let raw: string;
  try {
    raw = await (input.chooser ?? defaultChooser)({ systemPrompt: SYSTEM_PROMPT, prompt });
  } catch (err) {
    log.info({ err }, '[answer-question] model unavailable — escalating');
    return {
      outcome: 'escalate',
      reason: 'model_unavailable',
      selections: [],
      decisionText: `モデルを呼べないため人に回す。\n${evidenceText}`,
      evidence,
      usedKnowledge,
    };
  }
  const selections = parseChoices(raw, block);
  if (!selections) {
    return {
      outcome: 'escalate',
      reason: 'invalid_choice',
      selections: [],
      decisionText: `選択肢にない回答だったため人に回す。\n${evidenceText}`,
      evidence,
      usedKnowledge,
    };
  }
  const chosen = selections.map(
    (s) => `${s.questionId}: ${s.selectedKey}${s.reason ? `（${s.reason}）` : ''}`,
  );
  return {
    outcome: 'answered',
    selections,
    decisionText: `${chosen.join('\n')}\n${evidenceText}`,
    evidence,
    usedKnowledge,
  };
}
