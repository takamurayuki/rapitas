/**
 * AI Client Type Definitions and Constants
 */

export type AIProvider = 'claude' | 'chatgpt' | 'gemini' | 'ollama';

export type AIMessage = {
  role: 'user' | 'assistant' | 'system';
  content: string;
};

export type AIRequestOptions = {
  provider?: AIProvider;
  model?: string;
  messages: AIMessage[];
  systemPrompt?: string;
  maxTokens?: number;
  /** Enable RAG context injection for local LLM calls. Defaults to false. */
  enableRAG?: boolean;
  /** Theme ID to scope RAG search results. */
  ragThemeId?: number;
  /** Skip response cache lookup for this request. */
  skipCache?: boolean;
  /**
   * Longer wall-clock cap for THIS call when it legitimately needs more than
   * the 120s default — e.g. generating a multi-document package. Only honoured
   * on the CLI path, only when longer than the default, and clamped to
   * MAX_CLI_TIMEOUT_MS so one caller cannot pin a CLI slot.
   */
  timeoutMs?: number;
  /**
   * What this one call may reach outside itself. Omitted means nothing —
   * no repo, no files, no shell, no network, which is what every caller
   * before research got and still gets. `'web'` opens search and page
   * fetching only, for the one job that cannot be done from memory.
   *
   * Honoured on the CLI path; the paid-API and local-LLM paths have no
   * tools to offer and ignore it.
   */
  tools?: 'none' | 'web';
  /**
   * Which subscription CLI serves this call in `cli` aux mode. Omitted means
   * the Claude Code CLI, as always. `'codex'` is set only by the review
   * jury's OpenAI seats (routing2b) — the provider name is deliberately NOT
   * used for this, so a chat that names `chatgpt` keeps going to Claude.
   * `'agy'` (Antigravity CLI, Gemini API key) is set only by the candidate
   * shadow. Ignored outside `cli` mode.
   */
  cliRoute?: 'claude' | 'codex' | 'agy';
  /** Call-site name for the ai-calls log (see AI_CALLER). Never sent to a provider. */
  caller?: string;
};

export type AIResponse = {
  content: string;
  tokensUsed: number;
  /**
   * What the call cost in USD, when the provider reports it. The subscription
   * CLI's `total_cost_usd` is the plan-equivalent price of a `--print` call —
   * consumption of the user's subscription, not an API charge.
   */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** Model that actually answered, when the provider says so. */
  modelName?: string;
};

export type ProviderKeyColumn =
  | 'claudeApiKeyEncrypted'
  | 'chatgptApiKeyEncrypted'
  | 'geminiApiKeyEncrypted';
export type ProviderModelColumn =
  | 'claudeDefaultModel'
  | 'chatgptDefaultModel'
  | 'geminiDefaultModel'
  | 'ollamaDefaultModel';

export const PROVIDER_KEY_COLUMNS: Record<Exclude<AIProvider, 'ollama'>, ProviderKeyColumn> = {
  claude: 'claudeApiKeyEncrypted',
  chatgpt: 'chatgptApiKeyEncrypted',
  gemini: 'geminiApiKeyEncrypted',
};

export const PROVIDER_MODEL_COLUMNS: Record<AIProvider, ProviderModelColumn> = {
  claude: 'claudeDefaultModel',
  chatgpt: 'chatgptDefaultModel',
  gemini: 'geminiDefaultModel',
  ollama: 'ollamaDefaultModel',
};

export const DEFAULT_MODELS: Record<AIProvider, string> = {
  claude: 'claude-sonnet-4-20250514',
  chatgpt: 'gpt-4o',
  gemini: 'gemini-2.5-flash',
  ollama: 'gemma3:4b',
};

export const PROVIDER_NAMES: Record<AIProvider, string> = {
  claude: 'Claude',
  chatgpt: 'OpenAI',
  gemini: 'Gemini',
  ollama: 'Ollama (ローカル)',
};
