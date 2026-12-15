/**
 * copilot-chat-support tests (nav78 design §2.5, §2.6, §2.8)
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../local-llm/response-cache', () => ({
  generateCacheKey: (_p: string, _m: string, s: string, messages: unknown[]) =>
    JSON.stringify([s, messages]),
  getCachedResponse: () => null,
  setCachedResponse: () => {},
}));

const { copilotCacheKey, ideaExtractionInput, mayUseResponseCache, replyMetadata } =
  await import('./copilot-chat-support');

const plain = { withPages: false, noteCount: 0, includesRelatedKnowledge: false, historyLength: 0 };

describe('mayUseResponseCache', () => {
  test('only a request with no notes, knowledge, history or pages', () => {
    expect(mayUseResponseCache(plain)).toBe(true);
    expect(mayUseResponseCache({ ...plain, noteCount: 1 })).toBe(false);
    expect(mayUseResponseCache({ ...plain, includesRelatedKnowledge: true })).toBe(false);
    expect(mayUseResponseCache({ ...plain, historyLength: 1 })).toBe(false);
    expect(mayUseResponseCache({ ...plain, withPages: true })).toBe(false);
  });
});

describe('copilotCacheKey', () => {
  test('differs per workspace, with NULL as its own value', () => {
    const keys = [1, 2, null].map((ws) => copilotCacheKey('sys', 'q', ws));
    expect(new Set(keys).size).toBe(3);
    expect(keys[2]).toContain('workspace:null');
  });
});

describe('ideaExtractionInput', () => {
  test('keeps user turns only, without page markers', () => {
    const out = ideaExtractionInput([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'x\n\n**読んだページ**\n\n- [t](u)' },
      { role: 'user', content: 'u2' },
    ]);
    expect(out.map((t) => t.content)).toEqual(['u1', 'u2']);
  });
});

describe('replyMetadata', () => {
  test('references JSON when notes were passed, nothing otherwise', () => {
    const refs = [{ noteId: 'n', title: 't', updatedAt: '2026-12-06T00:00:00.000Z' }];
    expect(JSON.parse(replyMetadata(refs)!)).toEqual({ references: refs });
    expect(replyMetadata([])).toBeUndefined();
  });
});
