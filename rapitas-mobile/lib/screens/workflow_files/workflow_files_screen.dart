/// WorkflowFilesScreen
///
/// 実行フローの記録の画面（/tasks/:id/workflow-files）。上部に5種のタブを固定で置き、選択中の1種を読み取り専用で出す。
/// 状態を変える操作（計画承認・質問への回答・編集）は置かない。それは判断画面（/tasks/:id/decide）の役目。
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../models/workflow_file.dart';
import '../../providers/workflow_files_provider.dart';
import 'workflow_file_view.dart';

/// 実行フローの記録の画面
class WorkflowFilesScreen extends ConsumerStatefulWidget {
  final String taskId;

  const WorkflowFilesScreen({super.key, required this.taskId});

  @override
  ConsumerState<WorkflowFilesScreen> createState() => _WorkflowFilesScreenState();
}

class _WorkflowFilesScreenState extends ConsumerState<WorkflowFilesScreen>
    with SingleTickerProviderStateMixin {
  // NOTE: デスクトップはモードでタブを出し分ける（軽量では計画なし、Q&A は質問があるときだけ）が、
  // ここは1種ずつ読むので、開くまで有無が分からない。5タブ固定にして、開いた時点で有無を出す。
  late final TabController _tabs =
      TabController(length: WorkflowFileType.values.length, vsync: this);

  // NOTE: go_router の pageKey はパスのパターン単位なので、別タスクの同じルートへ go すると State が再利用される。
  // 新しいタスクの Provider は調査から始まるが、ref.listen は初期値を通知しないため、ここでタブを合わせ直す。
  @override
  void didUpdateWidget(WorkflowFilesScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.taskId != widget.taskId) {
      _tabs.index = ref.read(workflowFilesProvider(widget.taskId)).selected.index;
    }
  }

  @override
  void dispose() {
    _tabs.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final provider = workflowFilesProvider(widget.taskId);
    final state = ref.watch(provider);
    final controller = ref.read(provider.notifier);
    // タブの見た目は選択状態に合わせる（接続先の変更で状態が作り直され、調査へ戻ったときなど）
    ref.listen(provider.select((s) => s.selected), (_, selected) {
      if (_tabs.index != selected.index) _tabs.animateTo(selected.index);
    });

    return Scaffold(
      appBar: AppBar(
        title: const Text('実行フローの記録'),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh),
            tooltip: '更新',
            onPressed: controller.refresh,
          ),
        ],
        bottom: TabBar(
          controller: _tabs,
          // 5つ並べても 390pt 幅に収まる短い名前なので固定幅で並べる
          isScrollable: false,
          labelPadding: EdgeInsets.zero,
          onTap: (index) => controller.select(WorkflowFileType.values[index]),
          tabs: [for (final type in WorkflowFileType.values) Tab(text: type.label)],
        ),
      ),
      body: WorkflowFileView(
        // タブごとに作り直し、スクロール位置を別のタブへ持ち越さない
        key: ValueKey(state.selected),
        type: state.selected,
        load: state.current,
        onReload: controller.refresh,
      ),
    );
  }
}
