/**
 * sendAIMessage ai-call-log wiring tests
 *
 * Proves the production entry point records one line per call and that a failing
 * recorder cannot change the return value or the thrown error.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cliResult = {
  content: 'SECRET-REPLY',
  tokensUsed: 15,
  inputTokens: 10,
  outputTokens: 5,
  modelName: 'm-actual',
};
let cliImpl: () => Promise<typeof cliResult> = async () => cliResult;
mock.module('./claude-cli-provider', () => ({
  callClaudeCli: () => cliImpl(),
  callClaudeCliStream: async () => new ReadableStream(),
  isClaudeCliAvailable: async () => true,
}));

import { sendAIMessage } from './index';
import { getAiCallLogPath } from './ai-call-log';

let dir: string;
const saved = { d: process.env.RAPITAS_DATA_DIR, a: process.env.RAPITAS_AUX_AI };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-call-idx-'));
  process.env.RAPITAS_DATA_DIR = dir;
  process.env.RAPITAS_AUX_AI = 'cli';
  cliImpl = async () => cliResult;
});
afterEach(() => {
  for (const [k, v] of [
    ['RAPITAS_DATA_DIR', saved.d],
    ['RAPITAS_AUX_AI', saved.a],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

const rows = () =>
  existsSync(getAiCallLogPath())
    ? readFileSync(getAiCallLogPath(), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

describe('sendAIMessage records', () => {
  test('sendAIMessage 経由で 1 行記録される', async () => {
    const res = await sendAIMessage({
      messages: [{ role: 'user', content: 'SECRET-PROMPT' }],
      skipCache: true,
      caller: 'plan-growth',
    });
    expect(res).toEqual(cliResult);
    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      caller: 'plan-growth',
      inputTokens: 10,
      outputTokens: 5,
      model: 'm-actual',
      ok: true,
    });
    expect(readFileSync(getAiCallLogPath(), 'utf8')).not.toContain('SECRET');
  });

  test('caller 無しは unknown', async () => {
    await sendAIMessage({ messages: [{ role: 'user', content: 'x' }], skipCache: true });
    expect(rows()[0].caller).toBe('unknown');
  });

  test('例外時は ok:false で記録し同じ例外を投げる', async () => {
    process.env.RAPITAS_AUX_AI = 'off';
    let caught: unknown;
    try {
      await sendAIMessage({ messages: [{ role: 'user', content: 'x' }], skipCache: true });
    } catch (e) {
      caught = e;
    }
    expect((caught as Error).message).toContain('RAPITAS_AUX_AI=off');
    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ ok: false, inputTokens: null, outputTokens: null });
  });

  test('書き込み失敗でも戻り値が同じ', async () => {
    const blocker = join(dir, 'file');
    writeFileSync(blocker, 'x');
    process.env.RAPITAS_DATA_DIR = blocker;
    const res = await sendAIMessage({
      messages: [{ role: 'user', content: 'x' }],
      skipCache: true,
    });
    expect(res).toEqual(cliResult);
  });
});
