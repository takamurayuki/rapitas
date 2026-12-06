/**
 * execution-error-parse
 *
 * Splits an agent execution's error message into parts the log can show as a
 * card: the diff-review failure's findings (criterion, severity, text,
 * evidence), its counterexample groups and the closing instruction. Any other
 * message, or one that does not follow the format, stays plain text. Pure.
 */

/** One finding of a diff-review failure. */
export interface ReviewFinding {
  criterion: number;
  /** e.g. "major", "minor". */
  severity: string;
  text: string;
  evidence: string | null;
}

/** A group of counterexamples the reviewer asks to fix as a whole. */
export interface CounterexampleGroup {
  criterion: number;
  /** e.g. "contract_mismatch". */
  category: string;
  text: string;
  examples: string[];
}

/** A parsed execution error. */
export type ParsedExecutionError =
  | {
      kind: 'diff_review';
      title: string;
      /** Text in parentheses after the title, e.g. 人間が指摘を受け入れ. */
      note: string | null;
      findings: ReviewFinding[];
      counterexamples: CounterexampleGroup[];
      instruction: string | null;
    }
  | { kind: 'plain'; text: string };

const HEAD_RE = /^(差分レビュー不合格)(?:（([^）]*)）)?:\s*/;
const FINDING_RE = /^受入基準(\d+):\s*\[([A-Za-z_]+)\]\s*([\s\S]*?)\s*(?:（根拠:\s*([\s\S]*)）)?$/;
const GROUP_RE = /^-\s+受入基準(\d+)\s+\[([A-Za-z_]+)\]\s*(.*)$/;
const EXAMPLE_RE = /^\s+-\s+(.*)$/;
const COUNTER_HEADING = '【同種の反例と修正方針】';

function readCounterexamples(block: string) {
  const groups: CounterexampleGroup[] = [];
  const rest: string[] = [];
  for (const line of block.split('\n')) {
    const group = GROUP_RE.exec(line);
    const example = EXAMPLE_RE.exec(line);
    if (group) {
      groups.push({
        criterion: Number(group[1]),
        category: group[2],
        text: group[3].trim(),
        examples: [],
      });
    } else if (example && groups.length > 0) {
      // The reviewer writes line breaks inside an example as a literal "\n".
      groups[groups.length - 1].examples.push(example[1].replace(/\\n/g, '\n'));
    } else if (line.trim()) {
      rest.push(line.trim());
    }
  }
  return { groups, instruction: rest.length > 0 ? rest.join('\n') : null };
}

/**
 * Parse an execution error message.
 *
 * @param message - The execution's error message / 実行のエラー文
 * @returns The structured diff-review failure, or plain text / 構造化した結果か、そのままの文
 */
export function parseExecutionError(message: string): ParsedExecutionError {
  const plain = { kind: 'plain' as const, text: message.trim() };
  const head = HEAD_RE.exec(message);
  if (!head) return plain;

  const body = message.slice(head[0].length);
  const at = body.indexOf(COUNTER_HEADING);
  const findingsPart = (at < 0 ? body : body.slice(0, at)).trim();
  const findings: ReviewFinding[] = [];
  for (const chunk of findingsPart.split(/\s+\/\s+(?=受入基準\d+:)/)) {
    const m = FINDING_RE.exec(chunk.trim());
    if (!m) return plain;
    findings.push({
      criterion: Number(m[1]),
      severity: m[2],
      text: m[3].trim(),
      evidence: m[4]?.trim() || null,
    });
  }
  const { groups, instruction } =
    at < 0
      ? { groups: [], instruction: null }
      : readCounterexamples(body.slice(at + COUNTER_HEADING.length));

  return {
    kind: 'diff_review',
    title: head[1],
    note: head[2] ?? null,
    findings,
    counterexamples: groups,
    instruction,
  };
}
