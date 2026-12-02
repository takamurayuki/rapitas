# CLAUDE.md — Agent Instructions for rapitas

## PRIORITY ORDER

When rules conflict, follow this order:

1. CRITICAL CONSTRAINTS (Section 1)
2. WORKFLOW (Section 4)
3. Everything else

---

## 1. CRITICAL CONSTRAINTS

### Never do these — no exceptions

- **Never stop or kill the backend server** (bun process, port 3001).
  The agent communicates with itself via this server. Killing it terminates the agent.
  Before killing any Node.js/bun process, verify it is NOT port 3001.

- **Never run `prisma generate` or `prisma db push` manually.**
  The dev startup scripts run them automatically (`rapitas-desktop/scripts/dev.js` for the desktop/SQLite stack, `rapitas-backend/scripts/dev/prisma-sync.ts` for `bun run dev`). Running them manually requires a server restart, which severs the agent's own connection.
  If any file under `rapitas-backend/prisma/schema/` (the `prismaSchemaFolder` layout — see ADR-0006) is modified, stop and instruct the user to restart the server.

- **Never write workflow files directly** (mkdir, Write tool, etc.).
  Always use the workflow API. (See Section 4.)

- **Never run `npm install` / `bun install` / `pnpm install` (or `ci`, `--frozen-lockfile`, etc.) inside a git worktree.**
  worktree の `node_modules` はメインチェックアウトへのリンクで共有されている。install は共有依存ツリーを書き換え、メイン側と他の worktree を壊す。新規依存が必要な場合はメインチェックアウトで install してから worktree で `node scripts/setup-worktree.cjs` を再実行する。

- **git worktree に入ったら、コードを触る前に必ず `node scripts/setup-worktree.cjs` を実行する。**
  これでメインの `node_modules`・Prisma 生成物・`.env` が worktree から使えるようになる。スクリプトは冪等で `--check` モードあり。詳細ルールは `AGENTS.md` の「git worktree 運用ルール」を参照。

- **`origin/*` を含む git の ref/オブジェクトは worktree からメインチェックアウトと共有済みであり、他ブランチの調査・比較・マージ可否確認のためにメインチェックアウトへ `cd` する必要は一切ない。**
  primary へ `cd` する行為自体が `scripts/primary-guard-hook.cjs` の禁止操作（primary_mutation）に該当しうる。比較コマンドは worktree 内から `origin/<branch>` を直接指定して実行する。

- **primary や兄弟 worktree の絶対パス（`/c/Projects/<repo>/...`、`C:\Projects\<repo>\...`）を `cat` / `grep` / `ls` / `git -C` に渡さない。読み取りでも primary_mutation として拒否される。**
  cwd が既に task 専用 worktree なので、検索・参照は cwd 相対パスで行う。環境確認は `node -v` 等と参照系を `;` で連結せず、`git branch --show-current` / `git status` を cwd で個別に実行する。他ブランチの内容は `git show origin/<branch>:<path>` で読む。`cd <primary>/... 2>/dev/null; cd <worktree>` のように primary を先に試して失敗時に worktree へ落とす連鎖も、先頭の `cd` の時点で拒否される。サブディレクトリが要るなら cwd からの相対 `cd rapitas-backend` か、cwd のまま相対パスで実行する。拒否されたら回避策を探さず、cwd 相対で再実施するか報告して停止する。

---

## 2. ARCHITECTURE

| Layer    | Stack                                     | Port |
| -------- | ----------------------------------------- | ---- |
| Frontend | Next.js 16 + Tailwind CSS v4 + TypeScript | 3000 |
| Backend  | Elysia + Bun + Prisma ORM — PostgreSQL (web) / SQLite (desktop) | 3001 |
| Desktop  | Tauri 2.x                                 | —    |

Moving work between the backend and the desktop's Rust (`rapitas-desktop/src-tauri/`)?
Follow [ADR-0010](../docs/adr/0010-desktop-rust-boundary.md): only desktop-only OS /
process-lifetime concerns move to Rust, product logic stays in the backend, one owner
per responsibility, and measure before and after.

