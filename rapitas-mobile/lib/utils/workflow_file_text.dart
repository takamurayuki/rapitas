/// WorkflowFileText
///
/// 実行フローの記録の本文を表示用に整える（修復フィードバックの除去・大きな本文の判定と分割）。
/// 保存されている本文そのものは変えない。
library;

import 'dart:math' as math;

/// これを超える本文は Markdown で描かず、等幅のプレーンテキストで出す（文字数 = UTF-16 単位）。
///
/// Markdown 描画は全文を一度に組み立てるため、大きな本文では固まるおそれがある
/// （書き込み上限は 3,000,000 文字）。
///
/// NOTE: 設計書 §2.4 の当初値は 200,000。実測（nav88、ウィジェットテスト＝デバッグ実行）で最初の描画が
/// 50k 字 3.0 秒・100k 字 8.5 秒・150k 字 16 秒・200k 字 29 秒と文字数以上に伸びたため、
/// リリースビルドで 1 桁速いと見積もっても 200k では数秒固まる。50,000 に下げた（超えても全文は読める）。
const int workflowFileMarkdownCharLimit = 50000;

// NOTE: デスクトップの rapitas-frontend/src/components/workflow/strip-repair-feedback.ts の
// REPAIR_FEEDBACK_BLOCK_RE と同じ意味（/…/gi）。向こうを変えたらこちらも合わせる。
final RegExp _repairFeedbackBlock = RegExp(
  r'\n?<!--\s*repair-feedback:start\s*-->[\s\S]*?<!--\s*repair-feedback:end\s*-->\n?',
  caseSensitive: false,
);
final RegExp _trailingNewlines = RegExp(r'\n{3,}$');

/// 修復フィードバックのブロック（バックエンドが修復担当へ向けて付け足す指示）を外した本文。
///
/// 開始・終了マーカーが揃ったブロックだけを外す。終了マーカーが無ければそのまま残す
/// （末尾まで切り落とすと報告そのものを隠しかねないため。デスクトップと同じ）。
///
/// @param content - 保存されている本文 / 保存されている本文
/// @returns 表示用の本文 / ブロックを外した本文
String stripRepairFeedback(String content) =>
    content.replaceAll(_repairFeedbackBlock, '\n').replaceFirst(_trailingNewlines, '\n');

/// [content] が Markdown 描画の上限（[workflowFileMarkdownCharLimit]）を超えるか
///
/// @param content - 表示用の本文 / 本文
/// @returns 超えていれば true / 上限超えなら true
bool exceedsMarkdownLimit(String content) => content.length > workflowFileMarkdownCharLimit;

/// 大きな本文を、遅延描画の一覧で1つずつ組み立てられる大きさに分ける。
///
/// できるだけ改行の直後で切り、改行の無い長い行は [maxChars] で切る。つなげ直すと元に戻る。
///
/// @param text - 本文 / 分ける本文
/// @param maxChars - 1片の最大文字数 / 1片の上限
/// @returns 分けた片（空の本文なら空） / 分割結果
List<String> chunkPlainText(String text, {int maxChars = 4000}) {
  final chunks = <String>[];
  var start = 0;
  while (start < text.length) {
    var end = math.min(start + maxChars, text.length);
    if (end < text.length) {
      final newline = text.lastIndexOf('\n', end - 1);
      if (newline >= start) {
        end = newline + 1;
      } else if (_isHighSurrogate(text.codeUnitAt(end - 1)) && end - 1 > start) {
        // 絵文字などのサロゲートペアを割ると、両側の片が文字化けする
        end -= 1;
      }
    }
    chunks.add(text.substring(start, end));
    start = end;
  }
  return chunks;
}

bool _isHighSurrogate(int unit) => unit >= 0xD800 && unit <= 0xDBFF;
