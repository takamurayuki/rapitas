/**
 * OperationalFactsSource
 *
 * Reads the operational-facts page (docs/lessons/operational-facts.md) that a
 * shadow draft is told about. NOT the supervisor lessons: those are read by
 * lessons-source, and an unreadable lesson stops the draft, whereas unreadable
 * facts only leave the draft with its previous material.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** Repo-root relative path of the facts page. */
export const OPERATIONAL_FACTS_FILE = 'docs/lessons/operational-facts.md';

/** Upper bound of the facts given to the model; longer text is cut, not refused. */
export const OPERATIONAL_FACTS_MAX_CHARS = 6000;

/** Repo root: this file lives at rapitas-backend/services/assistant/. */
const REPO_ROOT = path.resolve(import.meta.dir, '..', '..', '..');

/** The facts, or why they could not be read. */
export type OperationalFacts =
  | { status: 'ok'; text: string }
  | { status: 'unavailable'; reason: string };

/** Where the facts come from. Injected in tests. */
export type OperationalFactsReader = () => Promise<OperationalFacts>;

/**
 * Read the facts page; never throws.
 *
 * @param repoRoot - Repository root / リポジトリのルート
 * @returns The facts or the reason / 事実、または読めない理由
 */
export async function readOperationalFacts(repoRoot = REPO_ROOT): Promise<OperationalFacts> {
  let raw: string;
  try {
    raw = await readFile(path.join(repoRoot, OPERATIONAL_FACTS_FILE), 'utf8');
  } catch {
    // Only the relative path: the absolute one carries the user's name.
    return { status: 'unavailable', reason: `${OPERATIONAL_FACTS_FILE} を読めません` };
  }
  // NOTE: CRLF checkouts on Windows would otherwise differ from Linux in the prompt.
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (!text) return { status: 'unavailable', reason: `${OPERATIONAL_FACTS_FILE} が空です` };
  return { status: 'ok', text: text.slice(0, OPERATIONAL_FACTS_MAX_CHARS) };
}

/**
 * Read the facts through a reader, turning a throwing reader into `unavailable`.
 *
 * @param reader - Replacement reader / 差し替える読み手
 * @returns The facts or the reason / 事実、または読めない理由
 */
export async function loadOperationalFacts(
  reader: OperationalFactsReader = readOperationalFacts,
): Promise<OperationalFacts> {
  try {
    return await reader();
  } catch {
    return { status: 'unavailable', reason: '運用上の事実の読み取りに失敗しました' };
  }
}
