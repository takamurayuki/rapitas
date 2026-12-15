/**
 * intent-shadow-records.test
 *
 * What the shadow run's numbers must not do: count a skipped call against the
 * agreement rate, mix models, or report zero when the files could not be read.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendIntentShadowRecord,
  readIntentShadowStats,
  setIntentShadowDir,
  type IntentShadowRecord,
} from './intent-shadow-records';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'intent-shadow-records-'));
  setIntentShadowDir(dir);
});

afterEach(async () => {
  setIntentShadowDir();
  await rm(dir, { recursive: true, force: true });
});

const compared = (
  over: Partial<Extract<IntentShadowRecord, { status: 'compared' }>> = {},
): IntentShadowRecord => ({
  v: 1,
  at: '2026-12-04T01:00:00.000Z',
  status: 'compared',
  model: 'qwen2.5:0.5b',
  primaryLabel: 'create',
  shadowLabel: 'create',
  primaryMs: 100,
  shadowMs: 300,
  ...over,
});

const skipped = (
  over: Partial<Extract<IntentShadowRecord, { status: 'skipped' }>> = {},
): IntentShadowRecord => ({
  v: 1,
  at: '2026-12-04T02:00:00.000Z',
  status: 'skipped',
  reason: 'timeout',
  model: 'qwen2.5:0.5b',
  primaryLabel: 'create',
  primaryMs: 999,
  shadowMs: 5000,
  ...over,
});

describe('aggregating', () => {
  test('skipped calls stay out of the agreement rate and out of the latencies', async () => {
    await appendIntentShadowRecord(compared());
    await appendIntentShadowRecord(compared({ shadowLabel: 'ask', shadowMs: 500 }));
    await appendIntentShadowRecord(skipped());
    await appendIntentShadowRecord(skipped({ reason: 'unparseable' }));

    const stats = await readIntentShadowStats();
    expect(stats).toMatchObject({ total: 4, compared: 2, skipped: 2, unparseable: 1 });
    expect(stats.skippedByReason).toMatchObject({ timeout: 1, unparseable: 1, error: 0 });
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({
      model: 'qwen2.5:0.5b',
      total: 4,
      compared: 2,
      matched: 1,
      agreementRate: 0.5,
      skipped: 2,
      unparseable: 1,
      latencyMs: { primary: { avg: 100, max: 100 }, shadow: { avg: 400, max: 500 } },
    });
    expect(stats.firstAt).toBe('2026-12-04T01:00:00.000Z');
    expect(stats.lastAt).toBe('2026-12-04T02:00:00.000Z');
  });

  test('models get their own rows, and a row with nothing compared has no rate', async () => {
    await appendIntentShadowRecord(compared({ model: 'llama3' }));
    await appendIntentShadowRecord(skipped({ model: null, reason: 'unavailable' }));

    const stats = await readIntentShadowStats();
    expect(stats.byModel.map((r) => r.model).sort()).toEqual(['llama3', null].sort());
    const none = stats.byModel.find((r) => r.model === null);
    expect(none).toMatchObject({ compared: 0, agreementRate: null, latencyMs: null });
    expect(stats.byModel.find((r) => r.model === 'llama3')?.agreementRate).toBe(1);
    expect(stats).not.toHaveProperty('agreementRate');
  });

  test('broken or foreign lines are counted, not trusted', async () => {
    await appendIntentShadowRecord(compared());
    await appendFile(
      join(dir, 'intent-shadow-2026-12-04.ndjson'),
      '{"v":1,"status":"comp\n{"v":2}\nnull\n',
    );
    await writeFile(join(dir, 'other.ndjson'), 'garbage\n');

    const stats = await readIntentShadowStats();
    expect(stats).toMatchObject({ total: 1, invalidLines: 3 });
  });

  test('concurrent appends all land', async () => {
    await Promise.all(Array.from({ length: 20 }, () => appendIntentShadowRecord(compared())));
    expect((await readIntentShadowStats()).total).toBe(20);
    expect(await readdir(dir)).toHaveLength(1);
  });
});

describe('failures', () => {
  test('a missing directory reads as no records', async () => {
    setIntentShadowDir(join(dir, 'absent'));
    expect(await readIntentShadowStats()).toMatchObject({
      total: 0,
      compared: 0,
      byModel: [],
      firstAt: null,
      lastAt: null,
    });
  });

  test('any other read failure is thrown rather than shown as zero', async () => {
    const file = join(dir, 'not-a-directory');
    await writeFile(file, 'x');
    setIntentShadowDir(file);
    await expect(readIntentShadowStats()).rejects.toThrow();
  });

  test('a write failure returns false without throwing', async () => {
    const file = join(dir, 'not-a-directory');
    await writeFile(file, 'x');
    setIntentShadowDir(file);
    expect(await appendIntentShadowRecord(compared())).toBe(false);
  });
});
