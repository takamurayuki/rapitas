# Operational facts

Facts about how rapitas runs tasks that a draft answer must not contradict.
ラピ reads this page when drafting a shadow answer. Each entry is something a
draft once got wrong by choosing the option that only looked safe.

## themeId が null のタスクは自動実行から見えない

自動実行はテーマごとにタスクを選ぶ。themeId が null のタスクはどのテーマにも属さないので、
選定の対象にならない。起票先のテーマを null にして「誤って自動実行されるのを避ける」案は、
安全になるのではなく、起票したタスクを誰も拾わなくなる。

## 懸念として起票しただけの問題は、指名しない限り着手されない

懸念バックログに入れた問題は、タスクとして指名されるまで誰も着手しない。
直すべき取りこぼしを「懸念として起票する」案にすると、直す作業は先送りになる。
規則を据え置いて取りこぼしを懸念にする案は、取りこぼしを残す選択である。

## 検証と再計画を増やす選択は周回を増やす

検証の段階や再計画の回数を増やす案は、1件の完了までの周回を増やす。
周回が増えるほど時間と費用が増え、差し戻しも増える。慎重に見えても、
増やした周回が欠陥を減らすと確かめられていなければ、安全な側の選択とは言えない。
