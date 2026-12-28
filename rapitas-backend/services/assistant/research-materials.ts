/**
 * research-materials
 *
 * Searches the web for the books and sites used to study for an exam. Keeps the
 * rule of `research.ts`: no source URL, no entry. Writes nothing.
 *
 * NOTE(security): only the exam name is sent — no profile, context or the
 * user's own words.
 */
import { sendAIMessage } from '../../utils/ai-client';
import { createLogger } from '../../config/logger';
import { RESEARCH_TIMEOUT_MS } from './research';
import { extractJson } from './roadmap-resolve';
import { MAX_STUDY_MATERIALS, usableMaterials } from './roadmap-materials';
import type { StudyMaterial } from './roadmap-types';

const logger = createLogger('assistant-research-materials');

const SYSTEM_PROMPT = `あなたは指定された試験の学習に使う参考書と学習サイトを **WebSearch で実際に調べる** 係です。

やり方:
1. 試験名から検索語を作り、WebSearch で検索する。必要なら WebFetch でページを読む。
2. 実在を確認できた教材を最大${MAX_STUDY_MATERIALS}件挙げる。

**絶対に守ること:**
- 各教材には、実際に見たページの url を必ず付ける。URL が無い教材は挙げない。
- scope は章の数や問題の数など、量が分かる情報を調べた範囲で書く。分からなければ空文字。推測しない。
- 見つからなければ materials を空配列にする。でっち上げない。

出力は JSON オブジェクトのみ:
{ "materials": [{ "name": string, "kind": "book" | "site", "url": string, "reason": string, "scope": string }] }`;

/**
 * Find study materials for an exam. Never throws.
 *
 * @param examName - The exam and round, from the draft / 試験名と回
 * @returns The materials with sources; empty when the search failed or found none / 出典のある教材
 */
export async function researchStudyMaterials(examName: string): Promise<StudyMaterial[]> {
  try {
    const response = await sendAIMessage({
      provider: 'ollama',
      systemPrompt: SYSTEM_PROMPT,
      maxTokens: 4096,
      timeoutMs: RESEARCH_TIMEOUT_MS,
      tools: 'web',
      messages: [{ role: 'user', content: `試験: ${examName}` }],
    });
    const raw = extractJson<{ materials?: unknown }>(response.content);
    return usableMaterials(raw?.materials);
  } catch (err) {
    logger.info({ err }, 'study material search unavailable');
    return [];
  }
}