### Dev server startup

`rapitas-desktop/scripts/dev.js` (`npm run dev:tauri`, desktop / SQLite) handles on each start:

1. Pin the checkout to the primary branch (`RAPITAS_PRIMARY_BRANCH`, default `develop`)
   then fast-forward it to its upstream (`rapitas-desktop/scripts/dev-pull.cjs`; skipped with a printed reason when the tree is dirty, diverged or offline — the launch continues; off with `--no-pull` or `RAPITAS_DEV_PULL=0`; never on `--stop`)
2. Kill stale rapitas processes and free ports 3001/3000 (identity-guarded: only rapitas-owned node/bun processes are killed)
3. `bun run db:prepare:sqlite` — regenerate the SQLite init SQL and the SQLite Prisma client (skipped when the schema hash is unchanged); the backend applies the init SQL to the desktop DB on boot (`rapitas-backend/config/desktop-sqlite.ts`)
4. Start the backend (`bun run dev:stable`), wait for it to be ready, then start the frontend (`pnpm run dev`)

`bun run dev` in `rapitas-backend` (`scripts/dev.ts`, used for the web / PostgreSQL stack) instead runs `prisma db push --skip-generate` + `prisma generate` for the active provider via `scripts/dev/prisma-sync.ts` before starting the server.

---

## 3. CODE QUALITY

### Hard rules

- No `any` type in TypeScript — machine-enforced: `@typescript-eslint/no-explicit-any` is an **error** in prod code (eslint-shared.mjs; `.d.ts` and test files exempt). If unavoidable, add `// HACK(agent): reason` AND the matching `// eslint-disable-next-line @typescript-eslint/no-explicit-any` directive.
- File size limit: 300–500 lines. Split before adding to an oversized file. Test files may reach 500 lines (COMPONENT_SPLITTING_POLICY.md §2-1).
- Test coverage: new code should ship with tests. **≥ 80% is the long-term target, not an immediate gate** — coverage is raised via the staged ratchet in [ADR-0002](../docs/adr/0002-coverage-gate-staging.md); the enforced floor lives in `rapitas-frontend/vitest.config.ts`. Do not claim 80% is met today; it is not.
- All public functions require JSDoc/rustdoc. (See COMMENT_POLICY.md)
- **Adding or changing a gate, check or validator?** Read
  [docs/lessons/gates-that-do-not-measure.md](../docs/lessons/gates-that-do-not-measure.md)
  first. Nine gates in this repository have been found running, green and
  measuring nothing. Before trusting one: confirm it runs (call sites / job
  names), that it reads what ships (committed lockfile, authoritative branch),
  and **that it can fail** — break the thing it exists to catch and watch it
  go red.
- **Adding an export to a module?** Grep for `mock.module` of that module and
  mirror it. Bun replaces the whole module, so a missing export makes the
  mocking test file stop with one error and its tests vanish — watch the pass
  COUNT, not just pass/fail.

### Naming conventions

| Target                | Convention       | Example                  |
| --------------------- | ---------------- | ------------------------ |
| Classes               | PascalCase       | `AgentOrchestrator`      |
| Functions / Variables | camelCase        | `assignTask`             |
| Constants             | UPPER_SNAKE_CASE | `MAX_TOKENS`             |
| Component files       | PascalCase       | `TaskCard.tsx`           |
| Hook files            | camelCase        | `useAgentExecution.ts`   |
| Utility/service files | kebab-case       | `branch-name-generator.ts` |
| Type definition files | kebab-case       | `agent-execution-types.ts` |
| Test files            | (source file name) + `.test` | `TaskCard.test.tsx`, `useAgentExecution.test.ts`, `branch-name-generator.test.ts` |

### Documentation style

Docs must describe the current code. When you change behaviour, update the
affected docs in the same PR. Write plain prose in the doc's language
(Japanese or English):

