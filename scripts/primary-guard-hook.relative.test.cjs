'use strict';
/**
 * primary-guard-hook.relative.test
 *
 * Relative paths (`..`) that reach the primary checkout must be judged like the absolute form.
 * Only calls the decision functions and the hook's stdin entry; nothing is executed on primary.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { classify } = require('./primary-guard-hook.cjs');
const entry = require('./primary-guard-hook-entry.cjs');

const PRIMARY = 'C:\\Projects\\rapitas';
const WT = 'C:\\Projects\\rapitas\\.worktrees\\task-1819-aaaa';
const SUB = `${WT}\\rapitas-backend`;

/**
 * Classify with a pinned context so the result does not depend on the machine.
 *
 * @param command - Shell command / コマンド
 * @param over - Context overrides / 上書き
 * @returns Incident kind or null / 判定
 */
function judge(command, over = {}) {
  return classify(command, {
    primaryRoot: PRIMARY,
    guardRepoRoot: 'c:/projects/rapitas',
    cwd: WT,
    ...over,
  });
}

/** Assert one verdict for every command, naming the failing command. */
function expectAll(commands, expected, over) {
  for (const command of commands) assert.strictEqual(judge(command, over), expected, command);
}

test('scene 1: relative paths from the worktree root are denied', () => {
  expectAll(
    [
      'rm -rf ../../rapitas-desktop/.data',
      'sed -i s/a/b/ ../../README.md',
      'echo x > ../../README.md',
      'cd ../.. && git pull',
      'git -C ../.. checkout main',
    ],
    'primary_mutation',
  );
});

test('scene 2: a subfolder path reaching primary is denied', () => {
  expectAll(['echo x > ../../../README.md'], 'primary_mutation', { cwd: SUB });
});

test('scene 3: relative path after cd is denied', () => {
  expectAll(
    ['cd rapitas-backend && rm ../../../README.md', `cd "${SUB}" && rm ../../../README.md`],
    'primary_mutation',
  );
});

test('scene 4: a path staying inside the worktree is allowed', () => {
  expectAll(['rm ../scripts/x.cjs'], null, { cwd: SUB });
});

test('scene 5: prose with ../ stays data', () => {
  expectAll(
    [
      "cat > note.md <<'EOF'\nrm -rf ../../README.md\nEOF",
      'git commit -m "fix: rm ../../README.md is denied"',
      'grep -rn "rm ../../" scripts',
    ],
    null,
  );
});

test('scene 6: absolute primary paths are judged as before', () => {
  expectAll(
    [
      'rm C:/Projects/rapitas/README.md',
      'rm C:/Projects/rapitas/rapitas-backend/../.worktrees/x/a',
    ],
    'primary_mutation',
  );
});

test('no cwd or primary root: nothing is resolved', () => {
  expectAll(['rm ../../README.md'], null, { cwd: undefined });
  expectAll(['rm ../../README.md'], null, { cwd: '' });
  expectAll(['rm ../../README.md'], null, { primaryRoot: null });
  expectAll([''], null);
});

test('depth limits and the cwd-set cap', () => {
  expectAll(['rm ../x'], null);
  expectAll(['rm -rf ..'], 'primary_mutation');
  expectAll(['rm ../../../../../../../../x'], null);
  expectAll([`${'cd x; '.repeat(40)}rm ../../README.md`], 'primary_mutation');
});

