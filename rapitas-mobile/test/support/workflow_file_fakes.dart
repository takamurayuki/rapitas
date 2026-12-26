/// 実行フローの記録の画面・状態テスト用の偽物（応答を手で返せる読み取りサービス）。
library;

import 'dart:async';

import 'package:dio/dio.dart';
import 'package:rapitas_mobile/models/workflow_file.dart';
import 'package:rapitas_mobile/services/api_client.dart';
import 'package:rapitas_mobile/services/workflow_file_service.dart';

/// 要求ごとに Completer を作り、テストが好きな順で応答・失敗させられる読み取りサービス
class ControlledWorkflowFileService implements WorkflowFileService {
  final List<({String taskId, WorkflowFileType type, Completer<WorkflowFileSnapshot> done})> calls =
      [];

  @override
  Future<WorkflowFileSnapshot> read(String taskId, WorkflowFileType type) {
    final done = Completer<WorkflowFileSnapshot>();
    calls.add((taskId: taskId, type: type, done: done));
    return done.future;
  }

  /// [type] の最後の要求
  Completer<WorkflowFileSnapshot> last(WorkflowFileType type) =>
      calls.lastWhere((c) => c.type == type).done;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// 種別ごとに決まった応答（本文・失敗）をすぐ返す読み取りサービス
class StubWorkflowFileService implements WorkflowFileService {
  final Map<WorkflowFileType, Object> replies;
  final List<WorkflowFileType> reads = [];

  /// [replies] の値は [WorkflowFileSnapshot] か、投げる例外
  StubWorkflowFileService(this.replies);

  @override
  Future<WorkflowFileSnapshot> read(String taskId, WorkflowFileType type) async {
    reads.add(type);
    final reply = replies[type] ?? const WorkflowFileSnapshot.missing();
    if (reply is WorkflowFileSnapshot) return reply;
    throw reply;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// GET に決まった応答（状態コード・本文）か Dio の失敗を返す ApiClient
class FakeReadClient implements ApiClient {
  final Object? Function(String path) reply;
  final List<String> paths = [];

  FakeReadClient(this.reply);

  @override
  Future<Response<T>> get<T>(String path,
      {Map<String, dynamic>? queryParameters, Duration? receiveTimeout}) async {
    paths.add(path);
    final r = reply(path);
    if (r is DioException) throw r;
    return Response<T>(data: r as T?, statusCode: 200, requestOptions: RequestOptions(path: path));
  }

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw StateError('この画面は読むだけ: ${invocation.memberName}');
}

/// [status] の HTTP 失敗
DioException httpError(int status, {Object? body}) {
  final options = RequestOptions(path: '/x');
  return DioException.badResponse(
    statusCode: status,
    requestOptions: options,
    response: Response(requestOptions: options, statusCode: status, data: body),
  );
}

/// 接続できない失敗
DioException connectionError() => DioException.connectionError(
      requestOptions: RequestOptions(path: '/x'),
      reason: 'ダミーの接続失敗',
    );
