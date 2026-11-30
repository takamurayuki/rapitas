/**
 * similar-merge-deps
 *
 * Side-effect boundary of the nightly merge: the dependency shape (LLM
 * summary, embedding queue, lexical index, vector index), its production
 * implementation resolved lazily, and a deadline race for slow calls.
 * Not responsible for choosing or writing merges.
 */

/** An entry as the summarizer sees it. */
export interface MergeSource {
  id: number;
  title: string;
  content: string;
  category: string;
}

/** Side effects outside the main DB, injectable for tests. */
export interface MergeDeps {
  summarize(entries: MergeSource[]): Promise<{ title: string; content: string } | null>;
  enqueueEmbed(entry: { id: number; title: string; content: string }): Promise<void>;
  invalidateLexical(): void;
  deleteEmbedding(id: number): void;
  loadEmbeddings(ids: number[]): Map<number, { embedding: number[]; model: string }>;
}

export const TIMED_OUT = Symbol('timed-out');

/** Settle with `promise`, or with TIMED_OUT once the stage deadline passes. */
export async function beforeDeadline<T>(
  promise: Promise<T>,
  deadline: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Production side effects, resolved lazily so importing this module never
 * opens the vector index or the AI client.
 *
 * @returns Deps over the real services. / 本番の依存
 */
export async function defaultMergeDeps(): Promise<MergeDeps> {
  const [vectors, lexical, memory, ai] = await Promise.all([
    import('../rag/vector-index'),
    import('../recall/lexical-index'),
    import('../index'),
    import('../../../utils/ai-client'),
  ]);
  return {
    summarize: async (entries) => {
      const list = entries
        .map((e, i) => `[${i + 1}] タイトル: ${e.title}\n${e.content}`)
        .join('\n\n');
      const res = await ai.sendAIMessage({
        messages: [
          {
            role: 'user',
            content: `次の${entries.length}件の知識は内容がほぼ同じです。各知識の事実・条件・例外を1つも落とさず、重複だけを除いて1件にまとめてください。\n\n${list}\n\n次の形式で答えてください:\nタイトル: [まとめたタイトル]\n内容: [まとめた内容]`,
          },
        ],
        maxTokens: 1024,
      });
      const title = res.content.match(/タイトル:\s*(.+)/)?.[1]?.trim();
      const content = res.content.match(/内容:\s*([\s\S]+)/)?.[1]?.trim();
      return title && content ? { title, content } : null;
    },
    enqueueEmbed: async (e) => {
      await memory.memoryTaskQueue.enqueue(
        'embed',
        { entryId: e.id, title: e.title, content: e.content },
        10,
      );
    },
    invalidateLexical: () => lexical.invalidateLexicalIndex(),
    deleteEmbedding: (id) => vectors.deleteEmbedding(id),
    loadEmbeddings: (ids) => vectors.getEmbeddingsByIds(ids),
  };
}
