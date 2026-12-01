# COMPONENT SPLITTING POLICY

## PRIME DIRECTIVE

Split by responsibility first.

- 1 component = 1 visual concern OR 1 behavioral concern
- 1 function = 1 intent
- 1 file ≤ 300 lines (hard limit: 500 lines)
- 1 test file ≤ 500 lines (see §2)

---

## 1. DECISION TREE — Should I split?

```mermaid
flowchart TD
  Q1{"Does the file exceed its limit? (300 lines; tests 500)"}
  Q1 -->|YES| SPLIT["Split immediately (Section 2)"]
  Q1 -->|NO| Q2{"Does the file have multiple responsibilities?"}
  Q2 -->|YES| RESP["Split by responsibility (Section 3)"]
  Q2 -->|NO| KEEP["Leave as-is"]
```

---

## 2. FILE SIZE LIMITS

| Range       | Action                                           |
| ----------- | ------------------------------------------------ |
| ≤ 300 lines | OK — no action required                          |
| 301–500     | Split at next edit — do not add lines without splitting |
| > 500       | Must split before any other changes              |

**Line count includes all lines** (code, comments, blank lines, imports).

### 2-1. Test files: 500 lines

Test files (`*.test.ts(x)`, `*.test-support.ts`, files under `__tests__/`) may
reach **500 lines**. Over 500, split them as in §3-5. CI
(`scripts/check-large-files.cjs`) does not measure test files; the implementer's
file-size notice (`services/workflow/workflow-file-size-context.ts`) uses 500
for them.

The number comes from this repository's own tests (measured 2026-12-01, 2,682
files):

| Measure | Value |
| --- | --- |
| Test lines per source line (1,610 pairs) | median 1.00, 75th percentile 1.34 |
| Setup before the first `describe` / `it` | median 40 lines, 90th percentile 110 |
| Lines per test case | median 18 |
| Test files over 300 / over 500 lines | 282 (10.5%) / 59 (2.2%) |

A source file at its 300-line limit, tested at the 75th-percentile ratio, needs
about 400 lines of tests, plus up to about 100 lines of setup: about 500. Below
that, splitting a test file copies its setup (40-110 lines) into every part,
and with Bun's `mock.module` each part must repeat the mocks exactly.

Data files that cannot be split by line count (for example
`rapitas-frontend/messages/fragments/*.json`, where a top-level key may not be
duplicated) are not subject to these limits. Generated files are excluded as in §6.

---

## 3. HOW TO SPLIT

### 3-1. React Components (`.tsx`)

Split into the following structure:

```
components/
└── feature-name/
    ├── index.ts              # re-exports public API
    ├── FeatureName.tsx       # main component (orchestrator)
    ├── FeatureNameHeader.tsx
    ├── FeatureNameList.tsx
    ├── FeatureNameItem.tsx
    ├── useFeatureName.ts     # custom hook (state + logic)
    ├── feature-name.types.ts # types/interfaces
    └── feature-name.utils.ts # pure helper functions
```

**Rules:**

- The main component file orchestrates child components — it should contain minimal logic.
- Extract custom hooks when state logic exceeds ~30 lines.
- Extract sub-components when JSX blocks exceed ~50 lines or are conditionally rendered.
- Use `index.ts` with re-exports to keep import paths clean.

### 3-2. Backend Routes / Routers (`.ts`)

Split into the following structure:

```
routes/
└── feature/
    ├── index.ts              # re-exports the router
    ├── feature-router.ts     # route definitions only (thin layer)
    ├── feature-handlers.ts   # request handlers
    ├── feature-service.ts    # business logic
    ├── feature-validators.ts # input validation schemas
    └── feature.types.ts      # types/interfaces
```

**Rules:**

- Route files should only define routes and delegate to handlers.
- Handlers should validate input then delegate to services.
- Services contain business logic and database queries.

### 3-3. Type Files (`.types.ts`, `types/index.ts`)

Split by domain:

```
types/
├── index.ts         # re-exports all types (backward compatibility)
├── task.types.ts
├── agent.types.ts
├── workflow.types.ts
└── ui.types.ts
```

**Rules:**

- Group types by the domain entity they describe.
- Always maintain a barrel `index.ts` that re-exports everything for backward compatibility.
- Import from specific files in new code; legacy imports from `index.ts` remain valid.

### 3-4. Utility / Helper Files

