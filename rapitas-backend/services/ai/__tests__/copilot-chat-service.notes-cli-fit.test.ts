/**
 * copilot-chat-service note sections under the CLI input ceiling (nav78 design §2.4, §2.5)
 *
 * The Claude CLI route trims the combined prompt's tail at the input ceiling
 * (prompt-size-guard). A low ceiling is set through the guard's own
 * environment knob and the test checks that whole note sections are dropped
 * from the last note backwards — never cut midway — and that a dropped note
 * is not in the references.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { noteSections, setupNoteChatMocks } from './copilot-note-chat.test-setup';
import { P, emptyDb, seedKeywordNotes } from './copilot-note-memory.test-helpers';

const h = setupNoteChatMocks();
const { sendCopilotMessage } = await import('../copilot-chat-service');
const { ensureNoteLexicalIndex, resetNoteLexicalIndexes } =
  await import('../../notes/memory/note-lexical-index');
const { combinePrompt } = await import('../../../utils/ai-client/cli-prompt');
const { guardPromptSize } = await import('../../../utils/ai-client/prompt-size-guard');

const MODE = 'RAPITAS_AUX_AI';
const CEILING = 'RAPITAS_AUX_AI_MAX_PROMPT_TOKENS';
const refIds = (r: { references: Array<{ noteId: string }> }) => r.references.map((x) => x.noteId);
/** The prompt the CLI provider would send, after its guard. */
const sentPrompt = () => {
  const req = h.sent.at(-1)!;
  return guardPromptSize(combinePrompt(req.messages as never, req.systemPrompt));
};

/** Ceiling (tokens) that keeps the combined prompt up to `chars` characters. */
const ceilingAt = (chars: number) => String(Math.floor(chars / 2));

let fullPrompt = '';
beforeEach(async () => {
  delete process.env[CEILING];
  delete process.env[MODE];
  h.state.db = emptyDb();
  h.sent.length = 0;
  resetNoteLexicalIndexes();
  seedKeywordNotes(h.state.db, null, 5);
  await ensureNoteLexicalIndex(null);
  // Uncapped run: where each section sits in the combined prompt.
  await sendCopilotMessage({ message: P });
  fullPrompt = sentPrompt();
  h.sent.length = 0;
});

afterEach(() => {
  delete process.env[CEILING];
  delete process.env[MODE];
});

const sectionStarts = () => [...fullPrompt.matchAll(/<<<NOTE-DATA /g)].map((m) => m.index!);

describe('CLI input ceiling', () => {
  test('uncapped: three whole sections', () => {
    expect(sectionStarts()).toHaveLength(3);
  });

  test('a ceiling inside the third section drops it whole, and its reference', async () => {
    process.env[CEILING] = ceilingAt(sectionStarts()[2] + 300);
    const out = await sendCopilotMessage({ message: P });
    expect(refIds(out)).toEqual(['K01', 'K02']);
    const sent = sentPrompt();
    expect(noteSections(sent)).toHaveLength(2);
    // Nothing of a third section, not even its opening delimiter, is sent.
    expect([...sent.matchAll(/<<<NOTE-DATA /g)]).toHaveLength(2);
    expect(sent).not.toContain('ソラマメ計画メモ03');
  });

  test('a ceiling inside the first section passes no note at all', async () => {
    process.env[CEILING] = ceilingAt(sectionStarts()[0] + 300);
    const out = await sendCopilotMessage({ message: P });
    expect(out.references).toEqual([]);
    expect(sentPrompt()).not.toContain('NOTE-DATA');
    expect(h.state.db.messages.at(-1)!.metadata).toBe('{}');
  });

  test('the paid-API route is not trimmed, so nothing is dropped', async () => {
    process.env[MODE] = 'api';
    process.env[CEILING] = ceilingAt(sectionStarts()[0] + 300);
    const out = await sendCopilotMessage({ message: P });
    expect(refIds(out)).toEqual(['K01', 'K02', 'K03']);
  });
});
