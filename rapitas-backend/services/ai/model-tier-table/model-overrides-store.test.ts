/**
 * model-overrides-store.test
 *
 * Layering of model-overrides.json over the shipped table: broken / missing
 * file fallbacks, override-wins merging, and the entry points (findModelEntry,
 * seatableEntries, planSeats, latestModelInFamily) that must see the rows.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

const error = mock((_fields: Record<string, unknown>, _message?: string) => {});
const logger = { info: () => {}, error, warn: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

// NOTE: dynamic imports — static imports are hoisted above mock.module and would bind the real logger.
const { getCycleLogFilePath } = await import('../../observability/cycle-event-logger');
const {
  MODEL_OVERRIDES_FILE,
  getModelOverridesDir,
  getModelOverridesPath,
  setModelOverridesDirForTest,
  setModelOverridesFstatForTest,
  writeModelOverrides,
} = await import('./model-overrides-store');
const { appendModelOverrideHistory } = await import('./model-overrides-history');
const { planSeats, executorRefOf } = await import('./seat-planner');
const { MODEL_TIER_TABLE } = await import('./tier-table-data');
const { findModelEntry, latestModelInFamily, seatableEntries } = await import('./tier-table');
import type { ModelTierEntry } from './tier-table-types';

const SONNET_55 = MODEL_TIER_TABLE.find((e) => e.modelId === 'claude-sonnet-5-5')!;

/** A 5.6 row copied from 5.5 (price and tier written down as unverified). */
const sonnet56: ModelTierEntry = {
  ...SONNET_55,
  modelId: 'claude-sonnet-5-6',
  displayName: 'Claude Sonnet 5.6',
  aliases: ['sonnet'],
  unverified: ['料金', '段'],
};
const sonnet55Deprecated: ModelTierEntry = { ...SONNET_55, aliases: [], status: 'deprecated' };

