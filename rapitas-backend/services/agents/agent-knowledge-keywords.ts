/**
 * AgentKnowledgeKeywords
 *
 * Text-only helpers of agent knowledge sharing: keyword extraction and task
 * category inference. Not responsible for any lookup; split out of
 * agent-knowledge-sharing-lookup.ts to keep it under the file-size limit.
 */

/**
 * Split a task text into search keywords.
 *
 * @param text - Title, optionally with the description / タイトルや説明
 * @returns At most 10 lowercase words without stop words / ストップワードを除く最大10語
 */
export function extractKeywords(text: string): string[] {
  const stopWords = new Set([
    'の',
    'を',
    'に',
    'は',
    'が',
    'で',
    'と',
    'する',
    'した',
    'です',
    'ます',
    'a',
    'an',
    'the',
    'is',
    'are',
    'for',
    'and',
    'or',
    'but',
    'in',
    'on',
    'at',
    'to',
    'from',
    'by',
    'with',
    'as',
    'of',
    'add',
    'update',
    'fix',
  ]);

  return text
    .toLowerCase()
    .split(/[\s\-_\/\\:;,.\(\)\[\]{}]+/)
    .filter((w) => w.length >= 2 && !stopWords.has(w))
    .slice(0, 10);
}

/**
 * Guess what kind of work a task is from its title and labels.
 *
 * @param title - Task title / タスクのタイトル
 * @param labels - Label names / ラベル名
 * @returns Category key, 'feature_implementation' when nothing matches / 分類キー
 */
export function inferTaskCategory(title: string, labels: string[]): string {
  const text = `${title} ${labels.join(' ')}`.toLowerCase();

  if (text.match(/bug|fix|修正|エラー|error|不具合/)) return 'bug_fix';
  if (text.match(/feature|機能|実装|implement|新規/)) return 'feature_implementation';
  if (text.match(/refactor|リファクタ|整理|cleanup/)) return 'refactoring';
  if (text.match(/test|テスト|spec/)) return 'testing';
  if (text.match(/debug|デバッグ|調査|investigate/)) return 'debugging';

  return 'feature_implementation';
}