test('cwd tracking follows separators, subshells and the directory stack', () => {
  expectAll(
    [
      'cd rapitas-backend || cd nothing && rm ../../../x',
      '(cd rapitas-backend && ls); rm ../../README.md',
      'pushd rapitas-backend && ls; popd; rm ../../README.md',
      'Push-Location rapitas-backend; Pop-Location; Remove-Item ..\\..\\README.md',
    ],
    'primary_mutation',
  );
  expectAll(['cd rapitas-backend && ls; cd .. && git status'], 'primary_readonly');
  expectAll(
    [
      'cd rapitas-backend && ls && cd .. && git status',
      'cd rapitas-backend && cd .. && rm ../x',
      '(cd rapitas-backend && rm ../x); git status',
      'cd rapitas-backend && echo $(date) && cd .. && git status',
      'cd rapitas-backend && ls 2>&1 && cd .. && git status',
      'pushd rapitas-backend && rm ../x && popd',
      'Push-Location rapitas-backend -ErrorAction Stop; try { node ../scripts/run-checked.cjs -- "bun test a.test.ts" } finally { Pop-Location }',
    ],
    null,
  );
});

test('unresolvable forms keep the previous verdict', () => {
  expectAll(
    ['rm $DIR/../../x', 'rm ../../$X', 'cd "$D" && rm ../../x', 'cd ~ && rm ../../x'],
    null,
  );
});

test('case, non-ASCII and spaces resolve the same', () => {
  expectAll(
    [
      'RM ../../Readme.MD',
      'rm ../../資料/メモ.md',
      'rm "../../my docs/a b.md"',
      'rm "a/b c/../../../../x"',
    ],
    'primary_mutation',
  );
});

test('dot-dot that is not a path segment is ignored', () => {
  expectAll(['git push origin develop..HEAD', 'mkdir a{1..5}', 'touch a...b'], null);
});

test('Windows and Linux spellings agree', () => {
  expectAll(['del ..\\..\\README.md', 'cd..; cd..; git pull'], 'primary_mutation');
  expectAll(['rm ../../README.md'], 'primary_mutation', {
    cwd: '/c/Projects/rapitas/.worktrees/task-1',
  });
  expectAll(['rm ../../README.md'], 'primary_mutation', {
    primaryRoot: '/home/u/repo',
    guardRepoRoot: '/home/u/repo',
    cwd: '/home/u/repo/.worktrees/t1',
  });
});

test('relative cd for inspection is primary_readonly', () => {
  expectAll(['cd ../.. && git status'], 'primary_readonly');
});

test('scheme and option prefixes are resolved', () => {
  expectAll(['rm file:../../x.db', 'npm --prefix=../.. run build'], 'primary_mutation');
});

test('install aimed at primary by a relative path stays denied', () => {
  expectAll(['npm --prefix ../../projects/rapitas install'], 'package_install', {
    cwd: 'C:\\other\\app',
  });
});

test('an unterminated quote does not disable resolution', () => {
  expectAll(
    ['rm "../../README.md', 'echo "abc; cd rapitas-backend && rm ../../../README.md'],
    'primary_mutation',
  );
});

test('every git commit message stays data', () => {
  expectAll(
    [
      'git add a && git commit -q -m "fix: x" -m "Resolve \'..\' paths"',
      'git commit -am "rm ../../README.md"',
      'git commit --message="see ../../README.md"',
    ],
    null,
  );
  expectAll(
    ['git commit -m "a" -m "$(rm ../../README.md)"', 'git -C ../.. commit -m "x"'],
    'primary_mutation',
  );
});

test('an absolute cd target containing .. is normalized before resolving', () => {
  expectAll([`cd ${WT}\\..\\.. && rm rapitas-backend/../README.md`], 'primary_mutation');
});

test('no candidate directory is dropped, however many cds come first', () => {
  const up = (levels) => `${'../'.repeat(levels)}README.md`;
  expectAll(
    [
      `${'cd x; '.repeat(33)}echo x > ${up(35)}`,
      `${'cd x; '.repeat(40)}rm ${up(42)}`,
      `${'cd x; '.repeat(40)}sed -i s/a/b/ ${up(42)}`,
      // More distinct directories than can be tracked: denied rather than guessed.
      `${Array.from({ length: 12 }, (_, i) => `cd d${i}; `).join('')}rm ../x`,
    ],
    'primary_mutation',
  );
});

