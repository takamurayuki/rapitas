'use strict';
/**
 * primary-guard-hook.redirect-hint.test
 *
 * A redirect target such as `> ../../x.json` that resolves into the primary checkout is still
 * denied, and the denial now says where output may go. Verdicts are unchanged (task 2195).
 */
const test = require('node:test');
const assert = require('node:assert');
const { decision } = require('./primary-guard-hook.cjs');

const PRIMARY = 'C:\\Projects\\rapitas';
const WT = 'C:\\Projects\\rapitas\\.worktrees\\task-2195-f81a9ba6';
const SUB = `${WT}\\rapitas-backend`;
const CURL =
  'curl -s --max-time 110 "http://127.0.0.1:3001/workflow/tasks/2182/run-verification/x?waitSeconds=90"';

/**
 * Run the hook decision with a pinned context.
 *
 * @param command - Shell command / コマンド
 * @param cwd - Working directory / 現在位置
 * @returns Deny reason, or undefined when allowed / 拒否理由または undefined
 */
function reasonOf(command, cwd) {
  const out = decision(
    { tool_name: 'Bash', tool_input: { command }, cwd },
    { primaryRoot: PRIMARY, guardRepoRoot: 'c:/projects/rapitas', cwd },
  );
  return out?.hookSpecificOutput.permissionDecisionReason;
}

test('redirect to ../.. from worktree root is denied with output hint', () => {
  const reason = reasonOf(`${CURL} > ../../.wf-v2.json 2>/dev/null`, WT);
  assert.ok(reason, 'must be denied');
  assert.match(reason, /read the output from stdout/);
  assert.match(reason, /fixed name directly in the current directory/);
});

test('same redirect from rapitas-backend subfolder is allowed', () => {
  assert.strictEqual(reasonOf(`${CURL} > ../../.wf-v2.json`, SUB), undefined);
});

test('absolute path denial does not carry the relative output hint', () => {
  const reason = reasonOf('rm C:/Projects/rapitas/README.md', WT);
  assert.ok(reason, 'must be denied');
  assert.doesNotMatch(reason, /read the output from stdout/);
});
