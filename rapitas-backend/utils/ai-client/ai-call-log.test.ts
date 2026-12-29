/**
 * ai-call-log tests
 *
 * Pins the one-line-per-call record: eight whitelisted fields, null tokens when the
 * provider reports none, and no throw when the write fails.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AI_CALLER, getAiCallLogPath, recordAiCall, sanitizeCaller } from './ai-call-log';

let dir: string;
let saved: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-call-log-'));
  saved = process.env.RAPITAS_DATA_DIR;
  process.env.RAPITAS_DATA_DIR = dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = saved;
  rmSync(dir, { recursive: true, force: true });
});

function readLines(): Record<string, unknown>[] {
  const p = getAiCallLogPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const base = {
  caller: AI_CALLER.planGrowth,
  provider: 'claude',
  model: 'm1',
  inputTokens: 10,
  outputTokens: 5,
  durationMs: 42,
  ok: true,
};

describe('recordAiCall', () => {
  test('場面1: 8項目そろった1行を追記する', () => {
    recordAiCall(base);
    const rows = readLines();
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(
      [
        'caller',
        'durationMs',
        'inputTokens',
        'model',
        'ok',
        'outputTokens',
        'provider',
        't',
      ].sort(),
    );
    expect(rows[0]).toMatchObject({
      caller: 'plan-growth',
      provider: 'claude',
      model: 'm1',
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 42,
      ok: true,
    });
    expect(Number.isNaN(Date.parse(String(rows[0].t)))).toBe(false);
  });

  test('場面2: トークンが無い応答は null で記録する', () => {
    recordAiCall({ ...base, inputTokens: undefined, outputTokens: undefined });
    const row = readLines()[0];
    expect(row.inputTokens).toBeNull();
    expect(row.outputTokens).toBeNull();
  });

  test('トークン 0 は 0 として記録する', () => {
    recordAiCall({ ...base, inputTokens: 0, outputTokens: 0 });
    const row = readLines()[0];
    expect(row.inputTokens).toBe(0);
    expect(row.outputTokens).toBe(0);
  });

  test('場面3: 書き込み失敗でも例外を投げない', () => {
    const blocker = join(dir, 'file');
    writeFileSync(blocker, 'x');
    process.env.RAPITAS_DATA_DIR = blocker; // mkdir under a regular file fails
    expect(() => recordAiCall(base)).not.toThrow();
  });

  test('プロンプトと応答の本文を記録しない', () => {
    const extra = {
      ...base,
      prompt: 'SECRET-PROMPT',
      content: 'SECRET-REPLY',
      error: 'SECRET-ERR',
    };
    recordAiCall(extra as typeof base);
    const raw = readFileSync(getAiCallLogPath(), 'utf8');
    expect(raw).not.toContain('SECRET');
  });

  test('日本語のモデル名はそのまま記録する', () => {
    recordAiCall({ ...base, model: 'モデル' });
    expect(readLines()[0].model).toBe('モデル');
  });
});

describe('sanitizeCaller', () => {
  test('caller 未指定は unknown になる', () => {
    expect(sanitizeCaller(undefined)).toBe('unknown');
    expect(sanitizeCaller(null)).toBe('unknown');
    expect(sanitizeCaller('')).toBe('unknown');
  });
  test('caller は英数と ._- に限定し 64 文字で切る', () => {
    expect(sanitizeCaller('a/b')).toBe('unknown');
    expect(sanitizeCaller('a b')).toBe('unknown');
    expect(sanitizeCaller('a.b_c-1')).toBe('a.b_c-1');
    expect(sanitizeCaller('x'.repeat(70))).toBe('x'.repeat(64));
  });
  test('日本語の caller は unknown になる', () => {
    expect(sanitizeCaller('計画')).toBe('unknown');
  });
});

describe('getAiCallLogPath', () => {
  test('保存先は RAPITAS_DATA_DIR の logs 配下になる', () => {
    const p = getAiCallLogPath(new Date(2026, 11, 5));
    expect(p).toBe(join(dir, 'logs', 'ai-calls-2026-12-05.ndjson'));
  });
});
