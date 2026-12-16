#!/usr/bin/env node
'use strict';
/**
 * primary-guard-hook-entry
 *
 * Runs every PreToolUse check for a shell call in ONE process: the verification-command check,
 * then the primary-checkout guard. Not responsible for either decision (see
 * verification-command-hook.cjs and primary-guard-hook.cjs).
 *
 * NOTE: named primary-guard-hook-* on purpose: the protected-path patterns match that prefix,
 * so an agent editing this entry trips the same tamper check as editing the guard itself.
 *
 * NOTE: one process instead of two because a hook start is not cheap on Windows. Codex wraps
 * each hook command in its own PowerShell (about 1 s of CPU against about 60 ms for node
 * alone, measured 2026-12-16), so two hook entries cost two PowerShell starts per shell call.
 */
const verification = require('./verification-command-hook.cjs');
const guard = require('./primary-guard-hook.cjs');

/**
 * First deny among the checks, in the order the two separate hooks ran.
 *
 * @param input - Hook stdin payload / フック入力
 * @returns Deny payload (the guard's carries `_kind`), or undefined to allow / 拒否または undefined
 */
function decision(input) {
  return verification.decision(input) || guard.decision(input);
}

if (require.main === module) {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    text += chunk;
  });
  process.stdin.on('end', () => {
    let input;
    try {
      input = JSON.parse(text);
    } catch {
      // Same answer the verification hook gave alone: an unreadable payload stops the call.
      process.stderr.write('Pre-tool hook received invalid input; retry the tool call.\n');
      process.exitCode = 2;
      return;
    }
    let result;
    try {
      result = decision(input);
    } catch {
      // Fail open, as the guard does: a broken check must not halt every agent.
      return;
    }
    if (!result) return;
    const { _kind, ...payload } = result;
    if (_kind) {
      try {
        guard.recordIncident({
          kind: _kind,
          command: input.tool_input.command,
          projectDir: process.env.CLAUDE_PROJECT_DIR || input.cwd,
        });
      } catch {
        // Logging failure must not turn a deny into an allow.
      }
    }
    process.stdout.write(JSON.stringify(payload));
  });
}

module.exports = { decision };
