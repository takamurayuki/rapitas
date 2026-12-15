/**
 * protected-plan-paths.test
 *
 * Boundaries of "does this plan change a protected path": which inputs are read,
 * how paths match, and the only four forms that mark a path as untouched.
 */
import { describe, test, expect } from 'bun:test';
import { findProtectedPlanPaths, selectDeclaredSchemaPaths } from './protected-plan-paths';

const section = (...rows: string[]) => ['## 変更予定ファイル', '', ...rows, ''].join('\n');
const table = (header: string, row: string) => section(header, '| --- | --- | --- |', row);
const CRITIC = 'services/workflow/phase-critic/x.ts';

describe('全体 glob の宣言境界', () => {
  test.each([
    ['**', '**'],
    ['./**', '**'],
    ['.\\**', '**'],
    ['**.ts', '**.ts'],
    ['**.prisma', '**.prisma'],
  ])('再帰 glob %s は保護対象を包含する', (path, normalized) => {
    const plan = [
      '```json:plan-declaration',
      JSON.stringify({ version: 1, files: [path, path] }),
      '```',
    ].join('\n');
    expect(findProtectedPlanPaths(plan)).toEqual([normalized]);
  });

  test.each(['*', '*.ts', '*.prisma', 'src**'])('保護対象を包含しない %s は保留しない', (path) => {
    const plan = [
      '```json:plan-declaration',
      JSON.stringify({ version: 1, files: [path] }),
      '```',
    ].join('\n');
    expect(findProtectedPlanPaths(plan)).toEqual([]);
  });
});

describe('宣言の親ディレクトリと glob の境界', () => {
  const declaring = (file: string) =>
    ['```json:plan-declaration', JSON.stringify({ version: 1, files: [file] }), '```'].join('\n');

  test.each([
    'services',
    'services/agents',
    'services/workflow',
    'rapitas-backend',
    'rapitas-backend/services/agents',
    'scripts',
    'prisma',
    '.github',
    '.husky',
  ])('親ディレクトリ %s は保護対象として検出する', (path) => {
    expect(findProtectedPlanPaths(declaring(path))).toEqual([path]);
  });

  test.each([
    'rapitas-*/services/**',
    '/services/**',
    'services/agents/verificatio?/x.ts',
    'services/{agents,workflow}/x.ts',
  ])('接頭辞の glob も保護対象を覆うと判定する: %s', (path) => {
    expect(findProtectedPlanPaths(declaring(path))).toEqual([path]);
  });

  test('バックスラッシュ区切りでも同じ判定になる', () => {
    expect(findProtectedPlanPaths(declaring('services\\agents'))).toEqual(['services/agents']);
  });

  test('大文字小文字の違いは同じパスとして扱う', () => {
    expect(findProtectedPlanPaths(declaring('Services/Agents'))).toEqual(['Services/Agents']);
  });

  test('区切りが重なる名指しのファイルも検出する', () => {
    const path = 'services//agents/verification/x.ts';
    expect(findProtectedPlanPaths(declaring(path))).toEqual([path]);
  });

  test.each([
    'rapitas-frontend',
    'rapitas-backend-other',
    'src/lib/',
    'services/agent',
    'prisma/schema.desktop',
    '?',
  ])('保護対象を含まないディレクトリは検出しない: %s', (path) => {
    expect(findProtectedPlanPaths(declaring(path))).toEqual([]);
  });

  test.each(['- `rapitas-backend`', '- `prisma` を使う', '- `services/agents`'])(
    '本文の親ディレクトリは今までどおり数えない: %s',
    (row) => {
      expect(findProtectedPlanPaths(section(row))).toEqual([]);
    },
  );
});

