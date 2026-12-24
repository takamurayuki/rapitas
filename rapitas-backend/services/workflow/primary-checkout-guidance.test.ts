/**
 * primary-checkout-guidance test
 *
 * Confirms the shared guidance names the forbidden `git -C <primary>` form and the cwd alternative.
 */
import { describe, test, expect } from 'bun:test';
import { PRIMARY_CHECKOUT_GUIDANCE } from './primary-checkout-guidance';
import { buildRoleTexts } from './workflow-role-prompts';
import { shellExitCodeSafetyRule } from './workflow-verification-evidence-prompt';

describe('PRIMARY_CHECKOUT_GUIDANCE', () => {
  test.each(['ja', 'en'] as const)('%s names the forbidden form and the alternative', (lang) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain('git -C');
    expect(text).toContain('git branch --show-current');
    expect(text).toContain('origin/');
    expect(text).not.toContain('C:/Projects');
  });

  test.each(['ja', 'en'] as const)(
    '%s points sibling-worktree reads to git show/grep on origin',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      expect(text).toContain('.worktrees');
      expect(text).toContain('git show origin/<branch>:<path>');
      expect(text).toContain('git grep <pattern> origin/<branch>');
      expect(text).toContain('git fetch origin <branch>');
    },
  );
});

describe('PRIMARY_CHECKOUT_GUIDANCE process lifecycle (task 1171)', () => {
  test.each([
    ['ja', '自力で終了させず', '最終報告'],
    ['en', 'terminate', 'final report'],
  ] as const)('%s tells agents to record started processes instead of killing', (lang, a, b) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain(a);
    expect(text).toContain(b);
    expect(text).toContain('PID');
    expect(text).not.toContain('verify.md');
  });

  test.each(['ja', 'en'] as const)('%s reaches the implementer constraints', (lang) => {
    const t = buildRoleTexts(1, { title: 't', description: null }, lang);
    expect(t.implementer.constraints).toContain('PID');
    expect(t.implementer.constraints).toContain(lang === 'ja' ? '自力で終了させず' : 'terminate');
  });
});

describe('PRIMARY_CHECKOUT_GUIDANCE wiring (task 1132)', () => {
  test.each(['ja', 'en'] as const)('%s tells agents their cwd is already the worktree', (lang) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain('cwd');
    expect(text).toMatch(/相対パス|relative to your cwd/);
  });

  test.each(['ja', 'en'] as const)('%s reaches every role prompt', (lang) => {
    const t = buildRoleTexts(1, { title: 't', description: null }, lang);
    const g = PRIMARY_CHECKOUT_GUIDANCE[lang].trimEnd();
    expect(t.researcher.items).toContain(g);
    expect(t.planner.instruction).toContain(g);
    expect(t.implementer.constraints).toContain(g);
    expect(t.verifier.instruction).toContain(g);
  });
});

describe('PRIMARY_CHECKOUT_GUIDANCE fallback-chain ban (task 1200)', () => {
  test.each([
    ['ja', '失敗時に worktree へ', '2>/dev/null'],
    ['en', 'falls back to your worktree', '2>/dev/null'],
  ] as const)('%s forbids the try-primary-then-worktree chain', (lang, a, b) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain(a);
    expect(text).toContain(b);
    expect(text).toContain('<worktree>');
    expect(text).not.toContain('C:/Projects');
  });
});

describe('PRIMARY_CHECKOUT_GUIDANCE tool location (task 1229)', () => {
  test.each(['ja', 'en'] as const)(
    '%s says formatter binaries already exist in the worktree and how to run them',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      expect(text).toContain('prettier');
      expect(text).toContain('node_modules/.bin');
      expect(text).toContain('pnpm exec prettier --write <');
      expect(text).toContain('npx --no-install prettier --write <');
      expect(text).toContain('node node_modules/prettier/bin/prettier.cjs --write');
      expect(text).toContain('setup-worktree');
      expect(text).not.toContain('C:/Projects');
      expect(text).not.toContain('/c/Projects');
    },
  );

  test.each(['ja', 'en'] as const)('%s forbids install in the worktree', (lang) => {
    expect(PRIMARY_CHECKOUT_GUIDANCE[lang]).toMatch(/install/);
  });
});

describe('PRIMARY_CHECKOUT_GUIDANCE stepping-stone ban (task 1261)', () => {
  test.each(['ja', 'en'] as const)(
    '%s forbids cd <primary> && cd .worktrees and names pwd / rev-parse',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      expect(text).toContain('cd <primary> && cd .worktrees/<task>/rapitas-backend');
      expect(text).toContain('pwd');
      expect(text).toContain('git rev-parse --show-toplevel');
      expect(text).not.toContain('C:/Projects');
      expect(text).not.toContain('/c/Projects');
    },
  );
});

