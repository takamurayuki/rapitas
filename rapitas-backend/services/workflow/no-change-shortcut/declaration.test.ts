/**
 * declaration.test
 *
 * Parsing of the research `json:no-change` block (task 2023).
 */
import { describe, expect, test } from 'bun:test';
import { readNoChangeDeclaration } from './declaration';

const block = (body: string, info = 'json:no-change') => `\`\`\`${info}\n${body}\n\`\`\``;
const VALID = '{"version":1,"noChange":true}';
const research = (...parts: string[]) => `# 調査\n\n${parts.join('\n\n')}\n`;

describe('readNoChangeDeclaration', () => {
  test('宣言は1個の厳密なブロックだけを認める', () => {
    expect(readNoChangeDeclaration(research(block(VALID)))).toBe('declared');
  });

  test('宣言はCRLFでも読む', () => {
    expect(readNoChangeDeclaration(research(block(VALID)).replace(/\n/g, '\r\n'))).toBe('declared');
  });

  test('宣言が無い・空・nullはabsent', () => {
    for (const input of [null, undefined, '', '   ', '## 結論: 修正不要\n変更不要です']) {
      expect(readNoChangeDeclaration(input)).toBe('absent');
    }
  });

  test('宣言が2個ならinvalid', () => {
    expect(readNoChangeDeclaration(research(block(VALID), block(VALID)))).toBe('invalid');
  });

  test('壊れた宣言はinvalid', () => {
    for (const body of [
      '{"version":1,',
      '{"version":1,"noChange":false}',
      '{"version":2,"noChange":true}',
      '{"version":1,"noChange":true,"extra":1}',
      '{"noChange":true}',
      '[true]',
      'null',
      '',
    ]) {
      expect(readNoChangeDeclaration(research(block(body)))).toBe('invalid');
    }
  });

  test('引用された宣言例や閉じていないブロックは読まない', () => {
    const indented = block(VALID)
      .split('\n')
      .map((l) => `    ${l}`)
      .join('\n');
    expect(readNoChangeDeclaration(research(indented))).not.toBe('declared');
    expect(readNoChangeDeclaration(research(`\`\`\`json:no-change\n${VALID}`))).not.toBe(
      'declared',
    );
    // An example quoted inside a longer fence is documentation, not a declaration.
    expect(readNoChangeDeclaration(research(`\`\`\`\`markdown\n${block(VALID)}\n\`\`\`\``))).toBe(
      'absent',
    );
  });

  test('情報文字列は完全一致だけ', () => {
    for (const info of ['JSON:NO-CHANGE', 'ｊｓｏｎ:no-change', 'json:no-change-x', 'json']) {
      expect(readNoChangeDeclaration(research(block(VALID, info)))).toBe('absent');
    }
  });
});
