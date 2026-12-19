/**
 * generate-document-package-fixed-sections.test
 *
 * Pins the two CLAUDE.md sections the system writes itself, through the
 * production entry point (generateDocumentPackage); only the model is replaced.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import type { AIRequestOptions, AIResponse } from '../../utils/ai-client/types';
import type { ClaudeMdRequest, ScaffoldFile } from './document-package-prompt';
import { STAGE_PROMPTS, type StageKey } from './document-package-stage-prompts';

const DEPS = '依存は rapitas が用意する。担当は install を実行しない。';
const GIT = [
  '# Git Policy',
  '',
  '- ブランチの基点は `develop`。PR は `develop` 向けに作る。',
  '- マージは検査の通過後に rapitas が行う。',
  '- コミット規約: feat / fix / docs / refactor / test / chore（imperative mood・英語）',
].join('\n');

/** The commands section as the system is expected to write it. */
const commands = (...lines: string[]): string =>
  ['# Development Commands', '', DEPS]
    .concat(lines.length ? ['', '```bash', ...lines, '```'] : [])
    .join('\n');

/** A document of level-1 sections separated by one blank line. */
const doc = (...sections: string[]): string => sections.join('\n\n');

const OVERVIEW = '# Project Overview\n\nOVERVIEW';
const RULES = '# Coding Rules\n\nRULES';
const BEHAVIOR = '# Claude Behavior\n\nBEHAVIOR';

let claudeMd: string | null = doc(OVERVIEW, BEHAVIOR);
let scaffold: ScaffoldFile[] = [];
let failRequirements = false;
const calls: AIRequestOptions[] = [];

const send = mock(async (o: AIRequestOptions): Promise<AIResponse> => {
  calls.push(o);
  const stage = (Object.keys(STAGE_PROMPTS) as StageKey[]).find(
    (k) => STAGE_PROMPTS[k] === o.systemPrompt,
  )!;
  const replies: Record<StageKey, string> = {
    requirements: failRequirements ? 'x' : JSON.stringify({ requirements: 'REQ' }),
    design: JSON.stringify({ design: 'DESIGN', adr: 'ADR', tech_rationale: 'TR' }),
    claude_md: claudeMd === null ? 'x' : JSON.stringify({ claude_md: claudeMd }),
    scaffold: JSON.stringify({ scaffold }),
  };
  return { content: replies[stage], tokensUsed: 0 };
});
mock.module('../../utils/ai-client', () => aiClientStub({ sendAIMessage: send }));

const { generateDocumentPackage } = await import('./generate-document-package');
const { runStage } = await import('./document-package-stages');
const { buildFallbackResponse } = await import('./fallback-package');

const body: ClaudeMdRequest = {
  genre: 'ゲーム',
  subs: 'パズル',
  elems: 'AI',
  plat: 'Web',
  scale: 'small',
  prio: '速度',
  proposal: {
    id: 'A',
    name: '名前',
    tagline: 't',
    concept: '概念',
    unique: '独自',
    difficulty: 'easy',
    tech_hint: ['x', 'y'],
  },
};
const template = () => buildFallbackResponse(body.proposal, body.plat, body.scale);
const manifest = (value: unknown): ScaffoldFile => ({
  path: 'package.json',
  content: JSON.stringify(value),
});
const generate = () => generateDocumentPackage(body, { allowAiCall: () => true });
const generated = async () => (await generate()).claude_md;

beforeEach(() => {
  claudeMd = doc(OVERVIEW, BEHAVIOR);
  scaffold = [];
  failRequirements = false;
  calls.length = 0;
});

