/// Settings connection section with 「再起動だけ」: writes PNG captures with
/// DUMMY data for visual review (390pt wide, real Noto CJK fonts).
///
/// Set RESTART_ONLY_SCREENSHOT_DIR to write them; CI leaves it unset, so the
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
import 'package:rapitas_mobile/screens/settings/restart_only_action.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../support/restart_only_fakes.dart';
import '../support/theme_auto_run_fakes.dart';

void main() {
  final dir = Platform.environment['RESTART_ONLY_SCREENSHOT_DIR'];

  testWidgets('writes dummy-data captures of the restart-only action', (tester) async {
    await _loadRealFonts();
    tester.view.physicalSize = const Size(1170, 2532); // iPhone 幅 390pt × 3
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);

    // (ダイアログを開くか, 実行中タスクの取得に失敗させるか)
    final shots = <String, (bool, bool)>{
      '1_section': (false, false),
      '2_dialog_running': (true, false),
      '3_dialog_unknown': (true, true),
    };
    for (final theme in {'light': AppTheme.lightTheme, 'dark': AppTheme.darkTheme}.entries) {
      for (final shot in shots.entries) {
        SharedPreferences.setMockInitialValues({});
        final agent = FakeExecutingAgent(dummyExecuting(2))..fail = shot.value.$2;
        final autoRuns = FakeThemeAutoRunService({'1': runningSnapshot('1'), '2': pausedSnapshot('2')});
        final boundaryKey = GlobalKey();
        await tester.pumpWidget(ProviderScope(
          key: UniqueKey(),
          overrides: restartOnlyOverrides(
            deploy: FakeDeployService(),
            agent: agent,
            autoRuns: shot.value.$2 ? _FailingAutoRuns() : autoRuns,
          ),
          child: RepaintBoundary(key: boundaryKey, child: connectionSectionApp(theme: theme.value)),
        ));
        await tester.pumpAndSettle();
        if (shot.value.$1) {
          await tester.tap(find.text(restartOnlyTitle));
          await tester.pumpAndSettle();
        }
        final boundary = tester.renderObject<RenderRepaintBoundary>(find.byKey(boundaryKey));
        await tester.runAsync(() async {
          final image = await boundary.toImage(pixelRatio: 1);
          final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
          final file = File('$dir/dummy_restart_only_${shot.key}_${theme.key}.png');
          file.parent.createSync(recursive: true);
          file.writeAsBytesSync(bytes!.buffer.asUint8List());
        });
        if (shot.value.$1) {
          // 開いたままだと二重実行防止の印が残り、次のショットのタップが無視される
          await tester.tap(find.text('キャンセル'));
          await tester.pumpAndSettle();
        }
      }
    }
  }, skip: dir == null);
}

/// 自動実行の状態が取れないとき（確認できなかった文言のショット用）
class _FailingAutoRuns extends FakeThemeAutoRunService {
  _FailingAutoRuns() : super({});

  @override
  Future<Never> getAutoRun(String themeId) async => throw StateError('ダミーの取得失敗');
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