- Headings are short noun phrases without decoration; each section opens with
  its conclusion or purpose.
- No emoji. Status is words (対応済み / 未対応 / 一部, Done / Not done); task
  lists are `- [ ]` / `- [x]`; good/bad examples are labelled Good / Bad
  (良い例 / 悪い例).
- Callouts use GitHub alerts: `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`,
  `> [!WARNING]`, `> [!CAUTION]`.
- Comparisons and options are tables, procedures are numbered lists, parallel
  items are bullets.
- Bold only key terms. No exclamation marks, closing pleasantries or repeated
  summary sections. One idea per sentence; same term for the same thing.
- Diagrams (flows, sequences, states, architecture) are ```` ```mermaid ````
  blocks; directory trees stay plain text trees.

`scripts/docs/check-docs-style.cjs` (CI step `Docs follow the style rules`)
fails on emoji and box-drawing diagrams outside `docs/archive/`; literal UI or
tool output goes in `scripts/docs/docs-style-ignore.json` with a reason.
`scripts/docs/check-docs-drift.cjs` checks paths, scripts, versions and env vars.

### Commit message format

```
<type>(<scope>): <description, ideally under 50 chars>

<body — optional>

#<issue-number>
```

Types (enforced by `commitlint.config.js` via the `.husky/commit-msg` hook): `feat` `fix` `docs` `style` `refactor` `test` `chore` `perf` `ci` `revert`.
commitlint warns when the subject exceeds 72 characters and when the scope is not in its `scope-enum`; scope must be kebab-case.
Language: English only. Use imperative mood ("Add", not "Added").

---

## 4. WORKFLOW

Before research, check the task against the knowledge-base table in AGENTS.md (「ナレッジベース」) and read any matching guide in docs/ai-kb/.

> **IMPORTANT — orchestrator-driven, single-phase execution.**
> When the workflow system / auto-run dispatches you, your task prompt names a
> **role** (researcher / planner / implementer / verifier). You execute **exactly
> that ONE phase, then stop.** The orchestrator advances the workflow between agent
> runs — **do NOT walk through the steps below yourself** (e.g. don't create
> `plan.md` when you were dispatched to implement).
>
> **The complexity-based MODE decides which phases exist:**
>
> - **lightweight** (low complexity): research → **implement** → verify. **NO plan phase.**
> - **standard / comprehensive**: research → plan → (approval) → implement → verify.
>
> So if you are the **implementer** and there is no `plan.md`, this is a lightweight
> task: **implement directly from `research.md` — do NOT create a `plan.md`.** "Step
> 2 — Plan" below applies ONLY to standard/comprehensive tasks. The step-by-step
> below documents the FULL (comprehensive) workflow; skip the steps your phase or
> mode does not include.

### Artifact storage

research.md / question.md (optional) / plan.md / verify.md are **not files on
disk** — each is one row in the `WorkflowFile` table (`taskId` + `fileType` +
`content`), written and read exclusively through the Workflow API below.
Overwriting or archiving one moves its prior content into `WorkflowFileVersion`
instead of a `_archive/<timestamp>/` folder. Never assume or construct a
filesystem path for these artifacts.

### Workflow API (use exclusively — never write files directly)

```bash
# Save a workflow file
curl -X PUT http://127.0.0.1:3001/workflow/tasks/{taskId}/files/{fileType} \
  -H 'Content-Type: application/json' \
  -d '{"content":"..."}'

# fileType: research | question | plan | verify

# Read all workflow files
curl http://127.0.0.1:3001/workflow/tasks/{taskId}/files

# Read ONE workflow file (same URL shape as the PUT above)
curl http://127.0.0.1:3001/workflow/tasks/{taskId}/files/{fileType}
# Returns 200 with {"type":"research","exists":false} when the task has no such
# artifact — a 404 here means the TASK is missing, never the artifact. Do not
# treat a failed read as proof an artifact was never written; check `exists`.

