/**
 * check-catalog/no-change-checks.test
 *
 * What counts as "the plan declares no file" and "the diff is empty". Every
 * unreadable state must withhold the proof.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { makeCatalogRepo, type CatalogRepo } from './catalog-repo.fixture';
import { noChangeChecks, planDeclaresNoFile, type NoChangeInput } from './no-change-checks';

// Several tests spawn git many times; under load that exceeds the 5 s default.
setDefaultTimeout(60_000);

const FENCE = '```';
const declaration = (body: string) => `${FENCE}json:plan-declaration\n${body}\n${FENCE}\n`;
const section = (body: string) => `## 変更予定ファイル\n\n${body}\n\n`;
const EMPTY = declaration('{"version":1,"files":[]}');
const ZERO_PLAN = section('なし') + EMPTY;

describe('planDeclaresNoFile', () => {
  test.each([
    ['an empty fence and an empty section', ZERO_PLAN],
    ['an empty fence without a section', `# 計画\n\n${EMPTY}`],
    ['a section without a fence', section('なし')],
    ['CRLF line ends', ZERO_PLAN.replace(/\n/g, '\r\n')],
  ])('accepts %s', (_label, plan) => {
    expect(planDeclaresNoFile(plan)).toBe(true);
  });

  test.each([
    ['nothing', undefined],
    ['null', null],
    ['an empty string', ''],
    ['blank text', '  \n'],
    ['no section and no fence', '# 計画\n\n修正不要\n'],
    ['only a non-goal section', '## 非対象ファイル\n\nなし\n'],
    ['a heading only inside a code block', `${FENCE}\n## 変更予定ファイル\n${FENCE}\n`],
    ['an unclosed fence', `${section('なし')}${FENCE}\n## 変更予定ファイル\n\`a.ts\`\n`],
    ['two declaration fences', ZERO_PLAN + EMPTY],
    ['an indented declaration fence', section('なし') + `  ${EMPTY}`],
    ['a declaration fence after prose', section('なし') + `宣言 ${EMPTY}`],
    ['an uppercase declaration tag', ZERO_PLAN.replace('plan-declaration', 'PLAN-DECLARATION')],
    ['missing files', section('なし') + declaration('{"version":1}')],
    ['non-array files', section('なし') + declaration('{"files":{}}')],
    ['numeric items', section('なし') + declaration('{"files":[123]}')],
    ['a trailing comma', section('なし') + declaration('{"files":[],}')],
    ['a JSON null', section('なし') + declaration('null')],
    ['declared files', section('なし') + declaration('{"files":["a.ts"]}')],
    ['a path in the section only', section('`src/a.ts`') + EMPTY],
    ['a path in a fence-less section', section('`src/a.ts`')],
    ['a Windows path in a CRLF section', section('`src\\a.ts`').replace(/\n/g, '\r\n')],
  ])('withholds for %s', (_label, plan) => {
    expect(planDeclaresNoFile(plan)).toBe(false);
  });
});

describe('noChangeChecks', () => {
  let repo: CatalogRepo;
  beforeAll(() => {
    repo = makeCatalogRepo({}, { withScripts: false });
  });
  afterAll(() => repo.cleanup());

  const input = (over: Partial<NoChangeInput> = {}): NoChangeInput => ({
    allChanged: [],
    planContent: ZERO_PLAN,
    namedTests: [],
    ...over,
  });
  const silent = async () => ({ code: 0, stdout: '' });
  const names = async (...args: Parameters<typeof noChangeChecks>) =>
    (await noChangeChecks(...args)).map((c) => c.name);

  test('a clean repository carries both proofs', async () => {
    expect(await names(repo.dir, input())).toEqual(['no-change', 'no-change-no-named-tests']);
  });

  test.each([
    ['unknown', null],
    ['present', ['a.test.ts']],
  ])('named tests %s leave out the second proof', async (_label, namedTests) => {
    expect(await names(repo.dir, input({ namedTests }))).toEqual(['no-change']);
  });

  test.each([0, 1, 2, 3])('git read %i failing or printing a path withholds', async (target) => {
    for (const answer of [
      { code: 1, stdout: '' },
      { code: 0, stdout: 'src/a.ts\n' },
      { code: 0, stdout: ' \n' },
    ]) {
      let call = 0;
      const run = async () => (call++ === target ? answer : { code: 0, stdout: '' });
      expect(await names(repo.dir, input(), run)).toEqual([]);
      expect(call).toBe(target + 1);
    }
  });

  test('a changed file or a non-zero plan never starts git', async () => {
    let called = 0;
    const run = async () => {
      called++;
      return silent();
    };
    expect(await names(repo.dir, input({ allChanged: ['src/a.ts'] }), run)).toEqual([]);
    expect(await names(repo.dir, input({ planContent: section('`a.ts`') }), run)).toEqual([]);
    expect(called).toBe(0);
  });

  test('an unresolved base withholds even when every read is silent', async () => {
    const lone = makeCatalogRepo({}, { withScripts: false });
    try {
      lone.git('branch', '-m', 'trunk');
      expect(await names(lone.dir, input(), silent)).toEqual([]);
    } finally {
      lone.cleanup();
    }
  });

  test('a committed change that the worktree cancels out withholds', async () => {
    const other = makeCatalogRepo({ 'src/a.js': '1\n' }, { withScripts: false });
    try {
      other.git('checkout', '-q', '-b', 'work');
      other.write('src/a.js', '2\n');
      other.commit('change');
      other.write('src/a.js', '1\n');
      other.git('add', '-A');
      expect(await names(other.dir, input())).toEqual([]);
    } finally {
      other.cleanup();
    }
  });
});
