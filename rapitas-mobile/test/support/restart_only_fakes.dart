import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:rapitas_mobile/models/task.dart';
import 'package:rapitas_mobile/models/task_execution.dart';
import 'package:rapitas_mobile/providers/connection_provider.dart';
import 'package:rapitas_mobile/providers/service_providers.dart';
import 'package:rapitas_mobile/providers/theme_auto_run_provider.dart';
import 'package:rapitas_mobile/providers/theme_data_provider.dart';
import 'package:rapitas_mobile/screens/settings/connection_section.dart';
import 'package:rapitas_mobile/services/agent_service.dart';
import 'package:rapitas_mobile/services/deploy_service.dart';
import 'package:rapitas_mobile/services/sse_service.dart';

import 'theme_auto_run_fakes.dart';

// 設定画面の「再起動だけ」のテストと確認画像で共有するダミー。

/// POST /deploy/restart の代わり。[restartCalls] で呼ばれた回数を控える。
/// [failWith] があればその reason の DeployException で失敗させる（409・届かない の代わり）
class FakeDeployService implements DeployService {
  int restartCalls = 0;
  int deployCalls = 0;
  RestartOnlyResult result = const RestartOnlyResult(restarting: true, reason: 'restarting');
  String? failWith;

  @override
  Future<RestartOnlyResult> restartOnly() async {
    restartCalls += 1;
    final failure = failWith;
    if (failure != null) throw DeployException(failure);
    return result;
  }

  @override
  Future<DeployResult> deployNow() async {
    deployCalls += 1;
    return const DeployResult(deployed: true, reason: 'deployed');
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// GET /tasks/executing の代わり。[fail] なら取得失敗にする
class FakeExecutingAgent implements AgentService {
  List<ExecutingTask> executing;
  bool fail = false;

  FakeExecutingAgent([this.executing = const []]);

  @override
  Future<List<ExecutingTask>> getExecutingTasks() async {
    if (fail) throw const FormatException('ダミーの取得失敗');
    return executing;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _LoadedSettings extends ConnectionSettingsNotifier {
  _LoadedSettings() {
    state = const ConnectionSettings(baseUrl: 'http://192.168.0.10:3001', apiToken: 'dummy', loaded: true);
  }
}

/// ダミーの実行中タスク
List<ExecutingTask> dummyExecuting(int count) => [
      for (var i = 0; i < count; i++)
        ExecutingTask(executionId: '${90 + i}', sessionId: '9', taskId: '${812 + i}', executionStatus: 'running'),
    ];

/// 接続セクションを通信なしで出すための差し替え一式
List<Override> restartOnlyOverrides({
  required FakeDeployService deploy,
  required FakeExecutingAgent agent,
  required FakeThemeAutoRunService autoRuns,
  List<TaskTheme>? themes,
  // 呼ばれるたびに一覧を返す（取り直しの確認用）。指定すると themes より優先する
  List<TaskTheme> Function()? currentThemes,
}) =>
    [
      connectionSettingsProvider.overrideWith((ref) => _LoadedSettings()),
      sseConnectionStateProvider.overrideWith((ref) => Stream.value(SseConnectionState.connected)),
      deployServiceProvider.overrideWithValue(deploy),
      agentServiceProvider.overrideWithValue(agent),
      themeAutoRunServiceProvider.overrideWithValue(autoRuns),
      themeListProvider.overrideWith((ref) async => currentThemes?.call() ?? themes ?? dummyThemes),
    ];

/// 接続セクションだけを置いた画面
Widget connectionSectionApp({ThemeData? theme}) => MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: theme,
      home: Scaffold(
        appBar: AppBar(title: const Text('設定')),
        body: ListView(children: const [ConnectionSection()]),
      ),
    );
