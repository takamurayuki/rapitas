/**
 * contradiction.test
 *
 * Verifies detectContradictions does not register a KnowledgeContradiction
 * row when the LLM verdict is NO_CONTRADICTION (regression for the
 * `.includes('CONTRADICTION')` substring bug — "NO_CONTRADICTION" contains
 * "CONTRADICTION" so a plain includes() check always registered a row).
 * Own file — mock.module is process-global.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  appendEvent,
  contradictionCreateCalls,
  contradictionDeleteCalls,
  entry,
  entryUpdateMany,
  resetMocks,
  sendAIMessage,
  state,
  structuredContradiction,
} from './contradiction.test-support';

const { detectContradictions } = await import('./contradiction');

beforeEach(resetMocks);

describe('detectContradictions', () => {
  test('矛盾の判定は caller に contradiction を渡す', async () => {
    state.entries.set(2, entry(2, {}));
    state.aiResponse = structuredContradiction(0.9);
    await detectContradictions(1);
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    const sent = (sendAIMessage.mock.calls[0] as unknown as [{ caller?: string }])[0];
    expect(sent.caller).toBe('contradiction');
  });

  test('矛盾の照会中に教訓を取り消したら旧判定を保存しない', async () => {
    state.entries.set(
      2,
      entry(2, { sourceType: 'supervisor_lesson', entryVersion: 1, validationStatus: 'pending' }),
    );
    state.aiResponse = structuredContradiction(0.9);
    state.beforeVerdict = () => {
      state.entries.get(2)!.validationStatus = 'rejected';
    };
    expect(await detectContradictions(1)).toBe(0);
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(contradictionCreateCalls).toEqual([]);
  });

  test('取消済みの教訓を矛盾の候補として使わない', async () => {
    state.entries.set(
      2,
      entry(2, { sourceType: 'supervisor_lesson', validationStatus: 'rejected' }),
    );
    state.aiResponse = structuredContradiction(0.9);
    expect(await detectContradictions(1)).toBe(0);
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(contradictionCreateCalls).toEqual([]);
  });

  test('LLM verdict NO_CONTRADICTION does not create a record', async () => {
    state.aiResponse = '判定: NO_CONTRADICTION';

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(contradictionCreateCalls).toHaveLength(0);
  });

  test('LLM verdict NO_CONTRADICTION with a trailing explanation still skips the record', async () => {
    // The 174 backlog rows all carried a description saying "no contradiction
    // between either entry" — reproduces that shape to guard the fix.
    state.aiResponse = '判定: NO_CONTRADICTION\n説明: どちらのエントリにも矛盾がない';

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(contradictionCreateCalls).toHaveLength(0);
  });

  test('high-confidence structured CONTRADICTION creates a record and conflicts both entries', async () => {
    state.aiResponse = structuredContradiction(0.9);

    const count = await detectContradictions(1);

    expect(count).toBe(1);
    expect(contradictionCreateCalls).toHaveLength(1);
    expect(contradictionCreateCalls[0]).toMatchObject({
      entryAId: 1,
      entryBId: 2,
      contradictionType: 'factual',
      description: '数値が食い違う',
      citationA: 'services/db/pool.ts:12',
      citationB: 'docs/db.md',
      asOfA: '2026-09',
      asOfB: '2026-08',
      codeVersionA: 'abc123',
      codeVersionB: 'def456',
      confidence: 0.9,
      needsReview: false,
      contentHashAAtDetection: 'hash-1',
      contentHashBAtDetection: 'hash-2',
    });
    // claimA/claimB captured, both well over the 20-char gate.
    expect((contradictionCreateCalls[0]!.claimA as string).length).toBeGreaterThanOrEqual(20);
    expect((contradictionCreateCalls[0]!.claimB as string).length).toBeGreaterThanOrEqual(20);
    // High confidence → both entries marked conflicting.
    expect(entryUpdateMany).toHaveBeenCalled();
  });

  test('heading-only description ("**主な矛盾点：**"のみ) does not extract a usable claim', async () => {
    state.aiResponse = [
      '判定: CONTRADICTION',
      '種類: factual',
      '対立命題A: **主な矛盾点：**',
      '対立命題B: ',
    ].join('\n');

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(contradictionCreateCalls).toHaveLength(0);
    expect(entryUpdateMany).not.toHaveBeenCalled();
  });

  test('low-confidence structured contradiction records a row but does NOT conflict the entries', async () => {
    state.aiResponse = structuredContradiction(0.5);

    const count = await detectContradictions(1);

    expect(count).toBe(1);
    expect(contradictionCreateCalls).toHaveLength(1);
    expect(contradictionCreateCalls[0]).toMatchObject({ needsReview: true, confidence: 0.5 });
    // Low confidence → neither entry is pulled out of recall.
    expect(entryUpdateMany).not.toHaveBeenCalled();
  });

  test('a RESOLVED contradiction record short-circuits without calling the LLM', async () => {
    state.existingContradiction = { id: 99, resolution: 'dismiss' };

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(contradictionDeleteCalls).toHaveLength(0);
  });

  test('an unresolved pair whose content is unchanged still short-circuits', async () => {
    state.existingContradiction = {
      id: 88,
      resolution: null,
      entryAId: 1,
      entryBId: 2,
      contentHashAAtDetection: 'hash-1',
      contentHashBAtDetection: 'hash-2',
    };

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(contradictionDeleteCalls).toHaveLength(0);
  });

  test('content change on an unresolved pair triggers re-detection instead of short-circuiting', async () => {
    // entry 1's content was corrected since detection → its stored hash is stale.
    state.entries.set(1, entry(1, { contentHash: 'hash-1-corrected' }));
    state.existingContradiction = {
      id: 77,
      resolution: null,
      entryAId: 1,
      entryBId: 2,
      contentHashAAtDetection: 'hash-1', // old hash, no longer matches
      contentHashBAtDetection: 'hash-2',
    };
    state.aiResponse = structuredContradiction(0.9);

    const count = await detectContradictions(1);

    // Stale row dropped, LLM consulted again, fresh row created.
    expect(contradictionDeleteCalls).toEqual([{ where: { id: 77 } }]);
    expect(sendAIMessage).toHaveBeenCalled();
    expect(count).toBe(1);
    expect(contradictionCreateCalls).toHaveLength(1);
  });

  test('the open-contradiction cap stops before calling the LLM', async () => {
    state.openCount = 3; // MAX_OPEN_PER_ENTRY default

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  test('a near-duplicate pair is deduped without an LLM call', async () => {
    state.entries.set(2, entry(2, { title: 'entry-1', content: state.entries.get(1)!.content }));

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  test('an LLM failure is skipped without throwing', async () => {
    sendAIMessage.mockImplementationOnce(() => Promise.reject(new Error('provider down')));

    const count = await detectContradictions(1);

    expect(count).toBe(0);
    expect(contradictionCreateCalls).toHaveLength(0);
  });

  /** 否定説明の応答は行の作成・知識の更新・イベント記録のいずれも起こさない。 */
  async function expectNothingRecorded(response: string): Promise<void> {
    state.aiResponse = response;
    expect(await detectContradictions(1)).toBe(0);
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(contradictionCreateCalls).toEqual([]);
    expect(entryUpdateMany).not.toHaveBeenCalled();
    expect(appendEvent).not.toHaveBeenCalled();
  }

  test('CONTRADICTION でも説明が「矛盾がない」なら記録しない', async () => {
    await expectNothingRecorded(structuredContradiction(0.9, 'どちらのエントリにも矛盾がない'));
  });

  test('全角コロンの説明「矛盾しない」は低確信度でも記録しない', async () => {
    await expectNothingRecorded(
      structuredContradiction(0.5, '両立するため矛盾しない').replace('説明: ', '説明：'),
    );
  });

  test('説明の2行目にある否定語でも記録しない', async () => {
    await expectNothingRecorded(
      structuredContradiction(0.9, '対象が異なる。\nしたがって矛盾しない。'),
    );
  });

  test('主張文だけに否定語があり説明にない場合は記録する', async () => {
    state.aiResponse = structuredContradiction(0.9).replace(
      '主張している\n引用箇所A',
      '主張し、他方とは矛盾しないとする\n引用箇所A',
    );
    expect(state.aiResponse).toContain('矛盾しない');
    expect(await detectContradictions(1)).toBe(1);
    expect(contradictionCreateCalls).toHaveLength(1);
  });
});
