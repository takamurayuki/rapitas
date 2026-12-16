/**
 * operational-facts-source tests
 *
 * The facts reader: the real page, a missing page, a blank page, the bound and
 * CRLF handling, and a reader that throws.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  loadOperationalFacts,
  OPERATIONAL_FACTS_FILE,
  OPERATIONAL_FACTS_MAX_CHARS,
  readOperationalFacts,
} from './operational-facts-source';

function rootWith(content: string | null): string {
  const root = mkdtempSync(path.join(tmpdir(), 'facts-'));
  if (content !== null) {
    const file = path.join(root, OPERATIONAL_FACTS_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

describe('readOperationalFacts', () => {
  test('facts: 実ファイルを読め、3件の事実を含む', async () => {
    const r = await readOperationalFacts();
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.text).toContain('themeId が null');
    expect(r.text).toContain('指名しない限り');
    expect(r.text).toContain('周回');
  });

  test('facts: ファイルが無いと unavailable で、理由に絶対パスを含まない', async () => {
    const root = rootWith(null);
    const r = await readOperationalFacts(root);
    expect(r.status).toBe('unavailable');
    if (r.status === 'ok') return;
    expect(r.reason).toContain(OPERATIONAL_FACTS_FILE);
    expect(r.reason).not.toContain(root);
  });

  test('facts: 空白だけのファイルは unavailable', async () => {
    const r = await readOperationalFacts(rootWith('  \n\n '));
    expect(r.status).toBe('unavailable');
  });

  test('facts: 上限ちょうどと超過', async () => {
    const exact = await readOperationalFacts(rootWith('a'.repeat(OPERATIONAL_FACTS_MAX_CHARS)));
    const over = await readOperationalFacts(rootWith('a'.repeat(OPERATIONAL_FACTS_MAX_CHARS + 50)));
    expect(exact).toEqual({ status: 'ok', text: 'a'.repeat(OPERATIONAL_FACTS_MAX_CHARS) });
    expect(over).toEqual({ status: 'ok', text: 'a'.repeat(OPERATIONAL_FACTS_MAX_CHARS) });
  });

  test('facts: CRLF を正規化する', async () => {
    const r = await readOperationalFacts(rootWith('one\r\ntwo\r\n'));
    expect(r).toEqual({ status: 'ok', text: 'one\ntwo' });
  });
});

describe('loadOperationalFacts', () => {
  test('facts: 読み手が例外を投げても unavailable を返す', async () => {
    const r = await loadOperationalFacts(async () => {
      throw new Error('boom');
    });
    expect(r.status).toBe('unavailable');
  });

  test('facts: 読み手の結果をそのまま返す', async () => {
    const r = await loadOperationalFacts(async () => ({ status: 'ok', text: 'x' }));
    expect(r).toEqual({ status: 'ok', text: 'x' });
  });
});
