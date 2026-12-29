/**
 * status-answer slots tests (nav85)
 *
 * The auto-run's own state on the slots lines: the status label (実行中 /
 * 一時停止中 / 停止処理中), the processed count and the last error. A paused
 * theme must not read as a running one, also when its slots are empty or a
 * slot's task is gone.
 */
import { describe, expect, test } from 'bun:test';
import { answerStatus } from './status-answer';
import { LAST_ERROR_MAX_CHARS } from './status-sections';
import { source, task, theme } from './status-source.fixture';
import type { Fixture } from './status-source.fixture';

async function slotLines(f: Fixture): Promise<string[]> {
  const a = await answerStatus(source(f), { focus: 'running', taskId: null });
  const slots = a.sections.find((s) => s.key === 'slots');
  expect(slots?.failed).toBeFalsy();
  return slots?.lines ?? [];
}

const both = [task(1600), task(1601)];

describe('テーマの状態ラベル', () => {
  test.each([
    ['running', '実行中'],
    ['paused', '一時停止中'],
    ['stopping', '停止処理中'],
  ])('%s のテーマは全行に「%s」が付く', async (status, label) => {
    const lines = await slotLines({ themes: [theme({ status })], tasks: both });
    expect(lines.length).toBe(3);
    for (const line of lines) expect(line).toContain(`テーマ「rapitas」（${label}）`);
    expect(lines[1]).toContain('先頭: #1600');
    expect(lines[2]).toContain('2件目: #1601');
  });

  test('知らない状態はそのままの値で出す（言い換えない）', async () => {
    const lines = await slotLines({ themes: [theme({ status: 'warming' })], tasks: both });
    expect(lines[0]).toContain('テーマ「rapitas」（状態: warming）');
  });

  test('枠が空いたテーマにも状態が出る', async () => {
    const lines = await slotLines({
      themes: [theme({ status: 'paused', currentTaskId: null, companionTaskIds: [] })],
    });
    expect(lines).toEqual([
      'テーマ「rapitas」（一時停止中）: 処理済み 0件',
      'テーマ「rapitas」（一時停止中）: 枠は空いています',
    ]);
  });

  test('タスクが見つからない枠にも状態が出る', async () => {
    const lines = await slotLines({ themes: [theme({ status: 'stopping' })], tasks: [] });
    expect(lines).toEqual([
      'テーマ「rapitas」（停止処理中）: 処理済み 0件',
      'テーマ「rapitas」（停止処理中）先頭: #1600（タスクが見つかりません）',
      'テーマ「rapitas」（停止処理中）2件目: #1601（タスクが見つかりません）',
    ]);
  });

  test('テーマが複数なら各テーマの状態が別々に出る', async () => {
    const lines = await slotLines({
      themes: [
        theme({ status: 'running', companionTaskIds: [] }),
        theme({
          themeId: 2,
          themeName: 'docs',
          status: 'paused',
          currentTaskId: null,
          companionTaskIds: [],
        }),
      ],
      tasks: both,
    });
    expect(lines).toContain('テーマ「docs」（一時停止中）: 枠は空いています');
    expect(lines.some((l) => l.startsWith('テーマ「rapitas」（実行中）先頭: #1600'))).toBe(true);
  });
});

describe('処理済み件数', () => {
  test('0件も「処理済み 0件」と出す（省かない）', async () => {
    const lines = await slotLines({ themes: [theme({ processedCount: 0 })], tasks: both });
    expect(lines[0]).toBe('テーマ「rapitas」（実行中）: 処理済み 0件');
  });

  test('件数はそのまま出す', async () => {
    const lines = await slotLines({ themes: [theme({ processedCount: 12 })], tasks: both });
    expect(lines[0]).toBe('テーマ「rapitas」（実行中）: 処理済み 12件');
  });
});

