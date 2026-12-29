import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../models/task_execution.dart';
import '../../providers/service_providers.dart';
import '../../utils/date_formatter.dart';
import 'question_options.dart';

// 入力待ちの実行1件のカード。質問文（無ければ「入力待ちです」）と回答欄。
// 送信は POST /tasks/:id/agent-respond。成功したら一覧から外し、
// 失敗したら入力を残したままカード内にエラーを出す（成功と見せかけない）。
//
// 質問文がある待ちには選択肢ボタンを出す（nav84。デスクトップの WorkflowQuestionPanel と同じ挙動）。
// 単一選択で、送るのは「自由記述（trim）があればそれ、無ければ選択中の選択肢」。
// NOTE: multiSelect の質問も単一選択で扱う。デスクトップのライブ質問 UI
// （WorkflowQuestionPanel・AgentQuestionCard）がどちらも複数選択を実装していないため揃えている。

class QuestionCard extends ConsumerStatefulWidget {
  final ExecutingTask task;
  final String taskTitle;

  /// 回答の送信に成功したときに呼ぶ。一覧から外す処理は画面側が持つ
  /// （このカードは成功の時点で破棄されていることがあるため）。
  final void Function(ExecutingTask task) onAnswered;

  const QuestionCard({super.key, required this.task, required this.taskTitle, required this.onAnswered});

  @override
  ConsumerState<QuestionCard> createState() => _QuestionCardState();
}

class _QuestionCardState extends ConsumerState<QuestionCard> {
  final _controller = TextEditingController();
  bool _sending = false;
  String? _error;

  /// 選択中の選択肢の label。自由記述が入っている間も保持し、表示と送信では自由記述を優先する。
  String? _selected;

  @override
  void initState() {
    super.initState();
    _controller.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  String get _freeText => _controller.text.trim();

  /// 送る回答。デスクトップと同じく自由記述が優先。
  String get _answer => _freeText.isNotEmpty ? _freeText : (_selected ?? '');

  bool get _canSend => !_sending && _answer.isNotEmpty;

  void _choose(String label) {
    setState(() => _selected = label);
    _controller.clear();
  }

  Future<void> _send() async {
    // ボタンが無効になるのは再描画の後なので、それまでに続けて呼ばれても二重に送らない
    if (!_canSend) return;
    // 送信の完了前にカードが破棄されうる（スクロール・画面遷移・成功で一覧から外れる）ので、
    // await の後に使うものはここで押さえ、await の後は ref と widget に触れない
    final task = widget.task;
    final title = widget.taskTitle;
    final onAnswered = widget.onAnswered;
    final service = ref.read(agentServiceProvider);
    final messenger = ScaffoldMessenger.of(context);
    final answer = _answer;
    setState(() {
      _sending = true;
      _error = null;
    });
    try {
      await service.respondToAgent(task.taskId, answer);
    } catch (e) {
      if (mounted) {
        setState(() {
          _sending = false;
          _error = '送信に失敗しました: $e';
        });
      }
      return;
    }
    onAnswered(task);
    messenger.showSnackBar(SnackBar(content: Text('「$title」に回答を送りました')));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final task = widget.task;
    final id = task.executionId;
    final since = task.startedAt ?? task.sessionStartedAt;
    final muted = theme.textTheme.bodySmall?.copyWith(color: scheme.onSurface.withValues(alpha: 0.6));
    // 質問文の無い待ち（タイムアウト由来など）は何を選ぶのか分からないので、選択肢を出さない
    final resolved = task.question != null ? resolveQuestionOptions(task.questionDetails?.options) : null;

    return Card(
      key: ValueKey('question-card-$id'),
      // 承認カードと見分けるため、地の色・枠・左上のアイコンで「質問」を示す
      color: scheme.tertiaryContainer.withValues(alpha: 0.35),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: scheme.tertiary.withValues(alpha: 0.6)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.question_answer_outlined, size: 18, color: scheme.tertiary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    widget.taskTitle,
                    style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            if (task.question != null)
              Text(task.question!, style: theme.textTheme.bodyMedium)
            else
              Text('入力待ちです', style: theme.textTheme.bodyMedium?.copyWith(color: scheme.onSurface.withValues(alpha: 0.7))),
            if (since != null) ...[
              const SizedBox(height: 6),
              Text('実行開始 ${DateFormatter.formatRelative(since)}', style: muted),
            ],
            if (resolved != null) ...[
              const SizedBox(height: 12),
              Text(chooseAnswerNote, style: muted),
              const SizedBox(height: 6),
              for (var i = 0; i < resolved.options.length; i++)
                _OptionButton(
                  key: ValueKey('question-option-$id-$i'),
                  option: resolved.options[i],
                  selected: _selected == resolved.options[i].label && _freeText.isEmpty,
                  onTap: _sending ? null : () => _choose(resolved.options[i].label),
                ),
              if (resolved.isDefault) ...[
                const SizedBox(height: 2),
                Text(defaultOptionsNote, style: muted),
              ],
            ],
            const SizedBox(height: 12),
            TextField(
              key: ValueKey('question-input-$id'),
              controller: _controller,
              enabled: !_sending,
              minLines: 1,
              maxLines: 5,
              textInputAction: TextInputAction.newline,
              decoration: InputDecoration(
                hintText: task.question != null ? '回答を入力' : '指示や回答を入力',
                border: const OutlineInputBorder(),
                isDense: true,
                errorText: _error,
                errorMaxLines: 3,
              ),
            ),
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerRight,
              child: FilledButton.icon(
                key: ValueKey('question-send-$id'),
                onPressed: _canSend ? _send : null,
                icon: _sending
                    ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                    : const Icon(Icons.send, size: 18),
                label: const Text('送信'),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 選択肢1つのボタン。選択中は枠と地の色で示し、説明があれば label の下に小さく出す。
class _OptionButton extends StatelessWidget {
  final QuestionOption option;
  final bool selected;
  final VoidCallback? onTap;

  const _OptionButton({super.key, required this.option, required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      // NOTE: excludeSemantics で子の InkWell の tap アクションが消えるので、スクリーンリーダー用の
      // onTap はここに持たせる。指のタップは InkWell、読み上げのダブルタップはこの onTap だけが
      // 受けるので二重には発火しない。送信中（onTap が null）は tap アクション自体を出さない。
      child: Semantics(
        button: true,
        selected: selected,
        enabled: onTap != null,
        onTap: onTap,
        excludeSemantics: true,
        label: option.description == null ? option.label : '${option.label}、${option.description}',
        child: Material(
          color: selected ? scheme.primaryContainer : scheme.surface,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(8),
            side: BorderSide(color: selected ? scheme.primary : scheme.outlineVariant, width: selected ? 2 : 1),
          ),
          child: InkWell(
            borderRadius: BorderRadius.circular(8),
            onTap: onTap,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              child: Row(
                children: [
                  Icon(
                    selected ? Icons.radio_button_checked : Icons.radio_button_unchecked,
                    size: 18,
                    color: selected ? scheme.primary : scheme.onSurface.withValues(alpha: 0.5),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(option.label, style: theme.textTheme.bodyMedium),
                        if (option.description != null)
                          Text(
                            option.description!,
                            style: theme.textTheme.bodySmall?.copyWith(color: scheme.onSurface.withValues(alpha: 0.6)),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
