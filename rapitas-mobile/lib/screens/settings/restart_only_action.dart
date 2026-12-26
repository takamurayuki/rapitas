import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../models/task.dart';
import '../../models/task_execution.dart';
import '../../models/theme_auto_run.dart';
import '../../providers/service_providers.dart';
import '../../providers/theme_auto_run_provider.dart';
import '../../providers/theme_data_provider.dart';
import '../../services/deploy_service.dart';

/// 設定画面の「再起動だけ」（POST /deploy/restart）。
///
/// 「デスクトップを再起動」（/deploy/now）は更新の取り込みと一体で、作業ツリーに
/// 未保存の変更があると断られる。こちらは取り込みも確認もせずに再起動だけを依頼する。

/// 接続セクションの項目名
const restartOnlyTitle = '再起動だけ（更新しない）';

/// 接続セクションの項目の説明
const restartOnlySubtitle = '更新を取り込まず、作業中の変更があってもバックエンドを再起動します';

/// 再起動で影響を受けるもの。取得できなかった件数は null
class RestartImpact {
  /// 実行中（入力待ちを含む）のタスク数（GET /tasks/executing）
  final int? runningTasks;

  /// 自動実行が running の開発テーマ数（GET /themes/:id/auto-run）
  final int? runningAutoRuns;

  const RestartImpact({required this.runningTasks, required this.runningAutoRuns});
}

/// 実行中タスクと自動実行の件数を、既存の API で数える。
///
/// 片方が取れなくても、もう片方は数える。自動実行はテーマごとに問い合わせるので、
/// 1件でも取れなければ件数は不明（null）にする（一部だけ数えると少なく見せてしまう）。
///
/// @param executingTasks - GET /tasks/executing / 実行中タスクの取得
/// @param themes - テーマ一覧の取得 / テーマ一覧
/// @param autoRun - テーマの自動実行の取得 / 自動実行の状態の取得
/// @returns 件数 / 影響件数
Future<RestartImpact> loadRestartImpact({
  required Future<List<ExecutingTask>> Function() executingTasks,
  required Future<List<TaskTheme>> Function() themes,
  required Future<ThemeAutoRunSnapshot> Function(String themeId) autoRun,
}) async {
  Future<int?> countTasks() async {
    try {
      return (await executingTasks()).length;
    } catch (_) {
      return null;
    }
  }

  Future<int?> countAutoRuns() async {
    try {
      final devThemes = (await themes()).where((t) => t.isDevelopment);
      final snapshots = await Future.wait(devThemes.map((t) => autoRun(t.id)));
      return snapshots.where((s) => s.state.isRunning).length;
    } catch (_) {
      return null;
    }
  }

  final counts = await Future.wait([countTasks(), countAutoRuns()]);
  return RestartImpact(runningTasks: counts[0], runningAutoRuns: counts[1]);
}

/// 確認ダイアログの本文。
///
/// 再起動後の扱いはバックエンドのコードで確認したとおりに書く（nav87 の impl-notes.md）：
/// 実行中のエージェントは終了処理で interrupted になり、起動時の自動再開の対象にならない。
/// 自動実行は終了処理で止められず（running のまま残る）、起動の約60秒後（boot-settle）に再開する。
///
/// @param impact - 影響件数 / 影響件数
/// @returns 本文 / ダイアログ本文
String restartOnlyDialogMessage(RestartImpact impact) {
  final lines = <String>['デスクトップのバックエンドを再起動します。更新の取り込みや、作業中の変更の確認はしません。'];

  final tasks = impact.runningTasks;
  if (tasks == null) {
    lines.add('実行中のタスクを確認できませんでした。実行中のタスクがあれば再起動で中断され、中断したところから自動で再開はされません。');
  } else if (tasks > 0) {
    lines.add('実行中のタスクが $tasks 件あります。再起動で中断され、中断したところから自動で再開はされません。');
  } else {
    lines.add('実行中のタスクはありません。');
  }

  final autoRuns = impact.runningAutoRuns;
  if (autoRuns == null) {
    lines.add('自動実行の状態を確認できませんでした。$_autoRunAfterRestart');
  } else if (autoRuns > 0) {
    lines.add('自動実行中のテーマが $autoRuns 件あります。$_autoRunAfterRestart');
  }

  // NOTE: dev.js の取り込みの注記は外した。この経路ではバックエンドが一回限りの印を残し、
  // dev.js が再起動時の取り込みを省略する（skip-pull-marker）。
  return lines.join('\n\n');
}

/// 自動実行の再起動後の扱い（件数あり・不明の両方で同じ言い回しにする）
const _autoRunAfterRestart = '自動実行の設定は維持され、バックエンド起動の約1分後に再開します。';

/// 確認中・依頼中に、もう一度タップされても二重に走らせないための印
bool _inFlight = false;

/// 「再起動だけ」: 件数の確認 → 確認ダイアログ → POST /deploy/restart。
///
/// ref はここで最初に読む（await の後に ref を使うと、その間に画面が破棄されていたとき
/// 例外になる）。await の後は context.mounted を確かめてから UI を触る。
Future<void> restartOnlyFlow(BuildContext context, WidgetRef ref) async {
  if (_inFlight) return;
  _inFlight = true;
  try {
    final deploy = ref.read(deployServiceProvider);
    final agents = ref.read(agentServiceProvider);
    final autoRuns = ref.read(themeAutoRunServiceProvider);
    final messenger = ScaffoldMessenger.of(context);

    messenger.showSnackBar(const SnackBar(content: Text('実行中のタスクを確認しています…')));
    final impact = await loadRestartImpact(
      executingTasks: agents.getExecutingTasks,
      // キャッシュ済みの一覧だと、その後に増えたテーマを数え漏らすので取り直す。
      // loadRestartImpact は最初の await より前にこれを呼ぶので、ref はまだ使える
      themes: () {
        ref.invalidate(themeListProvider);
        return ref.read(themeListProvider.future);
      },
      autoRun: autoRuns.getAutoRun,
    );
    if (!context.mounted) return;
    messenger.clearSnackBars();

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text(restartOnlyTitle),
        content: SingleChildScrollView(child: Text(restartOnlyDialogMessage(impact))),
        actions: [
          TextButton(onPressed: () => Navigator.pop(dialogContext, false), child: const Text('キャンセル')),
          FilledButton(onPressed: () => Navigator.pop(dialogContext, true), child: const Text('再起動する')),
        ],
      ),
    );
    if (confirmed != true || !context.mounted) return;

    try {
      final result = await deploy.restartOnly();
      if (!context.mounted) return;
      if (result.restarting) {
        messenger.showSnackBar(const SnackBar(content: Text('再起動を依頼しました。再接続まで少しお待ちください')));
      } else {
        messenger.showSnackBar(SnackBar(content: Text(deployReasonMessage(result.reason)), backgroundColor: Colors.red));
      }
    } on DeployException catch (e) {
      if (!context.mounted) return;
      messenger.showSnackBar(SnackBar(content: Text(deployReasonMessage(e.reason)), backgroundColor: Colors.red));
    }
  } finally {
    _inFlight = false;
  }
}