describe('findProtectedPlanPaths — 保護パスを変える行は検出する', () => {
  const detected: Array<[string, string, string]> = [
    ['目的欄の対象外', `| ${CRITIC} | 変更 | テストファイルを対象外にする |`, CRITIC],
    ['目的欄の変更しない', `| ${CRITIC} | 変更 | 公開APIは変更しない |`, CRITIC],
    ['分割のみの行', `| ${CRITIC} | 変更 | 分割のみ。振る舞いは変更しない |`, CRITIC],
    ['箇条書きの説明', '- .husky/pre-commit: 非対象行の除外を追加', '.husky/pre-commit'],
    ['述語がパスを指さない', '- .husky/pre-commit の判定は触らない', '.husky/pre-commit'],
    [
      'やらないようにする',
      '- scripts/pre-commit-check.cjs に、再試行をやらないようにする分岐を追加',
      'scripts/pre-commit-check.cjs',
    ],
    ['glob', '- `scripts/pre-commit-check*`', 'scripts/pre-commit-check*'],
    ['太字', '- **.github/workflows/ci.yml**', '.github/workflows/ci.yml'],
    ['バックスラッシュと行番号', '- `.\\.husky\\commit-msg:3`', '.husky/commit-msg'],
    ['schema glob', '- `rapitas-backend/prisma/schema/**`', 'rapitas-backend/prisma/schema/**'],
    ['広い glob', '- `rapitas-backend/services/**`', 'rapitas-backend/services/**'],
    ['親ディレクトリ', '| `services/workflow/` | 変更 | x |', 'services/workflow/'],
    ['太字の親ディレクトリ', '- **services/workflow/**', 'services/workflow/'],
    ['チェック欄の親ディレクトリ', '- [ ] `services/workflow/` を再編', 'services/workflow/'],
    [
      'brace glob',
      '- `services/workflow/{completion-gate,x}*`',
      'services/workflow/{completion-gate,x}*',
    ],
    [
      'コードブロック内',
      '```text\nscripts/auto-fix-commit.cjs\n```',
      'scripts/auto-fix-commit.cjs',
    ],
  ];

  test.each(detected)('%s', (_name, row, path) => {
    expect(findProtectedPlanPaths(section(row))).toEqual([path]);
  });

  test('対象外という語で始まるだけの見出しは除外しない', () => {
    const plan = section('### 対象外判定の修正', '', `- ${CRITIC}`);
    expect(findProtectedPlanPaths(plan)).toEqual([CRITIC]);
  });

  test('述語で除外するのは直接指されたパスだけ', () => {
    const plan = section('- .github/workflows/ci.yml を修正し、.husky/ は触れない');
    expect(findProtectedPlanPaths(plan)).toEqual(['.github/workflows/ci.yml']);
  });

  test('扱いの列が非対象でも他の列が変更なら除外しない', () => {
    const plan = table('| ファイル | 種別 | 扱い |', '| .husky/pre-commit | 変更 | 対象外 |');
    expect(findProtectedPlanPaths(plan)).toEqual(['.husky/pre-commit']);
  });

  test('除外された形と別に1回でも現れれば検出する', () => {
    const plan = section('- .husky/ は触れない', '- .husky/ に検査を追加');
    expect(findProtectedPlanPaths(plan)).toEqual(['.husky/']);
  });

  test('宣言フェンスだけに保護パスがある', () => {
    const plan = `${section('- `src/foo.ts`')}\n\`\`\`json:plan-declaration\n{"version":1,"files":["rapitas-backend/services/agents/verification/a.ts"]}\n\`\`\`\n`;
    expect(findProtectedPlanPaths(plan)).toEqual([
      'rapitas-backend/services/agents/verification/a.ts',
    ]);
  });

  test('フェンスがあれば本文は読まない', () => {
    const plan = `${table('| ファイル | 種別 | 目的 |', `| ${CRITIC} | 変更 | 対象外の判定 |`)}\n\`\`\`json:plan-declaration\n{"version":1,"files":["src/foo.ts"]}\n\`\`\`\n`;
    expect(findProtectedPlanPaths(plan)).toEqual([]);
  });

  test('変更予定の節がない本文は全体を読む', () => {
    expect(findProtectedPlanPaths('phase-critic を直す: ' + CRITIC)).toEqual([CRITIC]);
  });
});

