/**
 * ClaudeMdGeneratorProposals
 *
 * Builds the app-proposal prompt, reads the model reply and shapes the answer of
 * the generate-proposals window. Moved unchanged from the Next.js route of the
 * same name; HTTP wiring lives in routes/ai/claude-md.
 */
import { createLogger } from '../../config/logger';
import { askAi, type Ask } from './ai-call';

const log = createLogger('claude-md-generator:proposals');

const AI_TIMEOUT_MS = 60_000;

interface ProposalRequest {
  genre: string;
  subs: string;
  elems: string;
  plat: string;
  scale: string;
  prio: string;
}

interface Proposal {
  id: string;
  name: string;
  tagline: string;
  concept: string;
  unique: string;
  difficulty: string;
  tech_hint: string[];
}

function buildSystemPrompt(): string {
  return `あなたは世界トップクラスのプロダクトストラテジストであり、テックスタートアップのビジョナリーです。
ユーザーの選択から、**まだ誰も作っていない革新的なアプリ**のコンセプトを3案提案してください。

## 出力形式（JSONのみ・説明文不要）
{
  "proposals": [
    {
      "id": "A",
      "name": "アプリ名（キャッチーで記憶に残る）",
      "tagline": "一言キャッチコピー（20字以内）",
      "concept": "どんなアプリか。従来にない革新ポイントを含めて説明（80〜120字）",
      "unique": "このアプリならではの独自機能・なぜ今までなかったか（50字以内）",
      "difficulty": "easy|medium|hard",
      "tech_hint": ["技術1", "技術2", "技術3", "技術4"]
    }
  ]
}

## 革新的な提案のための指針

### 3案の方向性（必ずこの3軸で分ける）
1. **ブルーオーシャン案**: 既存カテゴリの常識を壊す。異なる分野同士の掛け合わせ（例: フィットネス×音楽制作、家計簿×ゲーミフィケーション）。「なぜ今までなかったんだ」と思わせるもの
2. **テクノロジー駆動案**: 最新技術（AI/ML, WebRTC, WebGPU, AR/VR, エッジコンピューティング, ローカルLLM等）を活用した、技術的にワクワクする体験。技術デモではなく実用的な価値を提供すること
3. **社会課題×ニッチ案**: 見過ごされがちな社会課題やニッチなコミュニティのペインを解決する。小さいが熱狂的なユーザー基盤を持てるもの

### 禁止事項
- タスク管理アプリ、TODOアプリ、メモアプリなど**ありふれたジャンル**の提案
- 「AIで〇〇を効率化」だけの表面的な提案
- 既存の有名アプリ（Notion, Slack, Trello等）の焼き直し
- 抽象的すぎて実装イメージが湧かない提案

### 品質基準
- アプリ名は造語や掛け合わせ語で、検索で一意になるもの
- コンセプトは「誰の、どんな場面の、どんな課題を、どう解決するか」を具体的に
- tech_hintは実際に使う具体的な技術スタック（3〜4個）
- difficultyは実装の複雑さを正直に評価

JSONのみ出力。`;
}

function parseAIResponse(content: string): { proposals: Proposal[] } | null {
  // Remove markdown code blocks if present
  let cleaned = content.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
  cleaned = cleaned.trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed.proposals && Array.isArray(parsed.proposals) && parsed.proposals.length > 0) {
      // Validate each proposal has required fields
      const valid = parsed.proposals.every(
        (p: Proposal) =>
          p.id && p.name && p.tagline && p.concept && p.unique && p.difficulty && p.tech_hint,
      );
      if (valid) return parsed;
    }
  } catch {
    // Try to extract JSON from mixed content
    const jsonMatch = cleaned.match(/\{[\s\S]*"proposals"[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.proposals?.length > 0) return parsed;
      } catch {
        // Fall through to null
      }
    }
  }
  return null;
}

/** Stable, locale-independent reason the client maps to a translated message. */
type ProposalErrorCode = 'parse_failed' | 'server_error' | 'timeout' | 'connection_failed' | '';

/** Status and JSON body of the generate-proposals window. */
export interface ProposalsReply {
  status: 200 | 500;
  body: object;
}

/**
 * Propose three app concepts from the wizard answers.
 *
 * @param rawBody - Unparsed request body / 未解析の要求本文
 * @param ask - Model call / AI の呼び出し
 * @returns 200 with proposals or `aiFailed`; 500 for an unreadable body / 状態と本文
 */
export async function generateProposals(
  rawBody: string,
  ask: Ask = askAi,
): Promise<ProposalsReply> {
  try {
    const body = JSON.parse(rawBody) as ProposalRequest;
    const { genre, subs, elems, plat, scale, prio } = body;

    const systemPrompt = buildSystemPrompt();
    const userMessage = `ジャンル: ${genre}
サブジャンル: ${subs}
追加要素: ${elems}
プラットフォーム: ${plat}
規模: ${scale}
優先事項: ${prio}`;

    let errorCode: ProposalErrorCode = '';
    try {
      const result = await ask({ message: userMessage, systemPrompt, timeoutMs: AI_TIMEOUT_MS });

      if (result.kind === 'ok') {
        const parsed = parseAIResponse(result.text);
        if (parsed) {
          return { status: 200, body: parsed };
        }
        log.warn('AI response could not be parsed as valid proposals JSON');
        errorCode = 'parse_failed';
      } else if (result.kind === 'rejected') {
        errorCode = 'server_error';
      }
    } catch (aiError) {
      log.warn({ err: aiError }, 'AI generation failed');
      if (aiError instanceof DOMException && aiError.name === 'TimeoutError') {
        errorCode = 'timeout';
      } else {
        errorCode = 'connection_failed';
      }
    }

    // No static fallback - return error so frontend can show retry
    return { status: 200, body: { proposals: [], aiFailed: true, errorCode } };
  } catch (error) {
    log.error({ err: error }, 'Error generating proposals');
    return { status: 500, body: { error: 'server_error' } };
  }
}
