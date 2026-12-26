/// TaskWorkflowFilesEntry
///
/// タスク詳細の「実行フローの記録」への入口。記録そのものの取得や表示はしない（開いた先の画面が読む）。
library;

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

/// 実行フローの記録の画面（/tasks/:id/workflow-files）への入口。
///
/// NOTE: 出すのは workflowStatus が null でないときだけ。記録の有無は開いて読むまで分からないので
/// 判定に使えない。workflowStatus が null なのに記録だけ残る旧データでは入口が出ない（既知の制約）。
/// 常に出すと、ワークフローと関係ないタスクにまで入口が増えるため採らない。
class TaskWorkflowFilesEntry extends StatelessWidget {
  final String taskId;
  final String? workflowStatus;

  const TaskWorkflowFilesEntry({super.key, required this.taskId, required this.workflowStatus});

  @override
  Widget build(BuildContext context) {
    if (workflowStatus == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: OutlinedButton.icon(
        key: const ValueKey('task-detail-workflow-files'),
        icon: const Icon(Icons.article_outlined),
        label: const Text('実行フローの記録'),
        onPressed: () => context.push('/tasks/$taskId/workflow-files'),
      ),
    );
  }
}
