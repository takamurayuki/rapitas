/**
 * claude-probe.test
 *
 * Shows that the name chosen for Claude changes with the presence of an API key,
 * and that the learned alias mapping restores the official id without one.
 * `spawn`, `fetch`, the database and the timeline are all replaced.
 */
import { describe, test, expect, mock, spyOn, beforeEach, afterAll } from 'bun:test';
import { EventEmitter } from 'events';
import * as childProcess from 'child_process';

const logger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../../../config/logger', () => ({ createLogger: () => logger, logger }));

let apiKey: string | null = null;
mock.module('../../../../config/database', () => ({
  prisma: {
    userSettings: {
      findFirst: async () => (apiKey ? { claudeApiKeyEncrypted: apiKey } : null),
    },
    aIAgentConfig: { findMany: async () => [] },
  },
}));
mock.module('../../../../utils/common/secret-store', () => ({
  resolveStoredSecret: (value: string) => value,
}));

type Row = { correlationId?: string; payload: unknown; createdAt: Date };
let rows: Row[] = [];
mock.module('../../../memory/timeline', () => ({
  appendEvent: async () => ({ id: 1 }),
  queryEvents: async (options: { correlationId?: string }) => {
    const events = rows.filter((r) => r.correlationId === options.correlationId);
    return { events, total: events.length, limit: 50, offset: 0 };
  },
}));

// The other providers are irrelevant here and must not touch real CLIs or ports.
const absent = (provider: string) => async () => ({ provider, available: false, models: [] });
mock.module('./openai-probe', () => ({ probeOpenAi: absent('openai') }));
mock.module('./gemini-probe', () => ({ probeGemini: absent('gemini') }));
mock.module('./ollama-probe', () => ({ probeOllama: absent('ollama') }));

const HELP = "--model <model>  Provide an alias (e.g. 'sonnet' or 'opus')";
mock.module('child_process', () => ({
  ...childProcess,
  spawn: (_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() {} });
    queueMicrotask(() => {
      if (args.includes('--help')) child.stdout.emit('data', Buffer.from(HELP));
      child.emit('close', 0);
    });
    return child;
  },
}));

const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () =>
  Response.json({
    data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-opus-5-5' }],
  })) as unknown as typeof fetch);
afterAll(() => fetchSpy.mockRestore());

const { probeClaude } = await import('./claude-probe');
const { selectBestModel, discoverModels } = await import('..');
const { useScratchDir } = await import('../new-model-discovery.fixtures');
const { writeModelOverrides } = await import('../../model-tier-table/model-overrides-store');
const { MODEL_TIER_TABLE } = await import('../../model-tier-table/tier-table');

const DAY = 24 * 60 * 60 * 1000;
const learned = (alias: string, model: string, ageMs = 0): void => {
  rows.push({
    correlationId: `claude_alias_${alias}`,
    payload: { alias, model },
    createdAt: new Date(Date.now() - ageMs),
  });
};
const ids = async () => (await probeClaude()).models.map((m) => m.id).sort();

beforeEach(() => {
  apiKey = null;
  rows = [];
  fetchSpy.mockClear();
});

describe('probeClaude: API キーの有無で名前が変わる', () => {
  test('キーあり: REST の正式名', async () => {
    apiKey = 'k';
    expect(await ids()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
  });

  test('キーなし・対応なし: 別名のまま', async () => {
    expect(await ids()).toEqual(['opus', 'sonnet']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('キーなし・対応あり: 正式名に置換し、ティアと費用を表から取る', async () => {
    learned('sonnet', 'claude-sonnet-5-5');
    learned('opus', 'claude-opus-5-5');
    const { models } = await probeClaude();
    expect(models.map((m) => m.id).sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    const opus = models.find((m) => m.id === 'claude-opus-5-5')!;
    expect(opus).toMatchObject({ label: 'claude-opus-5-5', tier: 'premium', source: 'cli-alias' });
    expect(opus.costPer1kTokens).toBeGreaterThan(0);
  });

  test('キーなし・期限切れ: 別名のまま', async () => {
    learned('sonnet', 'claude-sonnet-5-5', 8 * DAY);
    expect(await ids()).toEqual(['opus', 'sonnet']);
  });

  test('--help に無い系統（haiku）は対応があっても増えない', async () => {
    learned('haiku', 'claude-haiku-5-5');
    expect(await ids()).toEqual(['opus', 'sonnet']);
  });
});

describe('selectBestModel の standard', () => {
  const pick = async () => {
    await discoverModels(true, {});
    const picked = await selectBestModel({ desiredTier: 'standard', preferredProvider: 'claude' });
    return picked?.model.id;
  };

  test.each([
    ['キーあり', () => void (apiKey = 'k'), 'claude-sonnet-5-5'],
    ['キーなし、対応なし', () => {}, 'sonnet'],
    ['キーなし、対応あり', () => learned('sonnet', 'claude-sonnet-5-5'), 'claude-sonnet-5-5'],
    ['キーなし、期限切れ', () => learned('sonnet', 'claude-sonnet-5-5', 8 * DAY), 'sonnet'],
  ])('%s', async (_label, arrange, expected) => {
    arrange();
    expect(await pick()).toBe(expected);
  });
});

describe('superseded learned ids', () => {
  test('probe does not substitute a superseded learned id', async () => {
    const scratch = useScratchDir();
    try {
      const old = MODEL_TIER_TABLE.find((e) => e.modelId === 'claude-sonnet-5-5')!;
      writeModelOverrides([{ ...old, status: 'deprecated', aliases: [], cliAlias: null }]);
      learned('sonnet', 'claude-sonnet-5-5');
      expect(await ids()).toEqual(['opus', 'sonnet']);
    } finally {
      scratch.cleanup();
    }
  });
});
