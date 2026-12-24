/// nav84 captures with DUMMY data for visual review (390pt wide, real Noto
/// CJK fonts) of the answer options on the approvals page question card:
/// (1) agent options with descriptions, one selected, (2) a multiSelect
/// question answered as single choice, (3) a question without options showing
/// the default はい／いいえ and the note.
///
/// Set APPROVALS_SCREENSHOT_DIR to write them; CI leaves it unset, so the
/// test is skipped there.
library;

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/config/theme.dart';
import 'package:rapitas_mobile/models/task_execution.dart';
import 'package:rapitas_mobile/providers/approval_provider.dart';
import 'package:rapitas_mobile/providers/execution_provider.dart';
import 'package:rapitas_mobile/screens/approvals/approvals_screen.dart';

void main() {
  final dir = Platform.environment['APPROVALS_SCREENSHOT_DIR'];

  testWidgets('writes dummy-data captures for nav84', (tester) async {
    await _loadRealFonts();
    tester.view.physicalSize = const Size(1170, 2532); // iPhone 幅 390pt × 3
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    // 影をテスト既定の黒い輪郭ではなく実際の描画にする（body の最後で戻す）
    debugDisableShadows = false;

    final now = DateTime.now();
    final titles = {'501': '【ダミー】ログイン画面のエラー表示', '502': '【ダミー】配信先の整理', '503': '【ダミー】通知設定の整理'};
    final withOptions = ExecutingTask(
      executionId: '9101',
      sessionId: '1',
      taskId: '501',
      executionStatus: 'waiting_for_input',
      startedAt: now.subtract(const Duration(minutes: 42)),
      question: '【ダミー】ログイン画面の修正をどちらのブランチに入れますか？',
      questionDetails: const QuestionDetails(options: [
        QuestionOption(label: 'develop', description: '【ダミー】次の定期リリースで出る'),
        QuestionOption(label: 'release/1.4', description: '【ダミー】既存の文言変更も一緒に取り込む'),
        QuestionOption(label: '両方'),
      ]),
    );
    final multi = ExecutingTask(
      executionId: '9102',
      sessionId: '2',
      taskId: '502',
      executionStatus: 'waiting_for_input',
      startedAt: now.subtract(const Duration(minutes: 20)),
      question: '【ダミー】今回の変更を配信する先を選んでください（エージェントは複数選択を指定）',
      questionDetails: const QuestionDetails(
        options: [QuestionOption(label: 'iOS'), QuestionOption(label: 'Android'), QuestionOption(label: 'Web')],
        multiSelect: true,
      ),
    );
    final noOptions = ExecutingTask(
      executionId: '9103',
      sessionId: '3',
      taskId: '503',
      executionStatus: 'waiting_for_input',
      startedAt: now.subtract(const Duration(minutes: 8)),
      question: '【ダミー】既存の通知設定を移行してから削除してよいですか？',
    );

    Future<void> shoot(String name, ExecutingTask question, {List<String> taps = const []}) async {
      final boundaryKey = GlobalKey();
      await tester.pumpWidget(ProviderScope(
        key: UniqueKey(),
        overrides: [
          approvalListProvider.overrideWith((ref) async => const []),
          executingTasksProvider.overrideWith((ref) async => [question]),
          taskTitleLookupProvider.overrideWithValue(titles),
        ],
        child: RepaintBoundary(
          key: boundaryKey,
          // 画像だけでダミーと分かるよう、アプリの上に帯を出す（アプリ本体は変えない）
          child: Directionality(
            textDirection: TextDirection.ltr,
            child: Column(
              children: [
                Container(
                  width: double.infinity,
                  color: const Color(0xFFB71C1C),
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: const Text(
                    'ダミーデータの確認画像（nav84）',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontFamily: 'Roboto', fontSize: 12, color: Color(0xFFFFFFFF)),
                  ),
                ),
                Expanded(
                  child: MaterialApp(
                    debugShowCheckedModeBanner: false,
                    theme: AppTheme.lightTheme,
                    home: const ApprovalsScreen(),
                  ),
                ),
              ],
            ),
          ),
        ),
      ));
      await tester.pumpAndSettle();
      for (final key in taps) {
        await tester.tap(find.byKey(ValueKey(key)));
        await tester.pumpAndSettle();
      }
      await tester.pump(const Duration(seconds: 1));
      final boundary = tester.renderObject<RenderRepaintBoundary>(find.byKey(boundaryKey));
      await tester.runAsync(() async {
        final image = await boundary.toImage(pixelRatio: 1);
        final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
        final file = File('$dir/dummy_approvals_nav84_$name.png');
        file.parent.createSync(recursive: true);
        file.writeAsBytesSync(bytes!.buffer.asUint8List());
      });
    }

    // ① エージェントの選択肢（説明つき）。2つ目を選んだ状態
    await shoot('1_agent_options', withOptions, taps: ['question-option-9101-1']);
    // ② multiSelect の質問。2つ押しても最後の1つだけが選ばれる
    await shoot('2_multiselect_as_single', multi, taps: ['question-option-9102-0', 'question-option-9102-2']);
    // ③ 選択肢の無い質問。既定のはい／いいえと注記
    await shoot('3_default_yes_no', noOptions);
    // Must be restored inside the body: the painting-vars check runs before tearDowns.
    debugDisableShadows = true;
  }, skip: dir == null);
}

/// Replaces the test font with real ones so the PNGs are readable.
Future<void> _loadRealFonts() async {
  final flutterRoot = Platform.environment['FLUTTER_ROOT'] ?? '';
  final fonts = <String, List<String>>{
    'Roboto': [
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    ],
    'MaterialIcons': ['$flutterRoot/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf'],
  };
  for (final entry in fonts.entries) {
    final loader = FontLoader(entry.key);
    for (final path in entry.value) {
      final file = File(path);
      if (!file.existsSync()) continue;
      loader.addFont(Future.value(ByteData.sublistView(file.readAsBytesSync())));
    }
    await loader.load();
  }
}
