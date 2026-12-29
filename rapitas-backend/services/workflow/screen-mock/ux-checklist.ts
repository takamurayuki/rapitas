/**
 * ux-checklist
 *
 * Reads the shared usability and accessibility checklist (#2284) and formats the
 * section the verifier gets. The mock prompt wording lives in screen-mock-prompt.ts.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../../../config/logger';

const log = createLogger('ux-checklist');

// NOTE: Rapitas's own copy whatever repository the task works in; a mutable object so tests can
// point it at an unreadable file.
export const UX_CHECKLIST_SOURCE = {
  path: path.join(import.meta.dir, '../../../..', 'docs/design/ux-checklist.md'),
};

/** A budget of its own, so the checklist never shortens a repository's design document. */
export const UX_CHECKLIST_CHARS = 8_000;

/**
 * Read the checklist. A missing checklist never stops the caller.
 *
 * @returns The text cut to the budget, or null when unreadable or blank / 本文。読めないか空なら null
 */
export async function readUxChecklist(): Promise<string | null> {
  try {
    const text = await readFile(UX_CHECKLIST_SOURCE.path, 'utf-8');
    if (text.trim()) return text.slice(0, UX_CHECKLIST_CHARS);
    log.warn({ path: UX_CHECKLIST_SOURCE.path }, '[ux-checklist] the checklist is empty');
  } catch (err) {
    log.warn({ err, path: UX_CHECKLIST_SOURCE.path }, '[ux-checklist] could not read it');
  }
  return null;
}

const VERIFIER_FRAME = {
  ja: '# 共通の点検項目\n\n実装した画面を次の項目で点検すること。作業場所に docs/design/ui-design-language.md または docs/design/visual.md があれば読み、食い違う場合はその文書を優先する。今回の差分で生じた違反は不合格の指摘にする。差分の外の違反は所見に留める。この項目は指摘を増やすためだけに使い、項目を満たすことを理由に他の指摘を取り下げない。',
  en: '# Common UX checklist\n\nCheck the implemented screen against the items below. Read docs/design/ui-design-language.md or docs/design/visual.md in the working directory if present; that document wins where they disagree. A violation introduced by this diff is a failing finding; one outside the diff is only an observation. Use these items only to add findings: meeting an item never withdraws another finding.',
} as const;

/**
 * The checklist section for the verifier.
 *
 * @param language - Output language / 出力言語
 * @returns The section, or '' when the checklist cannot be read / 節の本文。読めなければ空文字
 */
export async function buildUxChecklistSection(language: 'ja' | 'en'): Promise<string> {
  const text = await readUxChecklist();
  return text ? `${VERIFIER_FRAME[language]}\n\n${text}` : '';
}
