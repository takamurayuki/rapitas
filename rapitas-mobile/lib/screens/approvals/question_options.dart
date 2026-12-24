import '../../models/task_execution.dart';

// 質問カードに出す選択肢の決め方（nav84）。Flutter に依存しない純粋な関数だけを置く。
//
// NOTE: デスクトップの resolveQuestionOptions
// （rapitas-frontend/src/components/workflow/workflow-question-utils.ts）の移植。
// 規則を変えるときはデスクトップと揃えること。

/// 選択肢を出さなかった質問に代わりに出す既定の選択肢（デスクトップの common.yes / common.no）。
const defaultQuestionOptions = [QuestionOption(label: 'はい'), QuestionOption(label: 'いいえ')];

/// 選択肢の上に出す案内（デスクトップの workflow.questionPanel.chooseAnswer と同じ文言）。
const chooseAnswerNote = '回答を選んでください（下の入力欄で自由記述も可）';

/// 既定の選択肢を出したときの注記（デスクトップの workflow.questionPanel.defaultOptionsNote と同じ文言）。
const defaultOptionsNote = '※ 選択肢が提示されなかったため既定の選択肢を表示しています。下の入力欄で自由に回答することもできます。';

/// 表示する選択肢と、それが既定の選択肢かどうか。
class ResolvedQuestionOptions {
  final List<QuestionOption> options;

  /// エージェントの選択肢が無く、[defaultQuestionOptions] を出しているとき true。
  final bool isDefault;

  const ResolvedQuestionOptions(this.options, {required this.isDefault});
}

/// 質問カードに出す選択肢を決める。
///
/// エージェントの選択肢があれば label の前後の空白を取り、空になったものを落として使う。
/// 1つも残らなければ既定の「はい」「いいえ」を出す（自由記述はどちらでも使える）。
///
/// @param agentOptions - エージェントが示した選択肢（無ければ null）
/// @returns 表示する選択肢と既定かどうか
ResolvedQuestionOptions resolveQuestionOptions(List<QuestionOption>? agentOptions) {
  final cleaned = [
    for (final option in agentOptions ?? const <QuestionOption>[])
      if (option.label.trim().isNotEmpty) QuestionOption(label: option.label.trim(), description: option.description),
  ];
  if (cleaned.isNotEmpty) return ResolvedQuestionOptions(cleaned, isDefault: false);
  return const ResolvedQuestionOptions(defaultQuestionOptions, isDefault: true);
}
