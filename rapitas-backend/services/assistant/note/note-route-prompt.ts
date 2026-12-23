/**
 * NoteRoutePrompt
 *
 * The note destination added to the router's prompt for a client that can draw
 * it, so wordings the rule does not cover are judged by the model.
 * Not responsible for the other destinations (intent-router.ts).
 */
export const NOTE_ROUTE_PROMPT = `

追加の行き先（このときは intent に "note" も選べる）:
- note: 解説や会話の内容を、ノート・教材として書き残してほしいと頼んでいるとき。言い方は問わない。
  断っている文、依頼の文を引用しているだけの文、ノートの内容を探す文、ノートの機能を作る・直す文は note ではない。`;
