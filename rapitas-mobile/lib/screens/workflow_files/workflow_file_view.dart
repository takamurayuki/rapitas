/// WorkflowFileView
///
/// 実行フローの記録の1種ぶんの表示（本文・空・失敗・読み込み中）。取得や状態の管理はしない
/// （WorkflowFilesController が持ち、ここへは結果だけが渡る）。
library;

import 'package:flutter/material.dart';
import '../../models/workflow_file.dart';
import '../../providers/workflow_files_provider.dart';
import '../../services/workflow_file_service.dart';
import '../../utils/date_formatter.dart';
import '../../utils/workflow_file_text.dart';
import '../../widgets/markdown/task_description_markdown.dart';
import '../settings/connection_section.dart' show connectionErrorMessage;

/// 1種ぶんの表示
class WorkflowFileView extends StatelessWidget {
  final WorkflowFileType type;
  final WorkflowFileLoad load;

  /// 選択中のタブを読み直す（更新・再読み込み・再試行）
  final Future<void> Function() onReload;

  const WorkflowFileView({super.key, required this.type, required this.load, required this.onReload});

  @override
  Widget build(BuildContext context) {
    final failure = load.failure;
    final snapshot = load.snapshot;
    if (failure != null) return _failure(context, failure);
    if (snapshot == null) return const Center(child: CircularProgressIndicator());

    final content = snapshot.exists ? stripRepairFeedback(snapshot.content) : '';
    final Widget body = content.trim().isEmpty
        ? _Message(
            icon: Icons.inbox_outlined,
            title: type.emptyText,
            // NOTE: DB 障害が exists:false に化けることがある（バックエンドが例外を握りつぶす）ので、空でも読み直せるようにする
            action: OutlinedButton(onPressed: onReload, child: const Text('再読み込み')),
          )
        : exceedsMarkdownLimit(content)
            ? _PlainBody(content: content, modified: snapshot.lastModified, onRefresh: onReload)
            : _MarkdownBody(content: content, modified: snapshot.lastModified, onRefresh: onReload);

    return Column(
      children: [
        // 読み直し中は前の中身を出したまま、上に細い帯だけ出す
        SizedBox(height: 2, child: load.loading ? const LinearProgressIndicator() : null),
        Expanded(child: body),
      ],
    );
  }

  Widget _failure(BuildContext context, WorkflowFileReadFailure failure) {
    if (failure.kind == WorkflowFileFailureKind.taskNotFound) {
      // NOTE: タスク解決も DB 例外を握りつぶすため、DB 障害が 404 に化けることがある。読み直しを置く
      return _Message(
        icon: Icons.search_off,
        title: 'タスクが見つかりませんでした',
        action: OutlinedButton(onPressed: onReload, child: const Text('再読み込み')),
      );
    }
    final cause = failure.cause;
    return _Message(
      icon: Icons.error_outline,
      title: '読み込めませんでした',
      // 401 は設定画面と同じ「QR でつなぎ直す」案内、接続不可は「デスクトップに届きません」を出す
      detail: cause == null ? null : connectionErrorMessage(cause),
      error: true,
      action: FilledButton.tonal(onPressed: onReload, child: const Text('再試行')),
    );
  }
}

/// 最終更新の小さな表示
class _Modified extends StatelessWidget {
  final DateTime? modified;
  const _Modified(this.modified);

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Text(
        '最終更新 ${DateFormatter.formatDateTime(modified?.toLocal())}',
        style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
      ),
    );
  }
}

class _MarkdownBody extends StatelessWidget {
  final String content;
  final DateTime? modified;
  final Future<void> Function() onRefresh;

  const _MarkdownBody({required this.content, required this.modified, required this.onRefresh});

  @override
  Widget build(BuildContext context) {
    return RefreshIndicator(
      onRefresh: onRefresh,
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          _Modified(modified),
          // 本文はエージェントが書いたもの。画像は読み込まず代替テキストにする（表示だけで外部へ通信しない）
          TaskDescriptionMarkdown(data: content, imageBuilder: markdownImageAsAltText),
        ],
      ),
    );
  }
}

/// 上限を超える本文。等幅のプレーンテキストを片ごとに遅延描画する（全文を一度に組み立てない）
class _PlainBody extends StatelessWidget {
  final String content;
  final DateTime? modified;
  final Future<void> Function() onRefresh;

  const _PlainBody({required this.content, required this.modified, required this.onRefresh});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final chunks = chunkPlainText(content);
    final mono = theme.textTheme.bodySmall?.copyWith(fontFamily: 'monospace', height: 1.4);
    return RefreshIndicator(
      onRefresh: onRefresh,
      child: ListView.builder(
        key: const ValueKey('workflow-file-plain'),
        padding: const EdgeInsets.all(16),
        itemCount: chunks.length + 1,
        itemBuilder: (context, index) {
          if (index == 0) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _Modified(modified),
                Container(
                  width: double.infinity,
                  margin: const EdgeInsets.only(bottom: 12),
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: theme.colorScheme.surfaceContainerHigh,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    '本文が長いため（${_count(content.length)}文字）、Markdown として表示せず'
                    'そのままの文字で表示しています。全文を下へスクロールして読めます。',
                    style: theme.textTheme.bodySmall,
                  ),
                ),
              ],
            );
          }
          final chunk = chunks[index - 1];
          // 片の末尾の改行は次の片との境目になるので、空行として二重に出さない
          return Text(chunk.endsWith('\n') ? chunk.substring(0, chunk.length - 1) : chunk, style: mono);
        },
      ),
    );
  }

  static String _count(int n) =>
      n.toString().replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (_) => ',');
}

/// 空・失敗の表示（再読み込み・再試行の操作つき）
class _Message extends StatelessWidget {
  final IconData icon;
  final String title;
  final String? detail;
  final bool error;
  final Widget action;

  const _Message({
    required this.icon,
    required this.title,
    required this.action,
    this.detail,
    this.error = false,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final color = error ? theme.colorScheme.error : theme.colorScheme.onSurfaceVariant;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 48, color: color),
            const SizedBox(height: 12),
            Text(title, textAlign: TextAlign.center, style: theme.textTheme.titleSmall),
            if (detail != null) ...[
              const SizedBox(height: 6),
              Text(detail!,
                  textAlign: TextAlign.center,
                  style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
            ],
            const SizedBox(height: 16),
            action,
          ],
        ),
      ),
    );
  }
}
