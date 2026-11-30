/**
 * description-sections
 *
 * Cuts the operator's decisions out of a task description and hashes them.
 * Deliberately database-free, so the task update path can use it without
 * loading the approval gate.
 */
import { createHash } from 'crypto';

/** Where in a description a decision was found. */
export type DescriptionSectionKind = 'decision' | 'intake_answer';

/** One decision-carrying section of a description. */
export interface DescriptionSection {
  kind: DescriptionSectionKind;
  text: string;
  hash: string;
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const DECISION_HEADING = /^(決定事項|Decisions?\b)/i;
const DECISION_LABEL = /^(?:決定事項|Decisions?)\s*(?:[（(][^）)]*[）)])?\s*[:：]\s*(.*)$/i;
const OTHER_LABEL =
  /^(背景|目的|ゴール|やること|注意|期待|起きたこと|受入条件|受け入れ基準|完了条件|制約|補足|非対象|対象外|参考)\s*(?:[（(][^）)]*[）)])?\s*[:：]/;
const INTAKE_HEADING = /^##\s+仕様補足（(.*)）\s*$/;
// NOTE: Only known section names close an intake answer — an answer may carry its
// own headings (`## Q1: …`), while later appends (`## 申し送り…`) are not part of it.
const KNOWN_SECTION =
  /^(申し送り|背景|目的|ゴール|やること|注意|期待|起きたこと|受入条件|受け入れ基準|完了条件|制約|補足|非対象|対象外|参考|決定事項|Decisions?\b)/i;

/**
 * Content hash used to tell whether two texts are the same.
 *
 * @param value - Text to hash. / 対象文字列
 * @returns sha256 hex. / ハッシュ
 */
export function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Cut the description's decision sections: from a 決定事項 heading or label line
 * up to the next heading or known label line.
 *
 * @param description - Task description. / タスクの説明
 * @returns Section bodies, in document order. / 決定事項の本文
 */
export function extractDecisionSections(description: string): string[] {
  const sections: string[] = [];
  let current: string[] | null = null;
  const close = () => {
    const text = current?.join('\n').trim();
    if (text) sections.push(text);
    current = null;
  };
  for (const line of description.split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    const label = DECISION_LABEL.exec(line);
    if (heading && DECISION_HEADING.test(heading[2].trim())) {
      close();
      current = [];
    } else if (label) {
      close();
      current = [label[1]];
    } else if (heading || OTHER_LABEL.test(line)) {
      close();
    } else {
      current?.push(line);
    }
  }
  close();
  return sections;
}

/**
 * Cut the intake answers appended to the description, skipping auto-adopted
 * ones (nobody decided those).
 *
 * @param description - Task description. / タスクの説明
 * @returns Answer bodies, oldest first. / 回答本文
 */
export function extractIntakeAnswers(description: string): string[] {
  const answers: string[] = [];
  let current: string[] | null = null;
  const close = () => {
    const text = current?.join('\n').trim();
    if (text) answers.push(text);
    current = null;
  };
  for (const line of description.split(/\r?\n/)) {
    const intake = INTAKE_HEADING.exec(line);
    const heading = HEADING.exec(line);
    if (intake) {
      close();
      current = intake[1].includes('自動採用') ? null : [];
    } else if (heading && KNOWN_SECTION.test(heading[2].trim())) {
      close();
    } else {
      current?.push(line);
    }
  }
  close();
  return answers;
}

/**
 * Every decision-carrying section: decision sections first, then intake
 * answers, each in document order.
 *
 * @param description - Task description. / タスクの説明
 * @returns Sections with their hashes. / ハッシュ付きの節
 */
export function listDescriptionSections(description: string): DescriptionSection[] {
  const section = (kind: DescriptionSectionKind) => (text: string) => ({
    kind,
    text,
    hash: hashText(text),
  });
  return [
    ...extractDecisionSections(description).map(section('decision')),
    ...extractIntakeAnswers(description).map(section('intake_answer')),
  ];
}
