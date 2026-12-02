/**
 * verify-draft-config
 *
 * Reads the two switches of the verify.md draft: whether the draft is used
 * (default off) and whether the shadow run records agreement (default on).
 * It does not read any other setting.
 */

const TRUTHY = new Set(['1', 'true']);

function normalize(raw: string | undefined): string {
  return (raw ?? '').trim().toLowerCase();
}

/**
 * Whether the draft is injected into the verifier prompt and merged into rejections.
 *
 * @param env - Environment to read. / 参照する環境変数
 * @returns true only when RAPITAS_VERIFY_DRAFT_USE is `1` or `true`. / 既定は false
 */
export function isVerifyDraftEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has(normalize(env.RAPITAS_VERIFY_DRAFT_USE));
}

/**
 * Whether the observe-only shadow run records with/without-draft agreement.
 *
 * @param env - Environment to read. / 参照する環境変数
 * @returns false only when RAPITAS_VERIFY_DRAFT_SHADOW is `0` or `false`. / 既定は true
 */
export function isVerifyDraftShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = normalize(env.RAPITAS_VERIFY_DRAFT_SHADOW);
  return !(v === '0' || v === 'false');
}