# Approve / reject plan
curl -X POST http://127.0.0.1:3001/workflow/tasks/{taskId}/approve-plan \
  -H 'Content-Type: application/json' \
  -d '{"approved": true}'

# Update status manually
curl -X PUT http://127.0.0.1:3001/workflow/tasks/{taskId}/status \
  -H 'Content-Type: application/json' \
  -d '{"status": "in_progress"}'
```

### Status transitions (automatic on file save)

The full set is `WORKFLOW_STATUSES` in `rapitas-backend/services/workflow/workflow-types.ts`:

```mermaid
stateDiagram-v2
  direction LR
  [*] --> draft
  draft --> research_done
  research_done --> plan_created
  plan_created --> plan_approved: approval
  plan_approved --> in_progress
  in_progress --> verify_done
  verify_done --> completed
```

Any status before `verify_done` (`draft` through `in_progress`) can move to
`awaiting_question` and returns to that status once the question is answered
(`ResumableWorkflowStatus` in `workflow-types.ts`).

| File saved  | Auto-transition                                                     |
| ----------- | ------------------------------------------------------------------- |
| research.md | `research_done`                                                     |
| question.md | `awaiting_question` (returns to the previous status once answered)  |
| plan.md     | `plan_created` (awaiting approval)                                  |
| verify.md   | `verify_done` (only when the verify gates pass)                     |

`completed` is NOT set by saving verify.md. It is set only after the
commit / PR pipeline finishes what the task requires
(`rapitas-backend/routes/workflow/handlers/file-save/verify-commit-pr-pipeline.ts`;
for auto-merged PRs, `rapitas-backend/services/workflow/auto-merge-watcher.ts`
on merge). See `rapitas-backend/routes/workflow/handlers/file-save/status-transition.ts`.

### Step-by-step

#### Step 1 — Research (`research.md`)

Investigate and save before writing any code:

- Dependency map: what depends on the files to be changed
- Duplicate check: does similar functionality already exist
- Breaking change risk: backward compatibility, migrations needed
- Test strategy: what must be unit/integration tested

#### Step 1.5 — Questions (`question.md`) — optional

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

#### Step 2 — Plan (`plan.md`)

> **Standard/comprehensive mode only — SKIPPED in lightweight mode.** Only run this
> step when dispatched as the `planner`. If you are the implementer (lightweight
> task, no `plan.md`), skip straight to Step 4 and implement from `research.md`.

Save a checklist-based plan. Status auto-transitions to `plan_created`.

Required sections:

- Task summary
- Implementation checklist (checkboxes, nested by component)
- Risk assessment
- Definition of done

**After saving plan.md — STOP. Do not implement until the user approves.**

#### Step 2.5 — Subtask Splitting (automatic when plan is large)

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
see "Artifact storage" above, not real paths; `subtasks/{n}/instruction.md`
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

#### Step 3 — Approval gate

Wait for the user to approve via the UI (unless auto-approve is enabled).
Status transitions: `plan_created` → `plan_approved` → `in_progress`.
Only then begin implementation.

#### Step 4 — Implementation (with safeguards)

**TDD is required for every task**, except docs-only / config-only /
dependency-bump-only changes (see `looksLikeTrivialTask` in
`automated-verifier.ts`). Write the test FIRST, confirm it fails for the
right reason (RED), then implement until it passes (GREEN) — a test added
after the fact that would pass with or without your change does not satisfy
this. Bug-fix tasks specifically must have their test reproduce the reported
defect, not just cover the touched code path.

This is enforced automatically by the verification gate, not just asked for
in prose — do not treat it as optional:

- **coverage** (hard gate): at least one changed file matches a test-file
  pattern, whenever the task requires tests (`requiresTestsForTask`).
- **red-state** (hard gate, `red-state-check.ts`): your changed test file(s),
  run with their CURRENT content against the diff's BASE commit (before your
  source changes) in a disposable worktree. If they still pass without your
  fix, the gate fails — the test isn't proving new behavior, and self-repair
  will bounce it back to you. (This check fails OPEN on any infrastructure
  error — a transient git/worktree problem never blocks a legitimately good
  change; only a confirmed "passed without the fix" is a real failure.)

The implementer prompt already carries this protocol
(`workflow-implementer-context.ts`'s `buildTddProtocolSection`) — follow the
instructions it gives you rather than re-deriving this from scratch.

**Stop and report immediately if any of the following occur:**

- A **protected** file not listed in plan.md needs to be changed — `services/agents/verification/`, `services/workflow/{completion-gate,phase-output-validator,verify-self-repair,phase-critic}*`, `.github/workflows/`, `.husky/`, `scripts/{pre-commit-check,auto-fix-commit,primary-guard-hook}*`. Touching these outside the plan is a HARD gate failure (anti-tampering tripwire).
  For any **other** file outside plan.md: do not stop. The plan-scope check is ADVISORY (demoted in task 298) — make the change, and record the file and the reason in verify.md's changed-files table.
- A test fails and self-correction has failed 3 times
- A new design decision is required mid-implementation

Commit in logical units. Run tests after each unit.

#### Step 5 — Verification (`verify.md`)

Save after implementation is complete. Required sections:

- Changed files table: File | Kind (new/modified) | What changed & why, one line (no line counts / diff deltas)
- Test results (unit / integration / E2E pass/fail counts)
- Plan checklist completion status and percentage
- Unresolved concerns (or "None")
- Performance impact

#### Step 6 — Commit, push, PR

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

`Closes #<issue>` closes the issue as soon as the PR merges (see §5). Write it
only when this PR finishes the issue; for partial work write `Refs #<issue>`.