describe('PRIMARY_CHECKOUT_GUIDANCE primary-subdirectory chain (task 1227)', () => {
  test.each(['ja', 'en'] as const)(
    '%s names the <primary>/rapitas-backend form and a relative alternative',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      expect(text).toContain('cd <primary>/rapitas-backend 2>/dev/null; cd <worktree>');
      expect(text).toContain('cd rapitas-backend');
      expect(text).toContain('npx --no-install prettier --write rapitas-backend/<path>');
      expect(text).not.toContain('C:/Projects');
      expect(text).not.toContain('/c/Projects');
    },
  );
});

const RUN = 'node ../scripts/run-checked.cjs -- "bun test --isolate <test-file>"';
const BASH_FORM = `(cd rapitas-backend && ${RUN})`;
const POWERSHELL_FORM = `Push-Location rapitas-backend -ErrorAction Stop; try { ${RUN} } finally { Pop-Location }`;

describe('PRIMARY_CHECKOUT_GUIDANCE positive test-run form (task 1263)', () => {
  test.each(['ja', 'en'] as const)(
    '%s gives the cwd-relative cd + run-checked command without absolute paths',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      expect(text).toContain(BASH_FORM);
      expect(text).not.toContain('C:/Projects');
      expect(text).not.toContain('/c/Projects');
    },
  );
});

// Task 2088: a `cd` that persists across calls left task 1919 in a subdirectory with no
// documented way back, so it built `cd <primary> && ...`.
describe('PRIMARY_CHECKOUT_GUIDANCE cwd-preserving run forms (task 2088)', () => {
  test.each(['ja', 'en'] as const)(
    '%s recommends run forms that leave the cwd unchanged',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      expect(text).toContain(BASH_FORM);
      expect(text).toContain(POWERSHELL_FORM);
      expect(text).toContain('finally');
      expect(text).toContain('[RUN-CHECKED] exitCode=');
      expect(text).not.toMatch(/(?<!\()cd rapitas-backend/);
    },
  );

  test.each([
    ['ja', '末尾まで省略せず指定して戻って'],
    ['en', 'return by giving that absolute path in full'],
  ] as const)('%s tells how to return without cutting the worktree path', (lang, phrase) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain('`.worktrees/`');
    expect(text).toContain(phrase);
    expect(text).not.toContain('C:/Projects');
  });

  test('the recommended run forms pass the guard hook', () => {
    const { classify } = require('../../../scripts/primary-guard-hook.cjs') as {
      classify: (command: string, ctx: Record<string, string>) => string | null;
    };
    const ctx = {
      primaryRoot: 'C:/Projects/rapitas',
      cwd: 'C:/Projects/rapitas/.worktrees/task-1',
      guardRepoRoot: 'c:/projects/rapitas',
    };
    // Read the commands out of the shipped text so the hook judges what agents are told to run.
    for (const lang of ['ja', 'en'] as const) {
      const forms = [...PRIMARY_CHECKOUT_GUIDANCE[lang].matchAll(/`([^`]*run-checked[^`]*)`/g)].map(
        (m) => m[1] as string,
      );
      expect(forms).toEqual([BASH_FORM, POWERSHELL_FORM]);
      for (const form of forms) expect(classify(form, ctx)).toBeNull();
    }
    expect(
      classify(
        'cd C:/Projects/rapitas && npx --no-install prettier --write rapitas-backend/a.ts',
        ctx,
      ),
    ).toBe('primary_mutation');
  });

  test.each(['ja', 'en'] as const)(
    '%s delivers the subshell form to implementer and verifier',
    (lang) => {
      const rule = shellExitCodeSafetyRule(lang);
      const t = buildRoleTexts(1, { title: 't', description: null }, lang);
      expect(rule).toContain(BASH_FORM);
      expect(t.implementer.constraints).toContain(rule);
      expect(t.verifier.instruction).toContain(rule);
    },
  );
});

