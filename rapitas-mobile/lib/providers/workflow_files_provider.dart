/// WorkflowFilesProvider
///
/// 実行フローの記録の画面の取得状態（タスク ID ごとに、種別ごとの読み込み結果と選択中のタブ）。
/// 自動更新（ポーリング・SSE）はしない。読み直すのはタブを開いたときと更新の操作のときだけ。
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../models/workflow_file.dart';
import '../services/workflow_file_service.dart';
import 'service_providers.dart';

/// 実行フローの記録の読み取り
final workflowFileServiceProvider = Provider<WorkflowFileService>((ref) {
  return WorkflowFileService(ref.watch(apiClientProvider));
});

/// 1種の読み込み結果
class WorkflowFileLoad {
  /// 読み込み中か
  final bool loading;

  /// 最後に読めた中身。読み直し中は前の中身を残し、失敗したら消す
  final WorkflowFileSnapshot? snapshot;

  /// 最後の読み込みの失敗
  final WorkflowFileReadFailure? failure;

  const WorkflowFileLoad({this.loading = false, this.snapshot, this.failure});

  /// まだ一度も読んでいない
  static const idle = WorkflowFileLoad();
}

/// 画面の状態
class WorkflowFilesState {
  /// 選択中のタブ
  final WorkflowFileType selected;

  /// 種別ごとの読み込み結果
  final Map<WorkflowFileType, WorkflowFileLoad> loads;

  const WorkflowFilesState({required this.selected, this.loads = const {}});

  /// [type] の読み込み結果
  WorkflowFileLoad loadOf(WorkflowFileType type) => loads[type] ?? WorkflowFileLoad.idle;

  /// 選択中のタブの読み込み結果
  WorkflowFileLoad get current => loadOf(selected);
}

/// 取得状態の管理。開いた時点で初期タブ（調査）を読む。
///
/// 応答は要求した種別の枠にだけ書き、同じ種別でもより新しい要求があれば捨てる。
/// これで、タブを素早く切り替えたときの古い応答が別のタブの表示や新しい応答を上書きしない。
class WorkflowFilesController extends StateNotifier<WorkflowFilesState> {
  final WorkflowFileService _service;

  /// このコントローラが扱うタスク
  final String taskId;

  final Map<WorkflowFileType, int> _generations = {};

  WorkflowFilesController(this._service, this.taskId)
      : super(const WorkflowFilesState(selected: WorkflowFileType.research)) {
    _load(WorkflowFileType.research);
  }

  /// タブを開く（開くたびにそのタブを読み直す）。選択中のタブなら何もしない
  ///
  /// @param type - 開くタブ / 開く種別
  void select(WorkflowFileType type) {
    if (type == state.selected) return;
    state = WorkflowFilesState(selected: type, loads: state.loads);
    _load(type);
  }

  /// 選択中のタブだけを読み直す
  ///
  /// @returns 読み終わり（成否を問わない） / 読み直しの完了
  Future<void> refresh() => _load(state.selected);

  Future<void> _load(WorkflowFileType type) async {
    final generation = (_generations[type] ?? 0) + 1;
    _generations[type] = generation;
    _put(type, WorkflowFileLoad(loading: true, snapshot: state.loadOf(type).snapshot));

    WorkflowFileLoad result;
    try {
      result = WorkflowFileLoad(snapshot: await _service.read(taskId, type));
    } on WorkflowFileReadFailure catch (failure) {
      result = WorkflowFileLoad(failure: failure);
    } catch (e) {
      result = WorkflowFileLoad(
          failure: WorkflowFileReadFailure(WorkflowFileFailureKind.other, cause: e));
    }
    if (!mounted || _generations[type] != generation) return;
    _put(type, result);
  }

  void _put(WorkflowFileType type, WorkflowFileLoad load) {
    state = WorkflowFilesState(selected: state.selected, loads: {...state.loads, type: load});
  }
}

/// タスク ID ごとの取得状態。画面を閉じると捨てる（開き直すと読み直す）
final workflowFilesProvider = StateNotifierProvider.autoDispose
    .family<WorkflowFilesController, WorkflowFilesState, String>((ref, taskId) {
  return WorkflowFilesController(ref.watch(workflowFileServiceProvider), taskId);
});
