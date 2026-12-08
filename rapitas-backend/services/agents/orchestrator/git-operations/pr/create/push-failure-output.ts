/**
 * GitOperations — Push Failure Output
 *
 * Turns a failed `git push` into a masked error plus the tail of what the
 * pre-push hook and git printed. Not responsible for running git or for
 * classifying the failure — callers classify on the raw message first.
 */

import { maskDeviationText } from '../../../../../workflow/plan-deviation/deviation-mask';

const REDACTED = '[REDACTED]';
// The hook prints its verdict last; the caps also bound how much can be exposed.
const STDOUT_TAIL_CHARS = 3_000;
const STDERR_TAIL_CHARS = 1_000;

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Shapes a hook may print that the shared masker does not cover. */
const EXTRA_SECRET_RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9_]{10,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTED],
  [/\bnpm_[A-Za-z0-9]{20,}/g, REDACTED],
  // `scheme://token@host`; the `user:pass@` form is left to the shared masker.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@'"]+@/gi, `$1${REDACTED}@`],
  [/(Authorization\s*:\s*(?:Basic|Bearer|token)\s+)[^\s'"]+/gi, `$1${REDACTED}`],
  // Quoted, or 8+ chars with a digit, so `token: string` in a type error survives.
  [
    /((?:password|passwd|token|secret|api[_-]?key|credential)["']?\s*:\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|(?=[^\s"',}[]*\d)[^\s"',}[]{8,})/gi,
    `$1${REDACTED}`,
  ],
];

/** A push error carrying the hook output apart from its message. */
export type PushError = Error & { pushOutput?: string };

function maskPushText(text: string): string {
  let masked = text.replace(ANSI_RE, '');
  for (const [re, replacement] of EXTRA_SECRET_RULES) masked = masked.replace(re, replacement);
  return maskDeviationText(masked);
}

// NOTE: mask the WHOLE stream before cutting — a cut through a secret would
// leave a fragment no pattern recognizes.
function section(label: string, raw: unknown, limit: number): string | null {
  if (raw === undefined || raw === null) return null;
  const tail = maskPushText(String(raw)).trimEnd().slice(-limit);
  return tail ? `[${label}]\n${tail}` : null;
}

/**
 * Rebuild a push failure so it is safe to log and store.
 *
 * NOTE: A new Error on purpose — the original carries raw `stdout` / `stderr`
 * properties that a structured logger would serialize unmasked. The message
 * wording is unchanged (several classifiers read it).
 *
 * @param error - What `execFile` threw / execFile が投げた例外
 * @returns Masked error, with `pushOutput` when git or the hook printed anything / 伏せ字済みの例外
 */
export function annotatePushError(error: unknown): PushError {
  const source = (error ?? {}) as { stdout?: unknown; stderr?: unknown };
  const safe: PushError = new Error(
    maskPushText(error instanceof Error ? error.message : String(error)),
  );
  const output = [
    section('stdout', source.stdout, STDOUT_TAIL_CHARS),
    section('stderr', source.stderr, STDERR_TAIL_CHARS),
  ]
    .filter((part): part is string => part !== null)
    .join('\n');
  if (output) safe.pushOutput = output;
  return safe;
}
