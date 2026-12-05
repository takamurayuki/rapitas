/**
 * claude-alias-map.test
 *
 * Case table for the learned Claude alias → official model id mapping: expiry,
 * tier-table acceptance, read failures and what each name resolves to.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const warn = mock((_fields: Record<string, unknown>, _message?: string) => {});
const logger = { info: () => {}, error: () => {}, warn, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

type Row = { correlationId?: string; payload: unknown; createdAt: Date };
let rows: Row[] = [];
let readMode: 'ok' | 'throw' | 'hang' = 'ok';
let writeFails = false;
const queryEvents = mock(async (options: { correlationId?: string; limit?: number }) => {
  if (readMode === 'throw') throw new Error('timeline unavailable');
  if (readMode === 'hang') return new Promise<never>(() => {});
  const events = rows
    .filter((r) => r.correlationId === options.correlationId)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, options.limit ?? 50);
  return { events, total: events.length, limit: 50, offset: 0 };
});
const appendEvent = mock(async (event: { correlationId?: string; payload: unknown }) => {
  if (writeFails) throw new Error('db down');
  rows.push({ ...event, createdAt: new Date() });
  return { id: rows.length };
});
mock.module('../../memory/timeline', () => ({ appendEvent, queryEvents }));

const { isClaudeAlias, recordClaudeAlias, lookupClaudeAlias, resolveClaudeModelName } =
  await import('./claude-alias-map');

const DAY = 24 * 60 * 60 * 1000;
const learned = (alias: string, model: string, ageMs = 0): void => {
  rows.push({
    correlationId: `claude_alias_${alias}`,
    payload: { alias, model },
    createdAt: new Date(Date.now() - ageMs),
  });
};
const reasons = () => warn.mock.calls.map((c) => c[0]?.reason).filter(Boolean);

beforeEach(() => {
  rows = [];
  readMode = 'ok';
  writeFails = false;
  warn.mockClear();
  queryEvents.mockClear();
  appendEvent.mockClear();
});

describe('isClaudeAlias', () => {
  test.each(['sonnet', 'opus', 'haiku'])('%s は別名', (name) => {
    expect(isClaudeAlias(name)).toBe(true);
  });
  test.each(['claude-sonnet-5-5', 'gpt-6-astra', '', 'Sonnet 5', undefined, null])(
    '%p は別名でない',
    (name) => {
      expect(isClaudeAlias(name)).toBe(false);
    },
  );
});

describe('lookupClaudeAlias', () => {
  test('対応がなければ none', async () => {
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'none' });
  });

  test('7日の手前は fresh、7日を超えると expired', async () => {
    learned('sonnet', 'claude-sonnet-5-5', 7 * DAY - 60_000);
    expect(await lookupClaudeAlias('sonnet')).toEqual({
      status: 'fresh',
      model: 'claude-sonnet-5-5',
    });
    rows = [];
    learned('sonnet', 'claude-sonnet-5-5', 7 * DAY + 60_000);
    expect(await lookupClaudeAlias('sonnet')).toEqual({
      status: 'expired',
      model: 'claude-sonnet-5-5',
    });
  });

  test.each([
    ['表に無い版', 'claude-sonnet-9-9'],
    ['日付付き id', 'claude-sonnet-5-5-20261001'],
    ['接尾辞付き', 'claude-sonnet-5-5[1m]'],
    ['別系統の表の id', 'claude-opus-5-5'],
  ])('%s（%s）は unlisted', async (_label, model) => {
    learned('sonnet', model);
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'unlisted', model });
  });

  test('後着の行を使う', async () => {
    learned('sonnet', 'claude-sonnet-9-9', DAY);
    learned('sonnet', 'claude-sonnet-5-5');
    expect((await lookupClaudeAlias('sonnet')).status).toBe('fresh');
  });

  test('壊れた payload は none', async () => {
    rows.push({ correlationId: 'claude_alias_sonnet', payload: null, createdAt: new Date() });
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'none' });
  });

  test('読み出し失敗は unavailable', async () => {
    readMode = 'throw';
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'unavailable' });
  });

  test('読み出しが返らなければ打ち切って unavailable', async () => {
    readMode = 'hang';
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'unavailable' });
  }, 5_000);
});

describe('recordClaudeAlias', () => {
  test('claude- で始まる id を保存し、読み出せる', async () => {
    await recordClaudeAlias('opus', 'claude-opus-5-5');
    expect(await lookupClaudeAlias('opus')).toEqual({ status: 'fresh', model: 'claude-opus-5-5' });
  });

  test.each(['opus', 'gpt-6-astra', ''])('claude- でない %p は保存しない', async (model) => {
    await recordClaudeAlias('opus', model);
    expect(appendEvent).not.toHaveBeenCalled();
  });

  test('保存の失敗は投げず警告する', async () => {
    writeFails = true;
    await expect(recordClaudeAlias('opus', 'claude-opus-5-5')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});

describe('resolveClaudeModelName', () => {
  test('fresh の別名は正式名になる', async () => {
    learned('sonnet', 'claude-sonnet-5-5');
    expect(await resolveClaudeModelName('sonnet', {})).toBe('claude-sonnet-5-5');
    expect(reasons()).toEqual([]);
  });

  test.each([
    ['no-mapping', () => {}],
    ['expired', () => learned('sonnet', 'claude-sonnet-5-5', 8 * DAY)],
    ['unlisted', () => learned('sonnet', 'claude-sonnet-9-9')],
    ['unavailable', () => void (readMode = 'throw')],
  ])('別名のまま渡し、理由 %s をログに残す', async (reason, arrange) => {
    arrange();
    expect(await resolveClaudeModelName('sonnet', { taskId: 1 })).toBe('sonnet');
    expect(reasons()).toEqual([reason]);
  });

  test('unlisted は学んだ id もログに残す', async () => {
    learned('sonnet', 'claude-sonnet-9-9');
    await resolveClaudeModelName('sonnet', {});
    expect(warn.mock.calls.at(-1)![0].learnedModel).toBe('claude-sonnet-9-9');
  });

  test('期限切れの対応と同じ正式名は別名へ戻す（relearn）', async () => {
    learned('sonnet', 'claude-sonnet-5-5', 8 * DAY);
    expect(await resolveClaudeModelName('claude-sonnet-5-5', {})).toBe('sonnet');
    expect(reasons()).toEqual(['relearn']);
  });

  test.each([
    ['対応なし', () => {}],
    ['fresh', () => learned('sonnet', 'claude-sonnet-5-5')],
    ['期限切れだが別の id', () => learned('sonnet', 'claude-sonnet-9-9', 8 * DAY)],
    ['読み出し失敗', () => void (readMode = 'throw')],
  ])('正式名は %s ならそのまま', async (_label, arrange) => {
    arrange();
    expect(await resolveClaudeModelName('claude-sonnet-5-5', {})).toBe('claude-sonnet-5-5');
  });

  test.each(['gpt-6-astra', 'gemini-4-pro', 'llama3', ''])(
    'Claude 以外の %p は timeline を読まずに素通し',
    async (id) => {
      expect(await resolveClaudeModelName(id, {})).toBe(id);
      expect(queryEvents).not.toHaveBeenCalled();
    },
  );
});
