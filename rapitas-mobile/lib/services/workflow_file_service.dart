/// WorkflowFileService
///
/// 実行フローの記録（ワークフロー成果物）を1種ずつ読む。読むだけで、保存や状態の変更はしない。
/// 判断画面の DecisionService.readWorkflowFile は判断画面用にそのまま残している
/// （あちらは「本文か null」だけを返し、exists・更新日時・失敗の種類を区別しない）。
library;

import 'package:dio/dio.dart';
import '../models/workflow_file.dart';
import 'api_client.dart';

/// 読み取りの失敗の種類
enum WorkflowFileFailureKind {
  /// 404。タスクが無い
  taskNotFound,

  /// 401 / 403。接続が解除されたか、トークンが違う
  unauthorized,

  /// 接続できない・そのほかの HTTP エラー・応答の形の崩れ
  other,
}

/// 読み取りに失敗した（空や成功とは区別して画面に出す）
class WorkflowFileReadFailure implements Exception {
  final WorkflowFileFailureKind kind;

  /// 元の例外（DioException など）。画面が接続エラーの文言を選ぶのに使う
  final Object? cause;

  const WorkflowFileReadFailure(this.kind, {this.cause});

  @override
  String toString() => 'WorkflowFileReadFailure($kind)';
}

/// 実行フローの記録の読み取り
class WorkflowFileService {
  final ApiClient _client;

  WorkflowFileService(this._client);

  /// [taskId] の [type] の記録を読む（GET /workflow/tasks/:taskId/files/:fileType）。
  ///
  /// NOTE: バックエンドは DB 例外を握りつぶすため、DB 障害が exists:false や 404 に化けることがある。
  /// ここでは区別できないので、画面側が空表示・404 表示にも再読み込みを置く。
  ///
  /// @param taskId - タスク ID / タスクの ID
  /// @param type - 記録の種別 / 読む種別
  /// @returns 記録の中身（無ければ exists:false） / 記録の中身
  /// @throws {WorkflowFileReadFailure} 404・401・接続不可・応答の形の崩れ / 読めなかったとき
  Future<WorkflowFileSnapshot> read(String taskId, WorkflowFileType type) async {
    final Response<dynamic> response;
    try {
      response = await _client.get('/workflow/tasks/$taskId/files/${type.apiName}');
    } on DioException catch (e) {
      throw WorkflowFileReadFailure(_kindOf(e), cause: e);
    }
    final snapshot = WorkflowFileSnapshot.tryParse(response.data);
    if (snapshot == null) throw const WorkflowFileReadFailure(WorkflowFileFailureKind.other);
    return snapshot;
  }

  static WorkflowFileFailureKind _kindOf(DioException e) => switch (e.response?.statusCode) {
        404 => WorkflowFileFailureKind.taskNotFound,
        401 || 403 => WorkflowFileFailureKind.unauthorized,
        _ => WorkflowFileFailureKind.other,
      };
}
