/// 実行フローの記録の本文処理（修復フィードバックの除去・大きな本文の分割）のテスト。
///
/// 除去の期待値はデスクトップの strip-repair-feedback.test.ts と同じ場面をなぞる。
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/utils/workflow_file_text.dart';

const _block = '<!-- repair-feedback:start -->\n'
    '# 検証フェーズからの差し戻し（自己修復 1 回目）\n'
    '- 失敗を実際に解消する。\n'
    '<!-- repair-feedback:end -->';

void main() {
  group('stripRepairFeedback', () {
    test('付け足されたブロックを外し、報告本文は残す', () {
      final out = stripRepairFeedback('# 検証レポート\n\n本文\n\n---\n\n$_block\n');
      expect(out, contains('本文'));
      expect(out, isNot(contains('repair-feedback')));
      expect(out, isNot(contains('検証フェーズからの差し戻し')));
    });

    test('ブロックが複数あればすべて外す', () {
      final out = stripRepairFeedback('A\n$_block\nB\n$_block');
      expect(out, contains('A'));
      expect(out, contains('B'));
      expect(out, isNot(contains('repair-feedback')));
    });

    test('終了マーカーが無い開始マーカーはそのまま（本文を切り落とさない）', () {
      const text = '# 検証レポート\n<!-- repair-feedback:start -->\n残りの本文';
      expect(stripRepairFeedback(text), text);
    });

    test('ブロックの無い本文は変えない', () {
      expect(stripRepairFeedback('# 計画\n- 項目'), '# 計画\n- 項目');
    });

    test('マーカーの大文字小文字と内側の空白は問わない（JS の /i と \\s* と同じ）', () {
      final out = stripRepairFeedback('前\n<!--REPAIR-FEEDBACK:START-->\nx\n<!--   Repair-Feedback:End   -->\n後');
      expect(out, '前\n後');
    });

    test('ブロックだけの本文は空白だけになる（画面は空表示にする）', () {
      expect(stripRepairFeedback('$_block\n').trim(), isEmpty);
    });

    test('末尾に3つ以上続く改行は1つにまとめる', () {
      expect(stripRepairFeedback('本文\n\n$_block\n\n'), '本文\n');
    });
  });

  group('大きな本文', () {
    // 当初値 200,000 から実測で下げた（理由は workflow_file_text.dart の NOTE と nav88/impl-notes.md）
    test('閾値は 50,000 文字で、超えたときだけプレーン表示にする', () {
      expect(workflowFileMarkdownCharLimit, 50000);
      expect(exceedsMarkdownLimit('a' * 50000), isFalse);
      expect(exceedsMarkdownLimit('a' * 50001), isTrue);
    });

    test('分割しても全文が欠けずに戻る（改行の位置で切る）', () {
      final text = List.generate(30000, (i) => '行 $i の本文').join('\n');
      final chunks = chunkPlainText(text, maxChars: 1000);
      expect(chunks.join(), text);
      for (final c in chunks) {
        expect(c.length, lessThanOrEqualTo(1000));
      }
      // 行の途中で切れていない（最後以外は改行で終わる）
      for (final c in chunks.take(chunks.length - 1)) {
        expect(c.endsWith('\n'), isTrue);
      }
    });

    test('改行の無い長い1行も上限で切る', () {
      final text = 'x' * 2500;
      final chunks = chunkPlainText(text, maxChars: 1000);
      expect(chunks.map((c) => c.length), [1000, 1000, 500]);
      expect(chunks.join(), text);
    });

    test('サロゲートペアを途中で割らない', () {
      final text = 'a' * 999 + '😀' + 'b';
      final chunks = chunkPlainText(text, maxChars: 1000);
      expect(chunks.join(), text);
      expect(chunks.first, 'a' * 999);
    });

    test('空の本文は分割結果も空', () {
      expect(chunkPlainText(''), isEmpty);
    });
  });
}