let dir: string;
const overridesPath = () => join(dir, MODEL_OVERRIDES_FILE);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'model-overrides-'));
  setModelOverridesDirForTest(dir);
  error.mockClear();
});
afterEach(() => {
  setModelOverridesDirForTest(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('有効な一覧', () => {
  test('ファイルを消すと既定に戻る', () => {
    writeModelOverrides([sonnet56]);
    expect(findModelEntry('claude-sonnet-5-6')?.modelId).toBe('claude-sonnet-5-6');
    rmSync(overridesPath());
    expect(findModelEntry('claude-sonnet-5-6')).toBeNull();
    expect(findModelEntry('sonnet')?.modelId).toBe('claude-sonnet-5-5');
    expect(error).not.toHaveBeenCalled();
  });

  test('壊れた JSON は既定で動きエラーを出す', () => {
    writeFileSync(overridesPath(), '{ not json');
    expect(findModelEntry('sonnet')?.modelId).toBe('claude-sonnet-5-5');
    expect(seatableEntries({ vendors: ['anthropic'] }).length).toBeGreaterThan(0);
    findModelEntry('sonnet');
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('空ファイルも既定のみでエラーを 1 回出す', () => {
    writeFileSync(overridesPath(), '');
    expect(findModelEntry('opus')).not.toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('entries が空なら既定のみ', () => {
    writeModelOverrides([]);
    expect(seatableEntries({ vendors: ['anthropic', 'openai', 'google'] })).toEqual(
      MODEL_TIER_TABLE.filter((e) => e.status === 'current'),
    );
    expect(error).not.toHaveBeenCalled();
  });

  test('version が違う・entries が配列でない場合も既定のみ', () => {
    writeFileSync(overridesPath(), JSON.stringify({ version: 2, entries: [sonnet56] }));
    expect(findModelEntry('claude-sonnet-5-6')).toBeNull();
    writeFileSync(overridesPath(), JSON.stringify({ version: 1, entries: 'x' }));
    expect(findModelEntry('claude-sonnet-5-6')).toBeNull();
    expect(error).toHaveBeenCalledTimes(2);
  });

  test('上書きの行が findModelEntry に出る', () => {
    expect(findModelEntry('claude-sonnet-5-6')).toBeNull();
    writeModelOverrides([sonnet56]);
    expect(findModelEntry('claude-sonnet-5-6')?.displayName).toBe('Claude Sonnet 5.6');
    expect(findModelEntry('models/Claude-Sonnet-5-6')?.modelId).toBe('claude-sonnet-5-6');
  });

  test('書いた直後に有効な一覧へ反映される', () => {
    writeModelOverrides([sonnet56]);
    expect(seatableEntries({ vendors: ['anthropic'] }).map((e) => e.modelId)).toContain(
      'claude-sonnet-5-6',
    );
    writeModelOverrides([]);
    expect(seatableEntries({ vendors: ['anthropic'] }).map((e) => e.modelId)).not.toContain(
      'claude-sonnet-5-6',
    );
  });

  test('重なる modelId は上書きが勝つ', () => {
    writeModelOverrides([sonnet55Deprecated]);
    expect(findModelEntry('claude-sonnet-5-5')?.status).toBe('deprecated');
    expect(seatableEntries({ vendors: ['anthropic'] }).map((e) => e.modelId)).not.toContain(
      'claude-sonnet-5-5',
    );
    const count = MODEL_TIER_TABLE.filter((e) => e.modelId === 'claude-sonnet-5-5').length;
    expect(count).toBe(1);
  });

  test('上書き内の重複は後勝ち', () => {
    writeModelOverrides([sonnet56, { ...sonnet56, displayName: 'second' }]);
    expect(findModelEntry('claude-sonnet-5-6')?.displayName).toBe('second');
    const rows = seatableEntries({ vendors: ['anthropic'] }).filter(
      (e) => e.modelId === 'claude-sonnet-5-6',
    );
    expect(rows).toHaveLength(1);
  });

  test('不正な行だけ除外される', () => {
    writeFileSync(
      overridesPath(),
      JSON.stringify({ version: 1, entries: [{ modelId: 'broken' }, sonnet56, 'x', null] }),
    );
    expect(findModelEntry('broken')).toBeNull();
    expect(findModelEntry('claude-sonnet-5-6')).not.toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('別名 sonnet は上書きの行が取り、古い版は席に置かれない', () => {
    writeModelOverrides([sonnet55Deprecated, sonnet56]);
    expect(findModelEntry('sonnet')?.modelId).toBe('claude-sonnet-5-6');
    const ids = seatableEntries({ vendors: ['anthropic'], cliOnly: true }).map((e) => e.modelId);
    expect(ids).toContain('claude-sonnet-5-6');
    expect(ids).not.toContain('claude-sonnet-5-5');
  });

  test('読み取り中にファイルが消えたら既定に戻る', () => {
    // 5.6 を見たあとファイルを壊すと、次の参照は既定に戻りエラーを 1 回出す。
    writeModelOverrides([sonnet56]);
    expect(findModelEntry('claude-sonnet-5-6')).not.toBeNull();
    writeFileSync(overridesPath(), '[[[');
    expect(findModelEntry('claude-sonnet-5-6')).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('stat は通るが読めないファイルは既定に戻りエラーを出す', () => {
    // A directory at the file path: statSync succeeds, readFileSync throws EISDIR.
    mkdirSync(overridesPath());
    expect(findModelEntry('sonnet')?.modelId).toBe('claude-sonnet-5-5');
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('fstat 失敗も既定へ戻り例外を漏らさずエラーを 1 回記録する', () => {
    writeModelOverrides([sonnet56]);
    setModelOverridesFstatForTest(() => {
      throw new Error('EIO injected');
    });
    try {
      expect(findModelEntry('claude-sonnet-5-6')).toBeNull();
      expect(findModelEntry('sonnet')?.modelId).toBe('claude-sonnet-5-5');
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      setModelOverridesFstatForTest(null);
    }
    expect(findModelEntry('claude-sonnet-5-6')).not.toBeNull();
  });

  test('同じ大きさで書き換えても直後に反映される', () => {
    const a = { ...sonnet56, displayName: 'AAAA' };
    const b = { ...sonnet56, displayName: 'BBBB' };
    writeModelOverrides([a]);
    expect(findModelEntry('claude-sonnet-5-6')?.displayName).toBe('AAAA');
    writeModelOverrides([b]);
    expect(findModelEntry('claude-sonnet-5-6')?.displayName).toBe('BBBB');
  });

  test('データディレクトリが無くても作って書く', () => {
    const nested = join(dir, 'a', 'b');
    setModelOverridesDirForTest(nested);
    writeModelOverrides([sonnet56]);
    expect(findModelEntry('claude-sonnet-5-6')).not.toBeNull();
  });

  test('書き込み後に一時ファイルが残らない', () => {
    writeModelOverrides([sonnet56]);
    writeModelOverrides([sonnet56]);
    expect(readdirSync(dir)).toEqual([MODEL_OVERRIDES_FILE]);
  });
});

describe('入口からの確認', () => {
  test('上書きの行が planSeats の席の候補に出る', () => {
    writeModelOverrides([sonnet55Deprecated, sonnet56]);
    const plan = planSeats({
      requirements: [
        { seatId: 'reviewer-2', role: 'reviewer', minTier: 'standard', independentOf: [] },
      ],
      candidates: seatableEntries({ vendors: ['anthropic'] }).filter((e) =>
        e.modelId.startsWith('claude-sonnet'),
      ),
      executor: executorRefOf('claude-haiku-5-5'),
    });
    const placed = plan.seats.map((s) => s.entry.modelId);
    expect(placed).toContain('claude-sonnet-5-6');
    expect(placed).not.toContain('claude-sonnet-5-5');
  });

  test('上書きに 5.6 を足すと sonnet が 5.6 を返す', () => {
    expect(latestModelInFamily('anthropic', 'sonnet')?.modelId).toBe('claude-sonnet-5-5');
    writeModelOverrides([sonnet56]);
    expect(latestModelInFamily('anthropic', 'sonnet')?.modelId).toBe('claude-sonnet-5-6');
    expect(latestModelInFamily('anthropic', 'mythos')).toBeNull();
  });
});

describe('データディレクトリと履歴', () => {
  test('データディレクトリはログの親から求める', () => {
    setModelOverridesDirForTest(null);
    expect(getModelOverridesDir()).toBe(dirname(dirname(getCycleLogFilePath())));
    expect(getModelOverridesPath()).toBe(join(getModelOverridesDir(), MODEL_OVERRIDES_FILE));
  });

  test('2 回の追記が別々の行になる', () => {
    appendModelOverrideHistory({
      at: '2026-12-22T00:00:00.000Z',
      fromModelId: 'claude-sonnet-5-5',
      toModelId: 'claude-sonnet-5-6',
      role: 'implementer',
    });
    appendModelOverrideHistory({ fromModelId: 'a', toModelId: 'b', role: 'table' });
    const lines = readFileSync(join(dir, 'model-overrides-history.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({
      at: '2026-12-22T00:00:00.000Z',
      fromModelId: 'claude-sonnet-5-5',
      toModelId: 'claude-sonnet-5-6',
      role: 'implementer',
    });
    expect(Number.isNaN(Date.parse(lines[1].at))).toBe(false);
  });

  test('履歴が追記専用で既存行を壊さない', () => {
    appendModelOverrideHistory({ fromModelId: 'a', toModelId: 'b', role: 'r' });
    appendFileSync(join(dir, 'model-overrides-history.ndjson'), '');
    expect(readFileSync(join(dir, 'model-overrides-history.ndjson'), 'utf8').endsWith('\n')).toBe(
      true,
    );
  });
});

describe('作業用コピーからの本番データへの書き込み', () => {
  const originalCwd = process.cwd();
  // Production-shaped, but under the scratch dir: the real data directory is never a target here.
  const prodDir = () => join(dir, 'rapitas-desktop', '.data');
  const history = () => ({ fromModelId: 'a', toModelId: 'b', role: 'table' });

  const enterWorkingCopy = (folder: string) => {
    const copy = join(dir, folder, 'x');
    mkdirSync(copy, { recursive: true });
    process.chdir(copy);
  };

  // Restored before the outer afterEach removes `dir`: Windows cannot delete the cwd.
  afterEach(() => process.chdir(originalCwd));

  test('refuses overrides write from a .worktrees cwd', () => {
    setModelOverridesDirForTest(prodDir());
    enterWorkingCopy('.worktrees');
    expect(() => writeModelOverrides([sonnet56])).toThrow();
    expect(error).toHaveBeenCalledTimes(1);
    expect(existsSync(prodDir())).toBe(false);
  });

  test('refuses history append from a .verification-logs cwd', () => {
    setModelOverridesDirForTest(prodDir());
    enterWorkingCopy('.verification-logs');
    expect(() => appendModelOverrideHistory(history())).toThrow();
    expect(error).toHaveBeenCalledTimes(1);
    expect(existsSync(prodDir())).toBe(false);
  });

  test('keeps existing files untouched on refusal', () => {
    mkdirSync(prodDir(), { recursive: true });
    const list = join(prodDir(), MODEL_OVERRIDES_FILE);
    const log = join(prodDir(), 'model-overrides-history.ndjson');
    writeFileSync(list, '{"version":1,"entries":[]}');
    writeFileSync(log, '{"torn":');
    setModelOverridesDirForTest(prodDir());
    enterWorkingCopy('.worktrees');
    expect(() => writeModelOverrides([sonnet56])).toThrow();
    expect(() => appendModelOverrideHistory(history())).toThrow();
    expect(readFileSync(list, 'utf8')).toBe('{"version":1,"entries":[]}');
    expect(readFileSync(log, 'utf8')).toBe('{"torn":');
    expect(readdirSync(prodDir()).sort()).toEqual([
      'model-overrides-history.ndjson',
      MODEL_OVERRIDES_FILE,
    ]);
  });

  test('refuses an empty entries write too', () => {
    setModelOverridesDirForTest(prodDir());
    enterWorkingCopy('.worktrees');
    expect(() => writeModelOverrides([])).toThrow();
    expect(existsSync(prodDir())).toBe(false);
  });

  test('allows scratch writes from a working copy', () => {
    enterWorkingCopy('.worktrees');
    writeModelOverrides([sonnet56]);
    appendModelOverrideHistory(history());
    expect(existsSync(overridesPath())).toBe(true);
    expect(existsSync(join(dir, 'model-overrides-history.ndjson'))).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });
});