Split by concern:

```
utils/
├── index.ts           # re-exports
├── date-utils.ts
├── string-utils.ts
├── validation-utils.ts
└── api-utils.ts
```

### 3-5. Test Files (`.test.ts`, `.spec.ts`)

Split by test suite when exceeding 500 lines (§2-1). Move the shared setup into
a `*.test-support.ts` file first, so each part does not copy it:

```
__tests__/
├── feature.unit.test.ts
├── feature.integration.test.ts
└── feature.edge-cases.test.ts
```

Or by the module under test:

```
feature-handlers.test.ts
feature-service.test.ts
feature-validators.test.ts
```

---

## 4. NAMING CONVENTIONS

These match the naming table in `.claude/CLAUDE.md` §3 and the existing code
(component files are overwhelmingly PascalCase, hook files camelCase; a minority
of older kebab-case files remain — do not rename them just for style).

| Target             | Convention                   | Example                     |
| ------------------ | ---------------------------- | --------------------------- |
| Component files    | PascalCase                   | `TaskCardHeader.tsx`        |
| Hook files         | camelCase                    | `useTaskActions.ts`         |
| Type files         | kebab-case                   | `task.types.ts`             |
| Util files         | kebab-case                   | `date-utils.ts`             |
| Test files         | (source file name) + `.test` | `TaskCard.test.tsx`         |
| Directories        | kebab-case                   | `task-card/`                |
| Index/barrel files | `index.ts`                   | `index.ts`                  |

---

## 5. IMPORT RULES AFTER SPLITTING

- **New code**: Import from the specific sub-module file.
- **Existing code**: May continue importing from `index.ts` barrel files.
- **Never** create circular imports. If A imports B, B must not import A.
- After splitting, update all imports in the same commit to avoid broken intermediate states.

---

## 6. WHEN NOT TO SPLIT

- **Generated files** (e.g., Prisma client, icon registries from codegen) — these are maintained by tools.
- **Configuration files** (e.g., `next.config.ts`, `vitest.config.ts`).
- **Migration files** — never modify after creation.
- **Single-purpose utility files** under 300 lines that would produce files under 50 lines each if split.

---

## 7. SHARED COMPONENTS — REUSE, NEVER RE-IMPLEMENT

When a piece of UI already exists as a shared component, **use it**. Never
hand-roll a second copy of an interaction pattern the app already standardises —
divergent copies drift apart in behaviour, styling, and accessibility, and break
the user's muscle memory.

### 7-1. Pagination (MANDATORY)

**Any paginated list MUST use the shared `Pagination` component.**

```tsx
import Pagination from '@/components/ui/pagination/Pagination';

const [currentPage, setCurrentPage] = useState(1);
const [itemsPerPage, setItemsPerPage] = useState(10);
const totalPages = Math.max(1, Math.ceil(total / itemsPerPage));

<Pagination
  currentPage={currentPage}
  totalPages={totalPages}
  itemsPerPage={itemsPerPage}
  onPageChange={setCurrentPage}
  onItemsPerPageChange={(n) => {
    setItemsPerPage(n);
    setCurrentPage(1);
  }}
/>
```

- **Never** hand-roll prev/next buttons, page-number lists, or a custom
  items-per-page selector. If the shared component is missing a feature you
  need, extend `Pagination` itself (and update every caller) — do not fork it.
- Reference callers: `ConcernsClient`, `IdeasClient`, `HypothesesClient`,
  `KnowledgeClient`, `PullRequestsClient`, `SearchClient`, the task list. Copy their wiring.

### 7-2. The general rule

Before building any list control, modal, badge, empty-state, skeleton, or
button variant, **search `src/components/ui/` and the reference callers first**.
Reuse the shared component; only create a new one when nothing fits, and then
put it under `src/components/ui/` so the next person reuses it too.

---

## QUICK REFERENCE

```
File > 500 lines?          → Split immediately, no exceptions
File 301-500 lines?        → Split at next edit (test files: OK up to 500)
Multiple responsibilities? → Split by responsibility
Component > 50 lines JSX?  → Extract sub-component
Hook > 30 lines logic?     → Extract custom hook
Route + handler + service? → Separate files
Types from multiple domains? → Split by domain
Adding pagination?         → Use shared <Pagination> (§7) — never hand-roll
Any shared UI pattern?     → Reuse src/components/ui/; don't re-implement
```