describe('findProtectedPlanPaths — 検出しない', () => {
  const ignored: Array<[string, string]> = [
    ['非対象の下位見出し', section('### 変更しないファイル', '', `- ${CRITIC}`)],
    ['番号付きの非対象見出し', section('### 3. 非対象ファイル一覧', '- .husky/pre-commit')],
    ['表の扱い列', section('| ファイル | 扱い |', '| --- | --- |', '| .husky/ | 触れない |')],
    ['述語（列挙）', section('- .husky/ と .github/workflows/ は触れない')],
    ['述語（です。付き）', section('- `.husky/` は一切変更しないこと。')],
    ['ラベル', section('- 非対象: services/agents/verification/')],
    ['節の外だけに保護パス', `## 背景\n\n- ${CRITIC}\n\n${section('- `src/foo.ts`')}`],
    ['無関係な glob', section('- `services/workflow/auto-run/**`')],
    ['説明文のディレクトリ', section('新規ファイルは services/workflow/ に置く')],
    ['保護対象でないパス', section('- `services/workflow/plan-human-hold.ts`')],
  ];

  test.each(ignored)('%s', (_name, plan) => {
    expect(findProtectedPlanPaths(plan)).toEqual([]);
  });

  test('空の入力', () => {
    expect(findProtectedPlanPaths('')).toEqual([]);
    expect(findProtectedPlanPaths(null)).toEqual([]);
  });
});

describe('findProtectedPlanPaths — 丁寧形や補足を付けた非変更の記述は除外する', () => {
  const untouched: string[] = [
    '- `.husky/` は触れません',
    '- `.husky/` には触りません。',
    '- `.husky/` は変更しません（参照のみ）',
    '- `.husky/` は変更しません。参照のみです。',
    '- `.husky/` を変更しません',
    '- `.husky/` の変更はしません',
    '- `.husky/` に変更はありません',
    '- `.husky/` は編集していません',
    '- `.husky/` は変更を行いません',
    '- `.husky/` は今回は変更しません',
    '- `.husky/` は本タスクでは一切触れません',
    '- `.husky/` は保護パスのため変更しません',
    '- `.husky/` は対象外とします（承認が必要なため）。',
    '- `.husky/` は非対象となります',
    '- `.husky/` は触れないでください',
    '- `.husky/`（保護パス）は変更しません',
    '- `.husky/`（変更しない）',
    '- `.husky/`（触れません）。',
    '- 非対象: `.husky/`（参照のみ）',
    '- 変更しないもの: `.husky/`',
    '- `.husky/` と `.github/workflows/` は触りません（既存のまま）',
  ];

  test.each(untouched)('%s', (row) => {
    expect(findProtectedPlanPaths(section(row))).toEqual([]);
  });

  test.each(['触れません', '変更しません（保護パス）', '変更はありません', '対象外です。'])(
    '表の扱い列: %s',
    (cell) => {
      const plan = section('| ファイル | 扱い |', '| --- | --- |', `| .husky/ | ${cell} |`);
      expect(findProtectedPlanPaths(plan)).toEqual([]);
    },
  );

  test('補足の付いた非対象見出し', () => {
    const plan = section('### 変更しないファイル（保護パス）', '', '- .husky/pre-commit');
    expect(findProtectedPlanPaths(plan)).toEqual([]);
  });

  const stillChanged: string[] = [
    '- `.husky/` は変更しません（ただし pre-commit は直します）',
    '- `.husky/` は変更しません（pre-commit に1行追加）',
    '- `.husky/` は触れません（hook を1行入れる）',
    '- `.husky/` は変更しない（テストを追加するため）',
    '- `.husky/` は変更しませんが、hook を足します',
    '- `.husky/` は変更しないわけではありません',
    '- `.husky/` 以外は変更しません',
    '- `.husky/` の判定は変更しません',
    '- `.husky/` の振る舞いは変更しません（参照のみ）',
    '- `.husky/` の対象外判定を追加します',
    '- `.husky/`（判定を変更する）',
    '- 非対象: `.husky/`（ただし1行追加）',
  ];

  test.each(stillChanged)('除外しない: %s', (row) => {
    expect(findProtectedPlanPaths(section(row))).toEqual(['.husky/']);
  });
});