describe('最終エラー', () => {
  test('null なら最終エラーの文は出ない', async () => {
    const lines = await slotLines({ themes: [theme({ lastError: null })], tasks: both });
    expect(lines.join('\n')).not.toContain('最終エラー');
  });

  test('空白だけのエラーは無いものとして扱う', async () => {
    const lines = await slotLines({ themes: [theme({ lastError: '  \n ' })], tasks: both });
    expect(lines.join('\n')).not.toContain('最終エラー');
  });

  test('あれば本文を出す（改行は空白にまとめる）', async () => {
    const lines = await slotLines({
      themes: [theme({ status: 'paused', processedCount: 3, lastError: 'CI failed\n  on lint' })],
      tasks: both,
    });
    expect(lines[0]).toBe(
      'テーマ「rapitas」（一時停止中）: 処理済み 3件 — 最終エラー: CI failed on lint',
    );
  });

  test(`長い本文は ${LAST_ERROR_MAX_CHARS} 文字で切り、切ったことを … で示す`, async () => {
    const long = 'あ'.repeat(LAST_ERROR_MAX_CHARS + 30);
    const lines = await slotLines({ themes: [theme({ lastError: long })], tasks: both });
    const shown = lines[0].split('最終エラー: ')[1];
    expect(shown).toBe(`${'あ'.repeat(LAST_ERROR_MAX_CHARS)}…`);
  });

  test('ちょうど上限の本文は切らない', async () => {
    const exact = 'い'.repeat(LAST_ERROR_MAX_CHARS);
    const lines = await slotLines({ themes: [theme({ lastError: exact })], tasks: both });
    expect(lines[0].endsWith(`最終エラー: ${exact}`)).toBe(true);
  });

  test('秘密らしい値は伏せてから出す', async () => {
    const lines = await slotLines({
      themes: [theme({ lastError: 'push failed: token ghp_abcdefghijklmnopqrstuvwxyz0123456789' })],
      tasks: both,
    });
    expect(lines[0]).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  // fix1 (review should-fix): shapes the shared mask lets through. Built by
  // concatenation so secret scanners do not read the fixtures as real keys.
  const body = 'A1b2C3d4E5f6G7h8J9k0L1m2N3p4';
  test.each([
    ['sk-proj-', `openai error: ${'sk-'}proj-${body}`, `proj-${body}`],
    ['sk-ant-', `anthropic: ${'sk-'}ant-api03-${body}_x`, body],
    ['github_pat_', `push failed: ${'github_'}pat_11ABCDEFG_${body}`, body],
    ['gho_', `clone failed: ${'gho_'}${body}`, body],
    ['token=', 'GET https://api.example.com/x?token=s3cr3tValue&q=1 failed', 's3cr3tValue'],
    ['GITHUB_TOKEN=', 'env GITHUB_TOKEN=zzTopSecret1 git push', 'zzTopSecret1'],
    ['password:', 'db login failed password: hunter2pass', 'hunter2pass'],
    ['api_key="…"', 'config api_key="qwertyKey42" rejected', 'qwertyKey42'],
  ])('%s の形の値も伏せる', async (_label, lastError, secret) => {
    const lines = await slotLines({ themes: [theme({ lastError })], tasks: both });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).toContain('[REDACTED]');
  });

  // fix2 (rereview must-fix): a name=value rule that ran before the shared
  // mask cut "token: Bearer x" to "token: [REDACTED] x" and left x out.
  test.each([
    ['token: Bearer …', 'push failed token: Bearer abcdef123456 rejected', 'abcdef123456'],
    ['Authorization: Bearer …', 'GET /x Authorization: Bearer eyJhbGci.pay.sig 401', 'eyJhbGci'],
    ['token: "Bearer …"', 'config token: "Bearer abcdef123456" invalid', 'abcdef123456'],
    ['Authorization: Basic …', 'proxy Authorization: Basic dXNlcjpwYXNz= denied', 'dXNlcjpwYXNz'],
    ['token: Basic …', 'auth token: Basic dXNlcjpwYXNz failed', 'dXNlcjpwYXNz'],
    ['password="空白入り"', 'login password="my secret phrase" failed', 'secret phrase'],
    ["secret='…'", "vault secret='hush hush42' bad", 'hush42'],
    ['"api_key": "…"', 'body {"api_key": "qwertyKey42"} rejected', 'qwertyKey42'],
    ['sk- の後に -', `openai: ${'sk-'}${body}-tailPart99 rejected`, 'tailPart99'],
  ])('複合形式 %s でも秘密が残らない', async (_label, lastError, secret) => {
    const lines = await slotLines({ themes: [theme({ lastError })], tasks: both });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).toContain('[REDACTED]');
  });

  // fix3 (rereview2 must-fix): after an auth scheme, a name=value pair was cut
  // at its opening quote ("Token token=" taken as the value) and left the secret.
  test.each([
    [
      'Token token="…"',
      `GET /x Authorization: Token token="${'abcdef'}123456" 401`,
      'abcdef123456',
    ],
    ['Token token=…', `GET /x Authorization: Token token=${'abcdef'}123456 401`, 'abcdef123456'],
    ["Token token='…'", `api token: Token token='${'abcdef'}123456' denied`, 'abcdef123456'],
    ['Token token = "…"', `Authorization: Token token = "${'abcdef'}123456" bad`, 'abcdef123456'],
    ['Token token="空白入り"', 'Authorization: Token token="abc def123456" bad', 'def123456'],
    ['Bearer "…"', 'Authorization: Bearer "abcdef123456" rejected', 'abcdef123456'],
    [
      'Digest の名前つき値の並び',
      'Authorization: Digest username="bob", nonce="n0nce99", response="abcdef123456" 401',
      'abcdef123456',
    ],
  ])('認証方式の後の名前つき値 %s も伏せる', async (_label, lastError, secret) => {
    const lines = await slotLines({ themes: [theme({ lastError })], tasks: both });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).toContain('[REDACTED]');
  });

  test('認証方式の値を伏せても、後ろの文は残す', async () => {
    const lines = await slotLines({
      themes: [theme({ lastError: `Authorization: Token token="${'abcdef'}123456", retry later` })],
      tasks: both,
    });
    expect(lines[0]).toContain('Authorization: [REDACTED], retry later');
  });

  // fix4 (rereview3 must-fix): the shared mask took "Bearer token" and left the
  // pair's value ('[REDACTED]="x"'), which no later step picked up.
  test.each([
    [
      'Bearer token="…"',
      `GET /x Authorization: Bearer token="${'abcdef'}123456" 401`,
      'abcdef123456',
    ],
    ['Bearer token = "…"', `Authorization: Bearer token = "${'abcdef'}123456" bad`, 'abcdef123456'],
    ['Bearer token = …', `Authorization: Bearer token = ${'abcdef'}123456 bad`, 'abcdef123456'],
    ['名前の無い Bearer token="…"', `GET /x Bearer token="${'abcdef'}123456" 401`, 'abcdef123456'],
    [
      'Bearer の後の名前つき値の並び',
      `Authorization: Bearer realm="api", token="${'abcdef'}123456" 401`,
      'abcdef123456',
    ],
  ])('共有マスクの後に残る名前つき値 %s も伏せる', async (_label, lastError, secret) => {
    const lines = await slotLines({ themes: [theme({ lastError })], tasks: both });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).toContain('[REDACTED]');
  });

  // fix5 (rereview4 must-fix): an unquoted pair value had to follow "=" directly,
  // so 'token= x' was cut at "=" and x was left.
  test.each([
    ['Token token= …', `Authorization: Token token= ${'abcdef'}123456`, 'abcdef123456'],
    ['Bearer token= …', `Authorization: Bearer token= ${'abcdef'}123456`, 'abcdef123456'],
    [
      'Digest の並びの response= …',
      'Authorization: Digest username="bob", response= abcdef123456',
      'abcdef123456',
    ],
  ])('= の直後に空白がある名前つき値 %s も伏せる', async (_label, lastError, secret) => {
    const lines = await slotLines({ themes: [theme({ lastError })], tasks: both });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).toContain('[REDACTED]');
  });

  // NOTE: known limit (fix5): "dXNl= denied" reads as a pair, so the next word
  // is masked too. Over-masking hides no secret; leaking one (above) is worse.
  test('Basic の値の末尾の = の後ろの語は伏せる（既知の制約）', async () => {
    const lines = await slotLines({
      themes: [theme({ lastError: 'proxy Authorization: Basic dXNlcjpwYXNz= denied' })],
      tasks: both,
    });
    expect(lines[0]).not.toContain('dXNlcjpwYXNz');
    expect(lines[0]).toContain('proxy Authorization: [REDACTED]');
  });

  test('伏せた印 [REDACTED] は繰り返しても広がらない', async () => {
    const lastError = 'token: [REDACTED] rejected; Authorization: [REDACTED], retry later';
    const lines = await slotLines({ themes: [theme({ lastError })], tasks: both });
    expect(lines[0]).toContain(lastError);
    expect(lines[0].split('[REDACTED]').length - 1).toBe(2);
  });

  test.each([
    'max_tokens: 8192 exceeded; tokens used 9000',
    'password reset required before push',
    'authorization failed (403) on push',
    'token budget exceeded',
  ])('秘密の形でない語はそのまま出す: %s', async (lastError) => {
    const lines = await slotLines({ themes: [theme({ lastError })], tasks: both });
    expect(lines[0]).toContain(lastError);
    expect(lines[0]).not.toContain('[REDACTED]');
  });
});

describe('既存の文は保つ', () => {
  test('自動実行が無いときの文は変わらない', async () => {
    expect(await slotLines({ themes: [] })).toEqual(['動いている自動実行はありません']);
  });

  test('保留理由の注記は従来どおり notes に出る', async () => {
    const a = await answerStatus(source({ tasks: both, events: null }), {
      focus: 'running',
      taskId: null,
    });
    const slots = a.sections.find((s) => s.key === 'slots');
    expect(slots?.notes?.join('\n')).toContain('サイクルログを読めませんでした');
  });
});
