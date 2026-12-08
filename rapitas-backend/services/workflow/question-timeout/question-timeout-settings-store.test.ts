/**
 * question-timeout-settings-store.test
 *
 * Range checks (4/5/240/241), defaults, persistence across a re-read, the
 * enabledAt rule and the env override (task 1654).
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  normalizeQuestionAutoAnswerMinutes,
  parseEnvQuestionAutoAnswerMinutes,
  readQuestionTimeoutSettings,
  resolveEffectiveTimeoutMs,
  writeQuestionTimeoutSettings,
} from './question-timeout-settings-store';

const savedDir = process.env.RAPITAS_DATA_DIR;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qt-settings-'));
  process.env.RAPITAS_DATA_DIR = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDir;
});

describe('normalizeQuestionAutoAnswerMinutes', () => {
  test('accepts 5 and 240, rejects 4, 241, fractions and non-numbers', () => {
    expect(normalizeQuestionAutoAnswerMinutes(5)).toBe(5);
    expect(normalizeQuestionAutoAnswerMinutes(240)).toBe(240);
    expect(normalizeQuestionAutoAnswerMinutes(4)).toBeNull();
    expect(normalizeQuestionAutoAnswerMinutes(241)).toBeNull();
    expect(normalizeQuestionAutoAnswerMinutes(15.5)).toBeNull();
    expect(normalizeQuestionAutoAnswerMinutes('15')).toBeNull();
    expect(normalizeQuestionAutoAnswerMinutes(null)).toBeNull();
  });
});

describe('readQuestionTimeoutSettings', () => {
  test('defaults to on / 15 minutes / switched on now, and writes them', () => {
    expect(readQuestionTimeoutSettings(1000)).toEqual({
      enabled: true,
      minutes: 15,
      enabledAt: 1000,
    });
    // A later read keeps the first enabledAt (it was persisted).
    expect(readQuestionTimeoutSettings(9999).enabledAt).toBe(1000);
  });

  test('a broken file reads as the defaults', () => {
    writeFileSync(join(dir, '.question-auto-answer.json'), '{not json');
    expect(readQuestionTimeoutSettings(500)).toEqual({
      enabled: true,
      minutes: 15,
      enabledAt: 500,
    });
  });

  test('a saved value survives a fresh read (restart)', () => {
    readQuestionTimeoutSettings(1000);
    expect(writeQuestionTimeoutSettings({ minutes: 30 }, 2000)).toBe(true);
    const onDisk = JSON.parse(readFileSync(join(dir, '.question-auto-answer.json'), 'utf8'));
    expect(onDisk.minutes).toBe(30);
    expect(readQuestionTimeoutSettings(3000)).toEqual({
      enabled: true,
      minutes: 30,
      enabledAt: 1000,
    });
  });
});

describe('writeQuestionTimeoutSettings', () => {
  test('switching on moves enabledAt to now; staying on does not', () => {
    readQuestionTimeoutSettings(1000);
    writeQuestionTimeoutSettings({ enabled: false }, 2000);
    expect(readQuestionTimeoutSettings(2500)).toMatchObject({ enabled: false, enabledAt: 1000 });
    writeQuestionTimeoutSettings({ enabled: true }, 3000);
    expect(readQuestionTimeoutSettings(3500).enabledAt).toBe(3000);
    writeQuestionTimeoutSettings({ enabled: true }, 4000);
    expect(readQuestionTimeoutSettings(4500).enabledAt).toBe(3000);
  });
});

describe('env override', () => {
  const settings = { enabled: true, minutes: 15, enabledAt: 0 };

  test('a valid RAPITAS_QUESTION_AUTO_ANSWER_MS wins over the saved minutes', () => {
    expect(resolveEffectiveTimeoutMs(settings, { RAPITAS_QUESTION_AUTO_ANSWER_MS: '120000' })).toBe(
      120_000,
    );
    expect(parseEnvQuestionAutoAnswerMinutes({ RAPITAS_QUESTION_AUTO_ANSWER_MS: '120000' })).toBe(
      2,
    );
  });

  test('missing or malformed values fall back to the saved minutes', () => {
    for (const raw of [undefined, '', '0', '-5', '5e2', '15abc', '1.5']) {
      const env = { RAPITAS_QUESTION_AUTO_ANSWER_MS: raw };
      expect(resolveEffectiveTimeoutMs(settings, env)).toBe(15 * 60_000);
      expect(parseEnvQuestionAutoAnswerMinutes(env)).toBeNull();
    }
  });
});
