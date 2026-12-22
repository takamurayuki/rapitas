/**
 * model-overrides-store strict read tests
 *
 * inspectModelOverrides tells absent, ok (including an empty list), and corrupt
 * files apart, which readModelOverrides (lenient by design) cannot.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { inspectModelOverrides, setModelOverridesDirForTest } from './model-overrides-store';
import { MODEL_TIER_TABLE } from './tier-table-data';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rapitas-overrides-strict-'));
  setModelOverridesDirForTest(dir);
});
afterEach(() => {
  setModelOverridesDirForTest(null);
  rmSync(dir, { recursive: true, force: true });
});

const write = (value: unknown) =>
  writeFileSync(
    join(dir, 'model-overrides.json'),
    typeof value === 'string' ? value : JSON.stringify(value),
  );

describe('inspectModelOverrides', () => {
  it('absent when there is no file', () => {
    expect(inspectModelOverrides()).toEqual({ state: 'absent' });
  });

  it('ok with zero rows for an empty list', () => {
    write({ version: 1, entries: [] });
    expect(inspectModelOverrides()).toEqual({ state: 'ok', entries: [] });
  });

  it('ok with valid rows', () => {
    write({ version: 1, entries: [MODEL_TIER_TABLE[0]] });
    const result = inspectModelOverrides();
    expect(result.state).toBe('ok');
  });

  it('corrupt for broken JSON', () => {
    write('{ nope');
    expect(inspectModelOverrides().state).toBe('corrupt');
  });

  it('corrupt when the shape is not an entries object', () => {
    write([]);
    expect(inspectModelOverrides().state).toBe('corrupt');
    write({ version: 2, entries: [] });
    expect(inspectModelOverrides().state).toBe('corrupt');
  });

  it('corrupt when a single row is invalid', () => {
    write({ version: 1, entries: [MODEL_TIER_TABLE[0], { modelId: 'bad' }] });
    expect(inspectModelOverrides().state).toBe('corrupt');
  });
});
