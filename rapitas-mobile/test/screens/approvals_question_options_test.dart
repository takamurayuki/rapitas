/// 承認ページの質問カードの選択肢（nav84）。
/// デスクトップの WorkflowQuestionPanel と同じく、エージェントの選択肢（無ければ既定の
/// はい／いいえ）をタップで選んで送れること、自由記述が優先されること、
/// nav80 の送信の動き（失敗時は入力を残す）を壊さないことを確かめる。
library;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/task_execution.dart';
import 'package:rapitas_mobile/screens/approvals/question_options.dart';
import 'package:rapitas_mobile/services/agent_service.dart';

import '../support/approvals_fakes.dart';

const _details = QuestionDetails(options: [
  QuestionOption(label: 'develop', description: '次の定期リリースで出る'),
  QuestionOption(label: 'release/1.4'),
]);

Finder _option(String id, int index) => find.byKey(ValueKey('question-option-$id-$index'));

FilledButton _send(WidgetTester tester, String id) =>
    tester.widget<FilledButton>(find.byKey(ValueKey('question-send-$id')));

bool _selected(WidgetTester tester, String id, int index) =>
    tester
        .widget<Semantics>(find.descendant(of: _option(id, index), matching: find.byType(Semantics)).first)
        .properties
        .selected ==
    true;