Report the PR URL to the user.

If verify.md has failures or unresolved concerns — do NOT commit/push/PR. Report to user.

---

## 5. GITHUB

- Remote: `https://github.com/takamurayuki`
- Use `gh` CLI for all GitHub operations.
- Branch naming (human-created branches): `feature/<issue-number>-short-description` or `bugfix/<issue-number>-short-description` (`docs/`, `chore/` etc. are also used).
  Branches created by the agent system are generated by `rapitas-backend/utils/common/branch-name-generator.ts`:
  `<feature|bugfix|chore>/t<taskId>-<english-slug>` (≤ 50 chars, task id, not issue number).
- `main` must always be deployable. Never push directly to `main`.
- PR must always be linked to an Issue:
  - `Closes #<issue>` (also `Fixes` / `Resolves`) — **only when the PR finishes the issue.**
    The `close-linked-issues` workflow closes it the moment the PR merges into `develop`.
  - `Refs #<issue>` — partial work, one step of several, or a follow-up. The issue stays open.
  - NOTE: GitHub itself acts on closing keywords only for merges into the default branch
    (`main`), so before that workflow existed every fixed issue stayed open (131 of 150 on
    2026-11-02, #1365). Three of the four still-unfinished ones would have been closed early,
    because a partial PR had written `Closes`. If an issue was closed too early, reopen it; the
    daily sweep leaves reopened issues alone.
- Base branch for PRs: `develop` (`main` is the release line; there is no `master`).

---

## 6. SECURITY

- Never commit secrets (API keys, passwords, tokens). Use environment variables.
- Never include secrets in log output or comments.
- Run `npm audit` / `bun audit` when adding new dependencies.

## 7. Comment Policy

@COMMENT_POLICY.md

## 8. Component Splitting Policy

Read `.claude/COMPONENT_SPLITTING_POLICY.md` when splitting an oversized file, or when adding a paginated list (the shared `Pagination` is mandatory). It is not imported on every turn.

## 9. Folder Organization Policy

Read `.claude/FOLDER_ORGANIZATION_POLICY.md` when adding files to a directory or reorganizing folders (more than 10 files at one level means split). It is not imported on every turn.

## 10. Icon Consistency Policy

Read `.claude/ICON_POLICY.md` when adding or changing a lucide icon in a .tsx (one meaning, one glyph; `local/no-icon-collision` also lints it). It is not imported on every turn.
