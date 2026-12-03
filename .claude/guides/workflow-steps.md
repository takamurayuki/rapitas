# Workflow step details

This file is part of `.claude/CLAUDE.md` §4 and has the same priority as that section. Read only the section that matches your current work.

## Step 1 — Research (`research.md`)

Investigate and save before writing any code:

- Dependency map: what depends on the files to be changed
- Duplicate check: does similar functionality already exist
- Breaking change risk: backward compatibility, migrations needed
- Test strategy: what must be unit/integration tested

## Step 1.5 — Questions (`question.md`) — optional

If the spec is unclear, save `question.md` and ask via AskUserQuestion.
Resume only after the user answers.

**Question format rules (MANDATORY):**

- **Always provide multiple-choice options** (2-4 choices) in AskUserQuestion.
- Use the `options` array in the tool input, not plain text options.
- Free-text input is ONLY for truly open-ended inputs (API keys, custom file paths, etc.).
- For yes/no decisions: `options: ["はい", "いいえ"]`
- For scope decisions: `options: ["A: 最小限の変更", "B: 標準的なリファクタリング", "C: 包括的な再設計"]`
- For approach decisions: `options: ["方法A: (具体的な説明)", "方法B: (具体的な説明)"]`
- When multiple independent questions exist, ask them as separate AskUserQuestion calls with individual option sets.
- When saving the machine-readable `json:options` block in question.md (see the Workflow API's question-format guidance), each question MUST also set `recommended` (the `key` of the option you would pick) and `recommendedReason` (1-2 sentences citing a plan.md section, a measurement, or a test result — not a generic claim). If you cannot judge, do not omit these fields — set `freeTextRequired: true` and state why in `freeTextReason` instead.

## Step 2 — Plan (`plan.md`)


Save a checklist-based plan. Status auto-transitions to `plan_created`.

Required sections:

- Task summary
- Implementation checklist (checkboxes, nested by component)
- Risk assessment
- Definition of done

**After saving plan.md — STOP. Do not implement until the user approves.**

## Step 2.5 — Subtask Splitting (automatic when plan is large)

> **この手順は `RAPITAS_ENABLE_SUBTASK_SPLIT` が有効な場合のみ適用されます。無効時（既定）は分割せず、単一タスクとして計画してください。**

When the plan meets **any** of the following thresholds, split into subtasks:

| Condition | Threshold |
|-----------|-----------|
| Changed files in plan | ≥ 8 files |
| Estimated total lines changed | ≥ 500 lines |
| Checklist items in plan | ≥ 10 items |
| Plan has independent feature groups | ≥ 3 groups |

**Splitting rules:**

1. Each subtask MUST be independently executable and testable.
2. Each subtask should target **3-5 files max** or **one logical unit of change**.
3. Order subtasks by dependency: foundational changes first, dependent changes later.
4. Mark dependency between subtasks explicitly (e.g., "depends on subtask 01").
5. Subtasks that share no files can be marked as parallelizable.

**Subtask registration:**

```bash
# Register subtasks via API (parent taskId = current task)
curl -X POST http://127.0.0.1:3001/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"<subtask title>","parentId":<parentTaskId>,"description":"<scope>"}'
```

**Subtask layout** (research.md/plan.md/verify.md are `WorkflowFile` DB rows —
see "Artifact storage" in CLAUDE.md §4, not real paths; `subtasks/{n}/instruction.md`
below is illustrative of the per-subtask instruction content, not a literal
directory):

```
[parent task]
├── research.md               (DB)
├── plan.md                   (DB)
├── subtask 1 → instruction.md   # Execution instruction for agent
├── subtask 2 → instruction.md
├── ...
└── verify.md                 (DB) — final integration verification (covers ALL subtasks)
```

**instruction.md format (for each subtask):**

```markdown
# Subtask: <title>

## Context
- Summary of research findings relevant to this subtask
- Files changed by previous subtasks (if dependent)

## Scope
- Target files: (list)
- Do NOT modify: (list — other subtasks' scope)

## Instructions
1. (specific steps)

## Constraints
- (constraints from parent plan)

## Acceptance Criteria
- [ ] (measurable criteria)
```

**Execution flow:**

1. After plan approval, execute subtasks in dependency order.
2. Parallelizable subtasks run concurrently.
3. After ALL subtasks complete, create the parent task's `verify.md` covering all subtasks.
4. verify.md should include per-subtask results as sections (not separate files).
5. If a subtask fails after 3 retries, check dependency level:
   - High dependency: pause subsequent dependent subtasks, report to user.
   - Low dependency: continue with remaining subtasks, flag the failure in verify.md.

## Step 5 — Verification (`verify.md`)

Save after implementation is complete. Required sections:

- Changed files table: File | Kind (new/modified) | What changed & why, one line (no line counts / diff deltas)
- Test results (unit / integration / E2E pass/fail counts)
- Plan checklist completion status and percentage
- Unresolved concerns (or "None")
- Performance impact

## Step 6 — Commit, push, PR

Execute only if verify.md shows:

- All tests pass
- No unresolved concerns

```bash
git add .
git commit -m "<type>(<scope>): <description>\n\n#<issue>"
git push -u origin <branch>
gh pr create \
  --title "[#<issue>] <description>" \
  --body "## Summary\n...\n\nCloses #<issue>\n\n## Test steps\n..." \
  --base develop
```

`Closes #<issue>` closes the issue as soon as the PR merges (see CLAUDE.md §5). Write it
only when this PR finishes the issue; for partial work write `Refs #<issue>`.

Report the PR URL to the user.

If verify.md has failures or unresolved concerns — do NOT commit/push/PR. Report to user.
