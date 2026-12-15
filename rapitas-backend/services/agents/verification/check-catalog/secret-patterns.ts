/**
 * secret-patterns
 *
 * The name and token screens for secret material, shared by the pre-save scan
 * and the verifier-seat material collector. Pure (no DB import, so callers do
 * not load the database config). Not a complete secret detector.
 */

/** File names that must never be bulk-staged from an agent worktree. */
const SECRET_PATH_RE =
  /(^|[\\/])(\.env(\.[^\\/]+)?|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^\\/]*credentials[^\\/]*\.(json|ya?ml|txt))$|\.(pem|key|p12|pfx|jks|keystore)$/i;
const SECRET_PATH_ALLOW_RE = /(^|[\\/])\.env\.(example|sample|template)$/i;
/** Token shapes that identify a leaked credential in text. */
const SECRET_CONTENT_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-ant-[A-Za-z0-9_-]{20,}|\bghp_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abp]-[A-Za-z0-9-]{20,}/;

/**
 * Whether the file name alone marks the path as secret material.
 *
 * @param path - File path / ファイルパス
 * @returns True for a credential file name / 秘密ファイル名なら true
 */
export function isSecretPath(path: string): boolean {
  return SECRET_PATH_RE.test(path) && !SECRET_PATH_ALLOW_RE.test(path);
}

/**
 * Whether the text contains a known credential token shape.
 *
 * @param text - File content / ファイル本文
 * @returns True when a token shape is present / トークン形があれば true
 */
export function containsSecretToken(text: string): boolean {
  return SECRET_CONTENT_RE.test(text);
}