describe('findProtectedPlanPaths — 宣言フェンスの files を優先する', () => {
  const SCHEMA = 'rapitas-backend/prisma/schema/workflow.prisma';
  const VERIFICATION = 'services/agents/verification/';
  const fence = (body: string) => ['```json:plan-declaration', body, '```'].join('\n');
  const SAFE_FENCE = fence('{"version":1,"files":["src/foo.ts"]}');

  const examples: Array<[string, string, string]> = [
    [
      '説明列に変更不要と書いたスキーマ',
      section(
        '| ファイル | 内容 |',
        '| --- | --- |',
        `| \`${SCHEMA}\` | \`RequirementReviewClaim\` が存在。スキーマ変更は不要 |`,
      ),
      SCHEMA,
    ],
    [
      '変更対象に含まないと書いた文',
      section(
        `保護パスには触りません。\`${VERIFICATION}\` と \`completion-gate*\` は変更対象に含みません。`,
      ),
      VERIFICATION,
    ],
    [
      '変更を避ける理由の説明',
      section(
        `追加するには保護対象の \`${VERIFICATION}\` の変更が必要なので、記録済みの値を出す。`,
      ),
      VERIFICATION,
    ],
    ['補足の付いた非対象の行', section('- .husky/ は変更しません（今回は対象外）'), '.husky/'],
  ];

  test.each(examples)('保護パスのないフェンスがあれば空: %s', (_name, body) => {
    expect(findProtectedPlanPaths(`${body}\n${SAFE_FENCE}\n`)).toEqual([]);
  });

  // The control for the test above: the same body does return a path on its own.
  test.each(examples)('フェンスがなければ本文を判定する: %s', (_name, body, path) => {
    expect(findProtectedPlanPaths(body)).toEqual([path]);
  });

  test.each([
    ['files が空', fence('{"version":1,"files":[]}')],
    ['JSON が壊れている', fence('{"version":1,"files":[')],
  ])('フェンスが使えなければ本文を判定する: %s', (_name, broken) => {
    const plan = `${section('- .husky/pre-commit を直す')}\n${broken}\n`;
    expect(findProtectedPlanPaths(plan)).toEqual(['.husky/pre-commit']);
  });

  test.each(['- `.husky/` は触れない  ', '- `.husky/`（変更しない）\t', '- 非対象: `.husky/` '])(
    '行末に空白がある除外行: %j',
    (row) => {
      expect(findProtectedPlanPaths(section(row))).toEqual([]);
    },
  );
});

describe('selectDeclaredSchemaPaths', () => {
  const SCHEMA = 'rapitas-backend/prisma/schema/system.prisma';
  const plan = ['```json:plan-declaration', '{"version":1,"files":["src/foo.ts"]}', '```'].join(
    '\n',
  );

  test('宣言があれば readBody の結果を使わない', () => {
    let read = false;
    const readBody = () => {
      read = true;
      return [SCHEMA];
    };

    expect(selectDeclaredSchemaPaths(plan, readBody)).toEqual([]);
    expect(read).toBe(false);
  });

  test('宣言がなければ readBody の結果をスキーマに絞る', () => {
    expect(selectDeclaredSchemaPaths('本文', () => ['src/foo.ts', SCHEMA])).toEqual([SCHEMA]);
    expect(selectDeclaredSchemaPaths('', () => [])).toEqual([]);
  });

  test('宣言がなく引用だけなら、readBody が拾ったスキーマも返さない（task 1764）', () => {
    const cited = `${section('- `src/foo.ts`')}\n## 調査\n\n\`${SCHEMA}:175\`\n`;
    expect(selectDeclaredSchemaPaths(cited, () => [SCHEMA])).toEqual([]);
  });

  test('行番号の無い出現が混ざれば、readBody の結果をそのまま返す（task 1764）', () => {
    const mixed = `${section('- `src/foo.ts`')}\n## 調査\n\n\`${SCHEMA}:175\` \`${SCHEMA}\`\n`;
    expect(selectDeclaredSchemaPaths(mixed, () => [SCHEMA])).toEqual([SCHEMA]);
  });
});