// Task 2163: task 2162 was denied for a `../` inside a sed script and retried the same rewrite
// through jq; the guidance now names that cause and the Edit tool as the way out.
describe('PRIMARY_CHECKOUT_GUIDANCE quoted ../ rule (task 2163)', () => {
  test.each([
    ['ja', 'クォートされたプログラム内の `../`', 'Edit ツール'],
    ['en', 'A `../` inside the quoted program', 'Edit tool'],
  ] as const)('%s names the quoted ../ cause and the Edit tool', (lang, cause, tool) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain(cause);
    expect(text).toContain(tool);
    expect(text).toContain('$f');
  });

  test('the denied sed shape is rejected by the hook, so the guidance is not advice for a pass', () => {
    const { classify } = require('../../../scripts/primary-guard-hook.cjs') as {
      classify: (command: string, ctx: Record<string, string>) => string | null;
    };
    const ctx = {
      primaryRoot: 'C:/Projects/rapitas',
      cwd: 'C:/Projects/rapitas/.worktrees/task-1',
      guardRepoRoot: 'c:/projects/rapitas',
    };
    const sed = `f=a/b.test.ts\nsed -i "s|^mock.module('../x|mock.module('../../x|" "$f"`;
    expect(classify(sed, ctx)).toBe('primary_mutation');
  });

  test.each([
    ['ja', 'クォートされたプログラム内の `../`'],
    ['en', 'A `../` inside the quoted program'],
  ] as const)('role prompts include quoted dotdot guidance in %s', (lang, cause) => {
    const t = buildRoleTexts(1, { title: 't', description: null }, lang);
    expect(t.implementer.constraints).toContain(cause);
  });
});

// Task 2208: tasks 2195 and 2202 hit the same `../` denial through `node -e`, which the
// tool list of task 2163 (sed/jq/awk/perl) did not name.
describe('PRIMARY_CHECKOUT_GUIDANCE interpreter rule (task 2208)', () => {
  test.each(['ja', 'en'] as const)(
    'guidance ja and en both name node -e and python -c (%s)',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      expect(text).toContain('node -e');
      expect(text).toContain('python -c');
    },
  );

  test.each([
    ['ja', 'Edit ツール'],
    ['en', 'Edit tool'],
  ] as const)('guidance offers only the Edit tool as the alternative (%s)', (lang, tool) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain(tool);
    expect(text).not.toMatch(/write the script to a file|スクリプトをファイルに書/);
  });

  test.each(['ja', 'en'] as const)(
    'buildRoleTexts includes node -e guidance in implementer constraints (%s)',
    (lang) => {
      const t = buildRoleTexts(1, { title: 't', description: null }, lang);
      expect(t.implementer.constraints).toContain('node -e');
      expect(t.implementer.constraints).toContain('python -c');
    },
  );
});

// Task 2264: task 2260 wrote a second `cd ..` believing an earlier `cd` was still in effect.
describe('PRIMARY_CHECKOUT_GUIDANCE no cd back (task 2264)', () => {
  const NO_CD_BACK = {
    ja: ['現在位置を直前の操作から推測せず', '`cd ..` で戻ろうとしないでください'],
    en: ['do not infer your location from an earlier command', 'do not write `cd ..` to get back'],
  } as const;

  test.each(['ja', 'en'] as const)(
    '%s tells agents not to infer the cwd or write cd ..',
    (lang) => {
      const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
      for (const phrase of NO_CD_BACK[lang]) expect(text).toContain(phrase);
      // Codex and Gemini read this too, so the text must not promise a cwd reset.
      expect(text).toMatch(/持ち越されるかは実行系で異なる|depends on the runtime/);
    },
  );

  test('role prompts carry the no-cd-back rule', () => {
    for (const lang of ['ja', 'en'] as const) {
      const t = buildRoleTexts(1, { title: 't', description: null }, lang);
      for (const text of [
        t.researcher.items,
        t.planner.instruction,
        t.implementer.constraints,
        t.verifier.instruction,
      ]) {
        for (const phrase of NO_CD_BACK[lang]) expect(text).toContain(phrase);
      }
    }
  });
});

// Task 2289: jq's `..` in the verifier's task 2282 command was read as a parent directory.
describe('PRIMARY_CHECKOUT_GUIDANCE jq recursive descent (task 2289)', () => {
  test.each([
    ['ja', 'パスの `../` を別の書き方にして通そうとしないでください'],
    ['en', 'never respell a `../` path to get it through'],
  ] as const)('jq の .. を recurse と書く案内がある (%s)', (lang, limit) => {
    const text = PRIMARY_CHECKOUT_GUIDANCE[lang];
    expect(text).toContain('jq');
    expect(text).toContain('`recurse`');
    expect(text).toContain(limit);
  });

  test('.. は拒否され recurse は通る', () => {
    const { classify } = require('../../../scripts/primary-guard-hook.cjs') as {
      classify: (command: string, ctx: Record<string, string>) => string | null;
    };
    const ctx = {
      primaryRoot: 'C:/Projects/rapitas',
      cwd: 'C:/Projects/rapitas/.worktrees/task-1',
      guardRepoRoot: 'c:/projects/rapitas',
    };
    expect(classify("jq '.. | objects' a.json > b.json", ctx)).toBe('primary_mutation');
    expect(classify("jq 'recurse | objects' a.json > b.json", ctx)).toBeNull();
  });
});