describe('コマンドの節', () => {
  it('scripts にある名前だけが npm run で並ぶ', async () => {
    scaffold = [manifest({ scripts: { dev: 'next dev', test: 'vitest', lint: 'eslint .' } })];

    const md = await generated();

    expect(md).toBe(
      doc(OVERVIEW, commands('npm run dev', 'npm run test', 'npm run lint'), GIT, BEHAVIOR),
    );
    expect(md).not.toMatch(/^(npm|pnpm|yarn|bun) (install|ci|i)\b/m);
  });

  it('package.json の無い雛形では依存の文だけになる', async () => {
    const expected = doc(OVERVIEW, commands(), GIT, BEHAVIOR);

    expect(await generated()).toBe(expected);

    scaffold = [{ path: 'apps/web/package.json', content: '{"scripts":{"dev":"x"}}' }];
    expect(await generated()).toBe(expected);
  });

  it('並べる scripts が無ければ一覧を書かない', async () => {
    for (const value of [{}, { scripts: {} }, { scripts: 'dev' }, { scripts: ['dev'] }, null]) {
      scaffold = [manifest(value)];
      expect(await generated()).toBe(doc(OVERVIEW, commands(), GIT, BEHAVIOR));
    }
  });

  it('壊れた package.json では一覧を書かない', async () => {
    scaffold = [{ path: 'package.json', content: '{ "scripts": ' }];

    const r = await generate();

    expect(r.claude_md).toBe(doc(OVERVIEW, commands(), GIT, BEHAVIOR));
    expect(r.degraded).toBeUndefined();
  });

  it('使えない文字の scripts 名は並べない', async () => {
    scaffold = [
      manifest({
        scripts: { 'a\nb': 'x', 'a`b': 'x', ｄｅｖ: 'x', '-x': 'x', obj: {}, 'db:push': 'x' },
      }),
    ];

    expect(await generated()).toContain(commands('npm run db:push'));
  });

  it('install 系の scripts は並べない', async () => {
    scaffold = [
      manifest({
        scripts: { preinstall: 'x', install: 'x', postinstall: 'x', build: 'x' },
      }),
    ];

    expect(await generated()).toContain(commands('npm run build'));
  });

  it('BOM 付きの pnpm 指定は pnpm run になる', async () => {
    scaffold = [
      {
        path: 'package.json',
        content: `\uFEFF${JSON.stringify({ packageManager: 'pnpm@9', scripts: { dev: 'x' } })}`,
      },
    ];

    expect(await generated()).toContain(commands('pnpm run dev'));
  });
});