void main() {
  group('resolveQuestionOptions', () {
    test('エージェントの選択肢があれば前後の空白を取り、空を落として使う', () {
      final resolved = resolveQuestionOptions(const [
        QuestionOption(label: '  A案 ', description: '速い'),
        QuestionOption(label: '   '),
        QuestionOption(label: 'B案'),
      ]);
      expect(resolved.isDefault, isFalse);
      expect(resolved.options.map((o) => o.label), ['A案', 'B案']);
      expect(resolved.options.first.description, '速い');
    });

    test('選択肢が無い・空だけなら既定の「はい」「いいえ」', () {
      for (final input in [null, const <QuestionOption>[], const [QuestionOption(label: ' ')]]) {
        final resolved = resolveQuestionOptions(input);
        expect(resolved.isDefault, isTrue);
        expect(resolved.options.map((o) => o.label), ['はい', 'いいえ']);
      }
    });
  });

  testWidgets('エージェントの選択肢を説明つきで出し、タップ→送信で label を送る', (tester) async {
    final agent = FakeAgent();
    await pumpApprovals(tester, agent: agent, executing: [
      waitingRow('60', '600', question: 'どちらに入れますか？', questionDetails: _details),
    ]);

    expect(find.text('develop'), findsOneWidget);
    expect(find.text('次の定期リリースで出る'), findsOneWidget);
    expect(find.text('release/1.4'), findsOneWidget);
    expect(find.textContaining('既定の選択肢'), findsNothing);
    // 選ぶまでは送れない
    expect(_send(tester, '60').onPressed, isNull);

    await tester.tap(_option('60', 1));
    await tester.pump();
    expect(_selected(tester, '60', 1), isTrue);
    expect(_selected(tester, '60', 0), isFalse);
    expect(_send(tester, '60').onPressed, isNotNull);

    await tester.tap(find.byKey(const ValueKey('question-send-60')));
    await tester.pumpAndSettle();

    expect(agent.responded.single, (taskId: '600', response: 'release/1.4'));
    expect(find.byKey(const ValueKey('question-card-60')), findsNothing);
  });

  testWidgets('自由記述があればそれを送り、入力中は選択表示を外す。選び直すと自由記述は消える', (tester) async {
    final agent = FakeAgent();
    await pumpApprovals(tester, agent: agent, executing: [
      waitingRow('61', '601', question: 'どちら？', questionDetails: _details),
    ]);
    final input = find.byKey(const ValueKey('question-input-61'));

    await tester.tap(_option('61', 0));
    await tester.pump();
    await tester.enterText(input, '両方に入れてください');
    await tester.pump();
    expect(_selected(tester, '61', 0), isFalse);

    // 選択肢を選ぶと自由記述はクリアされる
    await tester.tap(_option('61', 1));
    await tester.pump();
    expect(tester.widget<TextField>(input).controller!.text, isEmpty);
    expect(_selected(tester, '61', 1), isTrue);

    await tester.enterText(input, '  両方に入れてください  ');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('question-send-61')));
    await tester.pumpAndSettle();

    expect(agent.responded.single, (taskId: '601', response: '両方に入れてください'));
  });

  testWidgets('選択肢の無い質問は既定の「はい」「いいえ」と注記を出し、選んで送れる', (tester) async {
    final agent = FakeAgent();
    await pumpApprovals(tester, agent: agent, executing: [waitingRow('62', '602', question: '続けてよいですか？')]);

    expect(find.text('はい'), findsOneWidget);
    expect(find.text('いいえ'), findsOneWidget);
    expect(find.text(defaultOptionsNote), findsOneWidget);

    await tester.tap(_option('62', 0));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('question-send-62')));
    await tester.pumpAndSettle();

    expect(agent.responded.single, (taskId: '602', response: 'はい'));
  });

  testWidgets('質問文の無い待ちには選択肢を出さない（自由記述のみ）', (tester) async {
    await pumpApprovals(tester, executing: [waitingRow('63', '603', questionDetails: _details)]);

    expect(find.text('入力待ちです'), findsOneWidget);
    expect(_option('63', 0), findsNothing);
    expect(find.text('はい'), findsNothing);
    expect(find.text('develop'), findsNothing);
  });

  testWidgets('multiSelect の質問も単一選択として動く（デスクトップと同じ）', (tester) async {
    final agent = FakeAgent();
    await pumpApprovals(tester, agent: agent, executing: [
      waitingRow('64', '604',
          question: '入れる先を選んでください',
          questionDetails: const QuestionDetails(
            options: [QuestionOption(label: 'iOS'), QuestionOption(label: 'Android'), QuestionOption(label: 'Web')],
            multiSelect: true,
          )),
    ]);

    await tester.tap(_option('64', 0));
    await tester.pump();
    await tester.tap(_option('64', 2));
    await tester.pump();
    expect(_selected(tester, '64', 0), isFalse);
    expect(_selected(tester, '64', 2), isTrue);

    await tester.tap(find.byKey(const ValueKey('question-send-64')));
    await tester.pumpAndSettle();

    expect(agent.responded.single, (taskId: '604', response: 'Web'));
  });

  testWidgets('送信に失敗したら選択と入力を残してエラーを出し、そのまま再送できる', (tester) async {
    final agent = FakeAgent()..fail = const AgentActionException('Execution is not waiting for input: completed');
    await pumpApprovals(tester, agent: agent, executing: [
      waitingRow('65', '605', question: 'どちら？', questionDetails: _details),
    ]);

    await tester.tap(_option('65', 0));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('question-send-65')));
    await tester.pumpAndSettle();

    expect(find.textContaining('送信に失敗しました'), findsOneWidget);
    expect(find.byKey(const ValueKey('question-card-65')), findsOneWidget);
    expect(_selected(tester, '65', 0), isTrue);
    expect(_send(tester, '65').onPressed, isNotNull);

    agent.fail = null;
    await tester.tap(find.byKey(const ValueKey('question-send-65')));
    await tester.pumpAndSettle();
    expect(agent.calls, 2);
    expect(agent.responded.single, (taskId: '605', response: 'develop'));
  });

  testWidgets('スクリーンリーダーからも選択肢を選べる（tap アクションと選択状態をセマンティクスに出す）', (tester) async {
    final handle = tester.ensureSemantics();
    final agent = FakeAgent();
    await pumpApprovals(tester, agent: agent, executing: [
      waitingRow('67', '607', question: 'どちら？', questionDetails: _details),
    ]);

    SemanticsNode node(int index) => tester.getSemantics(
        find.descendant(of: _option('67', index), matching: find.byType(Semantics)).first);

    expect(
      node(0),
      isSemantics(
        label: 'develop、次の定期リリースで出る',
        isButton: true,
        hasSelectedState: true,
        isSelected: false,
        isEnabled: true,
        hasTapAction: true,
      ),
    );
    // 視覚側の InkWell はセマンティクスから外れたまま（tap アクションを二重に持たない）
    expect(node(0).childrenCount, 0);

    // TalkBack / VoiceOver のダブルタップ相当
    final target = node(1);
    target.owner!.performAction(target.id, SemanticsAction.tap);
    await tester.pump();

    expect(_selected(tester, '67', 1), isTrue);
    expect(node(1), isSemantics(isSelected: true, hasTapAction: true));
    expect(node(0), isSemantics(isSelected: false));
    expect(_send(tester, '67').onPressed, isNotNull);

    await tester.tap(find.byKey(const ValueKey('question-send-67')));
    await tester.pumpAndSettle();
    expect(agent.responded.single, (taskId: '607', response: 'release/1.4'));
    handle.dispose();
  });

  testWidgets('自由記述が入ったまま送信に失敗しても、入力と選択を残す', (tester) async {
    final agent = FakeAgent()..fail = const AgentActionException('network');
    await pumpApprovals(tester, agent: agent, executing: [
      waitingRow('66', '606', question: 'どちら？', questionDetails: _details),
    ]);
    final input = find.byKey(const ValueKey('question-input-66'));

    await tester.tap(_option('66', 1));
    await tester.pump();
    await tester.enterText(input, '下書き');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('question-send-66')));
    await tester.pumpAndSettle();

    expect(tester.widget<TextField>(input).controller!.text, '下書き');
    // 自由記述を消すと、残っていた選択が再び表示される
    await tester.enterText(input, '');
    await tester.pump();
    expect(_selected(tester, '66', 1), isTrue);
  });
}