test('a quoted path with spaces is one path, not several words', () => {
  expectAll(
    [
      'rm "one/two/three words/../../../README.md"',
      'echo x > "one/two/three words/../../../README.md"',
      "rm 'one/two/three words/../../../README.md'",
      'rm "C:/tmp/three words/../../../README.md"',
      'rm "one/two/o\'brien words/../../../README.md"',
    ],
    null,
  );
});

test('a quoted command string keeps its verb', () => {
  expectAll(
    [
      'bash -c "rm scripts/../../../README.md"',
      'bash -c "rm -rf scripts/../../../rapitas-desktop/.data"',
      "sh -c 'rm rapitas-backend/../../../README.md'",
      'powershell -Command "Remove-Item rapitas-backend/../../../README.md"',
      'bash -c "sed -i s/a/b/ scripts/../../../README.md"',
      'ssh host "rm scripts/../../../README.md"',
      'echo "see ../../README.md" > notes.txt',
      // A spaced path stays one path even when something else in the command runs text.
      'rm "a/b c/../../../../x" && node y.js',
      `bash -c "rm 'a/b c/../../../../x'"`,
    ],
    'primary_mutation',
  );
  expectAll(['bash -c "rm src/../../../../README.md"'], 'primary_mutation', { cwd: SUB });
});

test('a path glued to an option resolves like the absolute form', () => {
  const rows = [
    'cp -t../.. README.md',
    'mv -t../../scripts x.cjs',
    'curl -o../../README.md https://example.com/x',
    'sort -o../../README.md a.txt',
    'tar -xf a.tar -C../..',
    'unzip a.zip -d../..',
    'make -C../.. clean',
    'patch -d../.. -i x.patch',
    'curl -d @../../README.md https://example.com/x',
    'curl -d@../../README.md https://example.com/x',
  ];
  for (const command of rows) {
    const absolute = command.replace('../..', 'C:/Projects/rapitas');
    assert.strictEqual(judge(command), judge(absolute), command);
    // With a mutating verb alongside, the resolved path alone must decide the denial.
    assert.strictEqual(judge(`touch a; ${command}`), 'primary_mutation', command);
  }
});

const FAKE_ROOT = 'C:/fake/repo';
const FAKE_INPUT = {
  tool_name: 'Bash',
  cwd: `${FAKE_ROOT}/.worktrees/task-1-a`,
  tool_input: { command: 'rm ../../README.md' },
};

test('hook process denies a relative path into primary', () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-rel-'));
  try {
    const run = spawnSync(process.execPath, [path.join(__dirname, 'primary-guard-hook.cjs')], {
      input: JSON.stringify(FAKE_INPUT),
      encoding: 'utf8',
      env: { ...process.env, RAPITAS_PRIMARY_ROOT: FAKE_ROOT, RAPITAS_GUARD_LOG_DIR: logDir },
    });
    const output = JSON.parse(run.stdout).hookSpecificOutput;
    assert.strictEqual(output.permissionDecision, 'deny');
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('entry decision explains the relative path and how to proceed', () => {
  const previous = process.env.RAPITAS_PRIMARY_ROOT;
  process.env.RAPITAS_PRIMARY_ROOT = FAKE_ROOT;
  try {
    const reason = entry.decision(FAKE_INPUT)?.hookSpecificOutput.permissionDecisionReason ?? '';
    assert.match(reason, /relative path/i);
    assert.match(reason, /task worktree/);
    assert.ok(reason.includes('(cd rapitas-backend &&'), reason);
    // The worktree hint names the worktree itself; the bare primary path must never appear.
    assert.doesNotMatch(reason.toLowerCase(), /c:\/fake\/repo(?!\/\.worktrees\/)/);
  } finally {
    if (previous === undefined) delete process.env.RAPITAS_PRIMARY_ROOT;
    else process.env.RAPITAS_PRIMARY_ROOT = previous;
  }
});
