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
    [
      'cd rapitas-backend && rm ../../../README.md',
      '(cd rapitas-backend && ls); rm ../../README.md',
      `cd "${SUB}" && rm ../../../README.md`,
    ],
    'primary_mutation',
  );
});

test('scene 4: a path staying inside the worktree is allowed', () => {
  expectAll(
    [
      'cd rapitas-backend && node ../scripts/x.cjs > ../out.log',
      'cd rapitas-backend/services && sed -i s/a/b/ ../../README.md',
    ],
    null,
  );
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

test('parent depth follows the number of cds', () => {
  const rm = (levels) => `${'cd x; '.repeat(5)}rm ${'../'.repeat(levels)}y`;
  expectAll([rm(6), 'rm ../x', 'rm ../../../../../../../../x'], null);
  expectAll([rm(7), 'rm -rf ..'], 'primary_mutation');
});

test('cwd tracking follows separators, subshells and the directory stack', () => {
  expectAll(
    [
      '(cd rapitas-backend && ls); rm ../../README.md',
      'pushd rapitas-backend && ls; popd; rm ../../README.md',
      'Push-Location rapitas-backend; Pop-Location; Remove-Item ..\\..\\README.md',
      'cd -- rapitas-backend && rm ../../../README.md',
    ],
    'primary_mutation',
  );
  expectAll(
    [
      'cd rapitas-backend && ls; cd .. && git status',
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
    ['RM ../../Readme.MD', 'rm ../../資料/メモ.md', 'rm "../../my docs/a b.md"'],
    'primary_mutation',
  );
});

test('dot-dot that is not a path segment is ignored', () => {
  expectAll(['git push origin develop..HEAD', 'mkdir a{1..5}', 'touch a...b'], null);
});

test('Windows and Linux spellings agree', () => {
  expectAll(['del ..\\..\\README.md'], 'primary_mutation');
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

test('scene 7: a command inside quotes is resolved word by word', () => {
  expectAll(
    [
      'bash -c "rm scripts/../../../README.md"',
      'bash -c "rm -rf scripts/../../../rapitas-desktop/.data"',
      "sh -c 'rm rapitas-backend/../../../README.md'",
      'powershell -Command "Remove-Item rapitas-backend/../../../README.md"',
      'bash -c "sed -i s/a/b/ scripts/../../../README.md"',
      'echo "see ../../README.md" > notes.txt',
    ],
    'primary_mutation',
  );
});

test('scene 8: a path glued to a one-letter option reaches primary', () => {
  const writes = [
    'tar -xf a.tar -C../..',
    'curl -o../../README.md https://example.com/x',
    'sort -o../../README.md a.txt',
    'cp -t../.. README.md',
    'unzip a.zip -d../..',
  ];
  expectAll(writes, 'primary_mutation');
  // Only the relative spelling widens: the absolute one is judged as it was.
  expectAll(['tar -xf a.tar -CC:/Projects/rapitas'], null);
  // A glued option that is not a write target stays a read.
  expectAll(['gcc -I../../include a.c', 'tar -xf a.tar -C..'], null, { cwd: SUB });
  expectAll(['curl -d @../../README.md https://example.com/x'], null);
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

// Task 2146: spellings that reached primary while judged as allowed.
const P = 'C:/Projects/rapitas';
const W = `${P}/.worktrees/task-1819-aaaa`;
const LINUX = {
  primaryRoot: '/home/u/repo',
  guardRepoRoot: '/home/u/repo',
  cwd: '/home/u/repo/.worktrees/t1',
};

test('gap 1: absolute path with .. reaches primary', () => {
  expectAll(
    [
      `rm ${W}/../../README.md`,
      `rm ${WT}\\..\\..\\README.md`,
      'rm /c/Projects/rapitas/.worktrees/task-1819-aaaa/../../README.md',
      `rm -rf ${W}/../..`,
      `cd "$D" && rm ${W}/../../README.md`,
    ],
    'primary_mutation',
  );
  expectAll([`rm ${LINUX.cwd}/../../README.md`], 'primary_mutation', LINUX);
  // `..` above the root stops at the root instead of wrapping into primary.
  expectAll([`rm ${W}/../../../../../../etc/x`], null);
});

test('gap 2: Push-Location is judged like cd', () => {
  expectAll(
    [`Push-Location ${P}; python fix.py`, 'Push-Location ../..; python fix.py'],
    'primary_mutation',
  );
  expectAll(
    [`Push-Location ${P}; git status`, 'Push-Location ../..; git status'],
    'primary_readonly',
  );
});

test('gap 2: a folder named push-location is not read as the verb', () => {
  for (const root of ['/home/u/push-location', 'C:/Projects/push-location']) {
    const over = { primaryRoot: root, guardRepoRoot: root, cwd: `${root}/.worktrees/t1` };
    const enter = [`Push-Location ${root}`, 'Push-Location ../..'];
    for (const cd of enter) {
      expectAll([`${cd}; python fix.py`, `${cd} && python fix.py`], 'primary_mutation', over);
      expectAll([`${cd}; git status`], 'primary_readonly', over);
    }
    expectAll([`Push-Location ${over.cwd}; python fix.py`], null, over);
  }
});

test('gap 3: tee into primary', () => {
  expectAll(
    [
      `echo x | tee ${P}/README.md`,
      'echo x | tee ../../README.md',
      'ECHO x | TEE ../../Readme.MD',
      'echo x | tee -a ../../資料/メモ.md',
    ],
    'primary_mutation',
  );
});

test('gap 4: truncate and ln into primary', () => {
  expectAll(
    [
      `truncate -s 0 ${P}/x`,
      'truncate -s 0 ../../x',
      `ln -s a ${P}/x`,
      'ln -s a ../../x',
      `ln -s ${P}/x b`,
      `bash -c "tee ${P}/x"`,
    ],
    'primary_mutation',
  );
});

test('gap 5: tar -C into primary', () => {
  expectAll([`tar -xf a.tar -C ${P}`, 'tar -xf a.tar -C ../..'], 'primary_mutation');
});

test('gap 6: curl -o into primary', () => {
  expectAll(
    [
      `curl -o ${P}/x https://example.com/a`,
      'curl -o ../../x https://example.com/a',
      `curl "https://example.com/a?b=1&c=2" -o ${P}/x`,
      `curl.exe -o ${P}/x https://example.com/a`,
    ],
    'primary_mutation',
  );
});

// -c / -O must not borrow the -C / -o written for another command (or another option).
test('option case is judged where the option is written', () => {
  for (const root of [P, '../..']) {
    const reads = [
      [`tar -c ${root}/x -f a.tar`, 'tar -xf a.tar -C out'],
      [`curl -O ${root}/x`, 'curl -o out/x https://example.com/a'],
    ];
    for (const [read, write] of reads) {
      for (const sep of ['; ', ' && ', '\n', ' | ']) {
        expectAll([`${read}${sep}${write}`, `${write}${sep}${read}`], null);
      }
      expectAll([`bash -c "${read}; ${write}"`], null);
    }
    expectAll(
      [`tar -c ${root}/x -C out`, `curl -O ${root}/x -o out/x https://example.com/a`],
      null,
    );
    // The real write option still counts, whatever the neighbouring command uses.
    expectAll(
      [
        `tar -c x -f a.tar; tar -xf a.tar -C ${root}`,
        `curl -O https://example.com/a; curl -o ${root}/x https://example.com/a`,
        `tar -c -f a.tar x -C ${root}; tar -xf a.tar -C ${root}`,
      ],
      'primary_mutation',
    );
  }
});

test('gap 7: targets inside the worktree stay allowed', () => {
  expectAll(
    [
      'echo x | tee out.log',
      'truncate -s 0 a.log',
      'ln -s a b',
      'tar -xf a.tar -C out',
      'curl -o out/x https://example.com/a',
      `rm ${W}/sub/../x`,
    ],
    null,
  );
});

test('gap 7: absolute worktree targets stay allowed', () => {
  const verbs = [
    (t) => `echo x | tee ${t}`,
    (t) => `truncate -s 0 ${t}`,
    (t) => `ln -s a ${t}`,
    (t) => `tar -xf a.tar -C ${t}`,
    (t) => `curl -o ${t} https://example.com/a`,
  ];
  const roots = [
    [WT, '\\', {}],
    [W, '/', {}],
    ['/c/Projects/rapitas/.worktrees/task-1819-aaaa', '/', {}],
    [LINUX.cwd, '/', LINUX],
  ];
  for (const [root, sep, over] of roots) {
    for (const target of [root, `${root}${sep}out`, `${root}${sep}sub${sep}..${sep}x`]) {
      expectAll(
        verbs.map((verb) => verb(target)),
        null,
        over,
      );
    }
  }
  expectAll(['tee ../a.log', 'tar -xf a.tar -C ..', 'curl -o ../x https://example.com/a'], null, {
    cwd: `${W}/sub`,
  });
});

test('older kinds and reads are unchanged', () => {
  expectAll(
    [
      `tar -c ${P}/x -f a.tar`,
      `curl -O ${P}/x`,
      `echo x | tee ${P}-other/x`,
      `git log --grep "tee" ${P}`,
      `cat ${P}/tee`,
    ],
    null,
  );
  expectAll(
    [`Push-Location ${P}; grep rm f`, `cd ${P} && Push-Location x && git status`],
    'primary_mutation',
  );
});

// Denied only when both parts are wired: the absolute `..` resolution and the new verb rules.
const ENTRY_COMMAND = `echo x | tee ${FAKE_INPUT.cwd}/../../README.md`;

test('gap entry: the hook process denies tee into primary', () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-gap-'));
  try {
    const run = spawnSync(process.execPath, [path.join(__dirname, 'primary-guard-hook.cjs')], {
      input: JSON.stringify({ ...FAKE_INPUT, tool_input: { command: ENTRY_COMMAND } }),
      encoding: 'utf8',
      env: { ...process.env, RAPITAS_PRIMARY_ROOT: FAKE_ROOT, RAPITAS_GUARD_LOG_DIR: logDir },
    });
    assert.strictEqual(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('gap entry: the entry decision denies an absolute .. path', () => {
  const previous = process.env.RAPITAS_PRIMARY_ROOT;
  process.env.RAPITAS_PRIMARY_ROOT = FAKE_ROOT;
  try {
    const result = entry.decision({ ...FAKE_INPUT, tool_input: { command: ENTRY_COMMAND } });
    assert.strictEqual(result?.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    if (previous === undefined) delete process.env.RAPITAS_PRIMARY_ROOT;
    else process.env.RAPITAS_PRIMARY_ROOT = previous;
  }
});
