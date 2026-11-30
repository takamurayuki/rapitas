/**
 * evidence-scoring
 *
 * Lexical (bigram / idf) scoring of free-text records against a decision
 * target, shared by the non-knowledge sources and contradiction partners.
 * Pure. NOT responsible for reading rows.
 */
import {
  buildLexicalIndex,
  prepareLexicalQuery,
  scoreDocument,
  toBigramCodes,
} from '../../memory/recall/lexical-index';

/**
 * Score documents against the query with the KB's bigram / idf scorer.
 *
 * @param query - Decision text. / 判断対象の文
 * @param docs - id + text. / 文書
 * @returns id → coverage 0..1. / スコア
 */
export function scoreTexts(
  query: string,
  docs: { id: number; text: string }[],
): Map<number, number> {
  const out = new Map<number, number>();
  const q = toBigramCodes(prepareLexicalQuery(query));
  if (q.length === 0 || docs.length === 0) return out;
  const index = buildLexicalIndex(
    docs.map((d) => ({
      id: d.id,
      title: d.text.slice(0, 200),
      content: d.text.slice(200),
      forgettingStage: 'active',
      validationStatus: 'pending',
      themeId: null,
      category: 'general',
    })),
  );
  for (const doc of index.docs)
    out.set(doc.id, scoreDocument(q, doc.codes, index.idf, index.unseenIdf));
  return out;
}