describe('Git の節と置き換え', () => {
  it('develop 向けの PR と rapitas のマージが入る', async () => {
    const md = await generated();

    expect(md).toContain(GIT);
    expect(md).not.toContain('利用者');
  });

  it('コードブロック内の # 行があっても節全体を置き換える', async () => {
    const stale = [
      '# Development Commands',
      '',
      '```bash',
      '# 依存を入れる',
      'npm install',
      '# Git Policy',
      '```',
      '',
      '~~~~',
      '~~~',
      '# まだブロックの中',
      '~~~~',
    ].join('\n');
    claudeMd = doc(OVERVIEW, stale, RULES, BEHAVIOR);
    scaffold = [manifest({ scripts: { dev: 'x' } })];

    expect(await generated()).toBe(doc(OVERVIEW, commands('npm run dev'), RULES, GIT, BEHAVIOR));
  });

  it('モデルが残した Git Policy を置き換える', async () => {
    claudeMd = doc(OVERVIEW, RULES, '# Git Policy  \n\n- main に直接 push しない', BEHAVIOR);

    expect(await generated()).toBe(doc(OVERVIEW, commands(), RULES, GIT, BEHAVIOR));
  });

  it('先頭と末尾の節を置き換える', async () => {
    claudeMd = doc('# Development Commands\n\nOLD', RULES, '# Git Policy\n\nOLD');

    expect(await generated()).toBe(doc(commands(), RULES, GIT));
  });

  it('重複した見出しは1つになる', async () => {
    claudeMd = doc(
      '# Git Policy\n\nOLD1',
      '# Development Commands\n\nOLD2',
      RULES,
      '# Git Policy\n\nOLD3',
      BEHAVIOR,
    );

    expect(await generated()).toBe(doc(GIT, commands(), RULES, BEHAVIOR));
  });

  it('節が無ければ決めた位置に挿入する', async () => {
    claudeMd = doc(OVERVIEW, RULES, BEHAVIOR);
    expect(await generated()).toBe(doc(OVERVIEW, commands(), RULES, GIT, BEHAVIOR));

    claudeMd = RULES;
    expect(await generated()).toBe(doc(RULES, commands(), GIT));
  });

  it('閉じていないブロックでも後続の節が残る', async () => {
    const open = '# Development Commands\n\n```bash\nnpm install';
    claudeMd = doc(OVERVIEW, open, RULES, BEHAVIOR);

    expect(await generated()).toBe(doc(OVERVIEW, commands(), RULES, GIT, BEHAVIOR));
  });

  // 4+ columns of indentation make an indented code block, not a fence (CommonMark).
  it.each([
    ['空白4つのバッククォート', '    ```', '# Development Commands', '# Coding Rules'],
    ['空白4つのチルダ', '    ~~~', '# Development Commands', '# Testing Policy'],
    ['タブのバッククォート', '\t```', '# Git Policy', '# Claude Behavior'],
  ])('字下げコード内のフェンス文字列で節が消えない: %s', async (_, fence, target, next) => {
    const kept = `${next}\n\n${fence}\nKEEP\n\nTAIL`;
    claudeMd = doc(OVERVIEW, `${target}\n\n${fence}\nOLD`, kept);
    const own = target === '# Git Policy' ? GIT : commands();

    const md = await generated();

    expect(md).toContain(doc(OVERVIEW, ''));
    expect(md).toContain(kept);
    expect(md).toContain(own);
    expect(md).not.toContain('OLD');
  });

  // The closing line of a fence opened on a list line must not open a new one.
  it.each([
    ['- ```bash', '  ```', '```'],
    ['1. ~~~', '   ~~~', '~~~'],
    ['+ ```', '  ```', '```'],
  ])('箇条書きの行で開くブロックで節が消えない: %s', async (open, close, later) => {
    // Content sits at the item's column, the same as the closing line.
    const body = `${close.slice(0, close.search(/\S/))}npm install`;
    const stale = `# Development Commands\n\n${open}\n${body}\n${close}`;
    const rules = `# Coding Rules\n\n${later}ts\nKEEP\n${later}`;
    claudeMd = doc(OVERVIEW, stale, rules, BEHAVIOR);

    expect(await generated()).toBe(doc(OVERVIEW, commands(), rules, GIT, BEHAVIOR));
  });

  it('空白3つまでと箇条書きのブロック内の # 行は区切りにしない', async () => {
    const stale = [
      '# Development Commands\n\n   ```bash\n# コメント\n   ```',
      '- ```bash\n  npm install\n\n  ```',
    ].join('\n');
    claudeMd = doc(OVERVIEW, stale, RULES, BEHAVIOR);

    expect(await generated()).toBe(doc(OVERVIEW, commands(), RULES, GIT, BEHAVIOR));
  });

  it('CRLF の文面でも置き換わる', async () => {
    const crlf = (text: string) => text.replaceAll('\n', '\r\n');
    claudeMd = crlf(doc(OVERVIEW, '# Development Commands\n\nOLD', BEHAVIOR));
    scaffold = [manifest({ scripts: { dev: 'x' } })];

    expect(await generated()).toBe(crlf(doc(OVERVIEW, commands('npm run dev'), GIT, BEHAVIOR)));
  });
});

describe('代替の文面と指示', () => {
  it('全体の代替にも2節が入る', async () => {
    failRequirements = true;

    const md = await generated();

    expect(md).toContain(`\n\n${commands()}\n\n# Coding Rules`);
    expect(md).toContain(`\n\n${GIT}\n\n# Claude Behavior`);
    expect(md).not.toContain('npm ');
  });

  it('CLAUDE.md の段階が失敗し雛形も無ければ代替の文面と一致する', async () => {
    claudeMd = null;

    const md = await generated();

    expect(md).toBe(template().claude_md);
    expect(md).toContain(GIT);
  });

  it('代替の CLAUDE.md にも雛形の scripts が並ぶ', async () => {
    claudeMd = null;
    scaffold = [manifest({ scripts: { dev: 'x' } })];

    const md = await generated();

    expect(md).toContain(`\n\n${commands('npm run dev')}\n\n# Coding Rules`);
    expect(md).toBe(template().claude_md.replace(commands(), commands('npm run dev')));
  });

  it('claude_md の指示に2節が含まれない', async () => {
    await runStage('claude_md', 'msg', () => 'ok', Date.now() + 10_000, Date.now);

    const prompt = calls[0].systemPrompt!;
    expect(prompt).not.toContain('実際のコマンドをコードブロックで全列挙');
    expect(prompt).not.toContain('ブランチ戦略・コミット規約・PRルール');
    expect(prompt).toContain(
      '`# Development Commands` と `# Git Policy` はシステムが書くので出力しない',
    );
  });
});
