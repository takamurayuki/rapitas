import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../models/task.dart';
import '../../models/theme_auto_run.dart';
import '../../providers/execution_provider.dart';
import '../../providers/theme_auto_run_provider.dart';
import 'exec_filter.dart';
import 'execution_section_states.dart';

// 自動実行セクションのカード列（絞り込みの適用と空表示）。
// NOTE: auto_run_section.dart はバイト数のベースライン対象なので、絞り込みと案内文はこちらに置く。
// 絞り込みは表示だけ。隠したカードもツリーに残し（_kept）、カードが監視する themeAutoRunProvider
// （autoDispose）の取得とカード内の状態（操作エラー・操作待機中）を保つ。
// 状態（実行中・入力待ち）の判定は、カードと同じ themeAutoRunProvider と実行中リストの provider を読むだけで、
// 新しい取得は増やさない（nav73）。

/// 開発テーマのカード列。既定と異なる条件（テーマ・検索・「実行中」以外の状態）があれば件数を出し、0件なら
/// 「条件に合うもの無し」を出す。既定（状態＝実行中）でも状態の絞り込みは効く（nav86）。
///
/// @param themes - 開発テーマ（GET /themes の並び） / 開発テーマ一覧
/// @param card - 1テーマ分のカードを作る / カードの生成
/// @returns セクション見出しの下に並べる行 / 見出し下の行
List<Widget> autoRunThemeList(WidgetRef ref, List<TaskTheme> themes, Widget Function(TaskTheme) card) {
  final filter = ref.watch(execFilterProvider);
  if (themes.isEmpty && !filter.filtersAutoRun) {
    return const [
      AutoRunMessageCard(
        key: ValueKey('auto-run-empty'),
        icon: Icons.info_outline,
        text: '開発テーマがありません。テーマの編集で「開発テーマ」をオンにして作業フォルダを設定すると、'
            'ここからテーマのタスクを自動実行できます。',
      ),
    ];
  }
  // NOTE: 状態が「すべて」のときだけ自動実行の状態を読まない（状態で絞らないので要らない）。既定の「実行中」では
  // 初期表示から読む。状態はカード自身も監視している themeAutoRunProvider なので取得は増えない。
  final visible = applyAutoRunThemeFilter(
    themes,
    filter,
    autoRuns: filter.status == ExecStatusFilter.all ? const {} : _autoRunStates(ref, themes),
    executing: filter.status == ExecStatusFilter.waitingForInput
        ? ref.watch(executingTasksProvider).valueOrNull ?? const []
        : const [],
  );
  final shownIds = {for (final theme in visible) theme.id};
  return [
    if (filter.filtersAutoRun) FilterCountLine(total: themes.length, shown: visible.length),
    if (visible.isEmpty)
      filter.filtersAutoRun
          ? const ExecNoMatch(key: ValueKey('auto-run-no-match'), text: '条件に合うテーマはありません')
          : _noneRunning(ref, themes),
    // NOTE: 並びは現行維持（applyAutoRunThemeFilter は順序を変えない）なので themes の順に置いて表示だけ切り替える
    for (final theme in themes) _kept(theme, shownIds.contains(theme.id), card),
  ];
}

/// 既定（状態＝実行中）で自動実行中のテーマが無いときの案内。条件を変えていないので「条件に合うもの無し」は出さない。
/// 状態の取得中は「無い」と言い切れないので進捗だけを出す。取得が終わって失敗が残るテーマがあれば、
/// 実行中かもしれないので「無い」とは言わず、確認できなかった旨を出す
Widget _noneRunning(WidgetRef ref, List<TaskTheme> themes) {
  final states = [for (final t in themes) ref.watch(themeAutoRunProvider(t.id))];
  // NOTE: 取得中を失敗より優先する（取得中が残るあいだは結論を出さない）
  if (states.any((s) => !s.hasValue && !s.hasError)) {
    return const LinearProgressIndicator(key: ValueKey('auto-run-pending'), minHeight: 2);
  }
  if (states.any((s) => s.hasError)) {
    return const AutoRunMessageCard(
      key: ValueKey('auto-run-state-unknown'),
      icon: Icons.error_outline,
      text: '自動実行の状態を取得できなかったテーマがあります。絞り込みの状態を「すべて」にすると、'
          '各テーマのカードで再試行できます。',
    );
  }
  return const AutoRunMessageCard(
    key: ValueKey('auto-run-none-running'),
    icon: Icons.info_outline,
    text: '自動実行中のテーマはありません。開始するには、絞り込みの状態を「すべて」にしてください。',
  );
}

/// 取得済みの自動実行の状態（themeId → 状態）。取得中・失敗のテーマは入れない（状態で絞ると出ない）
Map<String, ThemeAutoRunState> _autoRunStates(WidgetRef ref, List<TaskTheme> themes) => {
      for (final theme in themes)
        if (ref.watch(themeAutoRunProvider(theme.id)).valueOrNull case final snapshot?) theme.id: snapshot.state,
    };

// NOTE: テーマIDのキーで包む。キーが無いと絞り込みの切替で別テーマのカードが同じ State を使い回し、
// 操作エラーや操作待機中が別テーマへ移る。隠すときも maintainState で State と provider の監視を残す
// （TickerMode も止まるので隠れたカードの進捗表示は動かない）。
Widget _kept(TaskTheme theme, bool visible, Widget Function(TaskTheme) card) => Visibility(
      key: ValueKey('auto-run-slot-${theme.id}'),
      visible: visible,
      maintainState: true,
      child: card(theme),
    );

/// 自動実行セクションの1行の案内（取得失敗・開発テーマなし）
class AutoRunMessageCard extends StatelessWidget {
  final IconData icon;
  final String text;
  final Widget? action;

  const AutoRunMessageCard({super.key, required this.icon, required this.text, this.action});

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
        child: Row(
          children: [
            Icon(icon, size: 20, color: Theme.of(context).colorScheme.onSurfaceVariant),
            const SizedBox(width: 8),
            Expanded(child: Text(text)),
            if (action != null) action!,
          ],
        ),
      ),
    );
  }
}
