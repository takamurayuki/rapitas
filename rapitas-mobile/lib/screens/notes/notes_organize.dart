import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../models/note_organize.dart';
import '../../providers/note_provider.dart';
import '../../providers/service_providers.dart';
import '../../utils/date_formatter.dart';

// ノート一覧の「フォルダに整理」（nav78 §3.7）：AppBar の操作、結果のシート、一覧の上の前回の表示。
// 打ち切った実行（status が failed）は失敗として、打ち切りまでの件数と残りの案内を添えて見せる。
// 原因を「書き込みの失敗が続いた」と言うのは、サーバーの errorSummary がそう示すときだけ。
// スマホのノート画面はフォルダを表示しない（一覧はフラット）ので、結果は移動先のフォルダ名で見せる。

/// 結果の見出し「N件を移動し、フォルダをM件作りました」
String organizeResultHeadline(OrganizeResult r) =>
    '${r.moved.length}件を移動し、フォルダを${r.createdFolders.length}件作りました';

/// 連続失敗で書き込みを打ち切った実行（status が failed。§3.5）の見出し
const organizeAbortedText = '書き込みの失敗が続いたため、整理を途中で打ち切りました';

/// それ以外の理由（予期しない例外など）で打ち切った実行の見出し。原因は言わない。
const organizeAbortedOtherText = '整理を途中で打ち切りました';

/// 打ち切りまでに確定した移動・作成の件数
String organizeAbortedCounts(OrganizeResult r) =>
    '打ち切りまでに${r.moved.length}件を移動し、フォルダを${r.createdFolders.length}件作りました';

/// 前回の自動整理の1行
String organizeLastRunLine(OrganizeRun run) {
  final date = DateFormatter.formatDateTime(run.startedAt);
  switch (run.status) {
    case 'running':
      return '自動整理を実行中です（$date 開始）';
    case 'failed':
      // 打ち切りまでに書いた移動は残る（§3.5）ので、件数があれば添える。
      final wrote = run.movedCount > 0 || run.createdFolders > 0;
      final failed = wrote
          ? '前回の自動整理（$date）は完了できませんでした（${run.movedCount}件を移動し、フォルダを${run.createdFolders}件作りました）'
          : '前回の自動整理（$date）は完了できませんでした';
      return run.hasLeftovers ? '$failed。$organizeLeftoverText' : failed;
  }
  final line = '前回の自動整理（$date）：${run.movedCount}件を移動し、フォルダを${run.createdFolders}件作りました';
  return run.hasLeftovers ? '$line。$organizeLeftoverText' : line;
}

/// 見送り・失敗・持ち越しがあったときの一文
const organizeLeftoverText = '残りは次回の整理で扱います';

/// AppBar の「フォルダに整理」。実行中は進行中の印を出し、二重に押せない。
class NotesOrganizeAction extends ConsumerStatefulWidget {
  const NotesOrganizeAction({super.key});

  @override
  ConsumerState<NotesOrganizeAction> createState() => _NotesOrganizeActionState();
}

class _NotesOrganizeActionState extends ConsumerState<NotesOrganizeAction> {
  bool _running = false;

  Future<void> _organize() async {
    setState(() => _running = true);
    OrganizeResult? result;
    String? error;
    try {
      result = await ref.read(noteServiceProvider).organizeNotes();
    } on OrganizeRunningException catch (e) {
      error = e.toString();
    } catch (_) {
      error = 'フォルダに整理できませんでした';
    }
    // NOTE: mounted is checked before anything is shown or ref is touched (review stage2-C
    // must-fix 3, re-review C3): the screen may have been left while the POST ran, and then
    // neither the result nor a 409 / network error belongs to what is on screen; a disposed
    // widget's ref also throws. Nothing is lost by skipping: both providers are autoDispose, so
    // they are read again when the list reopens.
    if (!mounted) return;
    if (error != null) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error)));
    setState(() => _running = false);
    ref.invalidate(noteOrganizeLastRunProvider);
    if (result == null) return;
    if (result.moved.isNotEmpty) ref.invalidate(noteListProvider);
    // NOTE: the sheet opens after the button is released, so it does not stay busy while the result is read.
    final shown = result;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => OrganizeResultView(result: shown),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (_running) {
      return const Padding(
        padding: EdgeInsets.symmetric(horizontal: 14),
        child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2)),
      );
    }
    return IconButton(
      icon: const Icon(Icons.drive_file_move_outline),
      tooltip: 'フォルダに整理',
      onPressed: _organize,
    );
  }
}

/// 整理の結果（見出し・移動の一覧・残りの案内）
class OrganizeResultView extends StatelessWidget {
  final OrganizeResult result;

  const OrganizeResultView({super.key, required this.result});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant);
    final aborted = result.status == 'failed';
    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: MediaQuery.of(context).size.height * 0.7),
        child: ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
          children: [
            if (aborted) ...[
              Text(
                result.stoppedByWriteFailures ? organizeAbortedText : organizeAbortedOtherText,
                style: theme.textTheme.titleMedium?.copyWith(color: theme.colorScheme.error),
              ),
              const SizedBox(height: 4),
              Text(organizeAbortedCounts(result)),
            ] else
              Text(organizeResultHeadline(result), style: theme.textTheme.titleMedium),
            if (result.moved.isNotEmpty) ...[
              const SizedBox(height: 12),
              Text('移動したノート', style: muted),
              for (final m in result.moved)
                ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  leading: const Icon(Icons.description_outlined, size: 20),
                  title: Text(m.title.isEmpty ? '(無題)' : m.title, maxLines: 1, overflow: TextOverflow.ellipsis),
                  subtitle: Text('→ ${m.folderName}'),
                ),
            ],
            if (result.hasLeftovers) ...[
              const SizedBox(height: 12),
              Text(organizeLeftoverText, style: TextStyle(color: theme.colorScheme.tertiary)),
            ],
          ],
        ),
      ),
    );
  }
}

/// 一覧の上の「前回の自動整理」。記録が無い・読めないときは何も出さない。
class NotesOrganizeLastRun extends ConsumerWidget {
  const NotesOrganizeLastRun({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final run = ref.watch(noteOrganizeLastRunProvider).valueOrNull;
    if (run == null) return const SizedBox.shrink();
    final theme = Theme.of(context);
    return Container(
      width: double.infinity,
      color: theme.colorScheme.surfaceContainerHighest,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
      child: Text(
        organizeLastRunLine(run),
        style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
      ),
    );
  }
}
