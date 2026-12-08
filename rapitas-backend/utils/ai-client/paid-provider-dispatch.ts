/**
 * paid-provider-dispatch
 *
 * Resolves the key and model of one paid-API call and sends it to the
 * provider's module. Not responsible for choosing between local, CLI and paid
 * routes (index.ts) or for turning API errors into user messages.
 */
import { type AIProvider, type AIRequestOptions, type AIResponse, PROVIDER_NAMES } from './types';
import { getApiKeyForProvider, getDefaultModel, getDefaultProvider } from './credentials';
import { callClaude, callClaudeStream } from './claude-provider';
import { callChatGPT, callChatGPTStream } from './chatgpt-provider';
import { callGemini, callGeminiStream } from './gemini-provider';

async function resolveCall(provider: AIProvider, options: AIRequestOptions) {
  const apiKey = await getApiKeyForProvider(provider);
  if (!apiKey) {
    throw new Error(
      `${PROVIDER_NAMES[provider]} APIキーが設定されていません。設定画面でAPIキーを設定してください。`,
    );
  }
  const model = options.model || (await getDefaultModel(provider));
  return {
    apiKey,
    model,
    messages: options.messages,
    systemPrompt: options.systemPrompt,
    maxTokens: options.maxTokens || 2048,
  };
}

const unsupported = (provider: string) => new Error(`未対応のプロバイダーです: ${provider}`);

/**
 * Prepare a paid API call. Split from sending so a missing key is thrown before
 * the caller's API-error handling starts.
 *
 * @param provider - Paid provider / 有料プロバイダー
 * @param options - Request / リクエスト
 * @returns A function that performs the call / 呼び出しを実行する関数
 * @throws {Error} When no API key is configured / APIキー未設定
 */
export async function preparePaidCall(
  provider: AIProvider,
  options: AIRequestOptions,
): Promise<() => Promise<AIResponse>> {
  const { apiKey, model, messages, systemPrompt, maxTokens } = await resolveCall(provider, options);
  return async () => {
    switch (provider) {
      case 'claude':
        return callClaude(apiKey, model, messages, systemPrompt, maxTokens);
      case 'chatgpt':
        return callChatGPT(apiKey, model, messages, systemPrompt, maxTokens);
      case 'gemini':
        return callGemini(apiKey, model, messages, systemPrompt, maxTokens);
      default:
        throw unsupported(provider);
    }
  };
}

/**
 * Streaming paid API call.
 *
 * @param provider - Paid provider / 有料プロバイダー
 * @param options - Request / リクエスト
 * @returns The provider's stream / ストリーム
 * @throws {Error} When no API key is configured / APIキー未設定
 */
export async function streamWithProvider(
  provider: AIProvider,
  options: AIRequestOptions,
): Promise<ReadableStream> {
  const { apiKey, model, messages, systemPrompt, maxTokens } = await resolveCall(provider, options);
  switch (provider) {
    case 'claude':
      return callClaudeStream(apiKey, model, messages, systemPrompt, maxTokens);
    case 'chatgpt':
      return callChatGPTStream(apiKey, model, messages, systemPrompt, maxTokens);
    case 'gemini':
      return callGeminiStream(apiKey, model, messages, systemPrompt, maxTokens);
    default:
      throw unsupported(provider);
  }
}

/** Execute with the user's default paid provider (fallback when Ollama fails). */
export async function sendWithPaidProvider(options: AIRequestOptions): Promise<AIResponse> {
  const call = await preparePaidCall(await getDefaultProvider(), options);
  return call();
}

/** Streaming counterpart of {@link sendWithPaidProvider}. */
export async function sendStreamWithPaidProvider(
  options: AIRequestOptions,
): Promise<ReadableStream> {
  return streamWithProvider(await getDefaultProvider(), options);
}
