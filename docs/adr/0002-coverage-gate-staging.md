# 0002. Stepwise coverage gate instead of a single 80% target

- Status: accepted
- Date: 2026-04-08
- Deciders: @takamurayuki

## Context

`CLAUDE.md` §3 specifies a hard target of **≥ 80% test coverage for all new
code**. This is a reasonable long-term goal, but the actual repository state
on 2026-04-08 is:

- **150 test files** across `~1,281` source files (≈ 12% file-level density)
- The frontend CI gate in `.github/workflows/test-lint.yml` was set to
  `lines < 10` — effectively a no-op
- The backend CI runs `bun test` but **does not measure coverage at all**

Setting the gate to 80% immediately would produce a permanently red `develop`
branch. Setting it to 0 (or 10) communicates that the target is aspirational
only. Neither is useful.

A stepwise ratchet — raising the threshold over time as new code lands with
tests — gives the team a credible path from current state to the
CLAUDE.md target without blocking shipping.

## Decision

Adopt a **two-axis stepwise gate**:

### Axis 1 — Frontend line coverage (already gated)

Raise the `THRESHOLD` constant in `test-lint.yml` on the following schedule.
Each step requires the previous one to have been green for at least two weeks
on `develop`.

| Step | Threshold | Earliest date |
|---|---|---|
| 0 (current) | 15% | 2026-04-08 |
| 1 | 30% | 2026-04-22 |
| 2 | 50% | 2026-05-20 |
| 3 | 70% | 2026-07-01 |
| 4 (CLAUDE.md target) | 80% | 2026-08-15 |

If a step fails because real coverage dropped (rather than the ratchet being
too aggressive), the response is to **add tests for the affected module**, not
to lower the threshold.

### Axis 2 — Backend line coverage (not yet gated)

1. **Phase A** (within 2 weeks of this ADR): Add a CI step that runs
   `bun test --coverage` and **prints** the result without gating.
2. **Phase B** (after observing Phase A for 2 weeks): Introduce a hard gate
   starting at **the observed value rounded down to the nearest 5%**.
3. **Phase C** (ongoing): Follow the same ratchet schedule as the frontend,
   shifted by the start date.

### Branches and modules

The gate applies to **the whole codebase**, not per-module. Module-level
gates are tempting but produce brittle CI; instead, prioritize testing in
order of business risk:

1. `services/task/`, `routes/tasks/`
2. `services/workflow/`
3. `services/agents/` (especially the orchestrator)
4. `lib/` and `utils/` (pure functions are cheapest to test)
5. UI components (last — highest churn, lowest stability)

## Alternatives considered

### A. Hard 80% gate from day one

- Pros: Matches CLAUDE.md verbatim. No ambiguity.
- Cons: Permanent red CI. Encourages disabling tests or marking files as
  excluded just to get a PR through.
- Verdict: Rejected.

### B. Per-module gates with file-level allowlists

- Pros: Targets the gate at the modules that matter most.
- Cons: Allowlist files become a bottleneck and rot quickly. Coverage tools
  vary in how they support per-file thresholds.
- Verdict: Rejected — added complexity not worth the targeting precision.

### C. Coverage-as-a-comment-only (no gate)

- Pros: Zero false positives.
- Cons: No forcing function. Coverage will not improve on its own.
- Verdict: Rejected — the whole point is to ratchet upward.

## Consequences

### Positive

- Clear, dated commitments make the ratchet auditable.
- New code naturally needs tests once existing coverage is close to the
  threshold.
- Backend coverage becomes visible (currently invisible).

### Negative

- Two-week observation periods slow down the ramp.
- Backend "Phase A" requires CI changes that aren't done yet.
- The schedule is calendar-driven; if the team is small, it may need to slip.

### Neutral

- The CLAUDE.md target (80%) does not change — only the path to it.

## Follow-ups

- [ ] 2026-04-22: Raise frontend threshold to 30 (`test-lint.yml` line ~120)
- [ ] 2026-04-22: Land backend coverage Phase A (print-only)
- [ ] 2026-05-06: Land backend coverage Phase B (gated at observed value)
- [ ] 2026-05-20: Raise frontend threshold to 50
- [ ] 2026-07-01: Raise frontend threshold to 70
- [ ] 2026-08-15: Raise frontend threshold to 80 — close out this ADR
- [ ] If any step needs to slip, append a **revision note** to this ADR
      (do not silently change the dates)

## Revision note — 2026-07-03 (schedule slipped; gate was fiction)

Honest status update, recorded rather than silently editing the dates above.

**What actually happened:** the ratchet did not advance. As of 2026-07-03:

- Measured frontend coverage is **≈ 11.7% lines** (11.57% statements, 10.57%
  functions, 9.63% branches) across 84 test files / 989 source files.
- `vitest.config.ts` carried thresholds of **30/25/28/30**, but
  `test-lint.yml` runs `vitest run` **without `--coverage`** — so the gate ran
  *nowhere*. The number was aspirational config, not an enforced gate.
- Backend coverage Phases A/B never landed; `bunfig.toml` keeps
  `coverage = false` and only an opt-in `test:coverage` script exists.

**Corrective decision:** stop pretending. Set the `vitest.config.ts` thresholds
to a floor just **below current measured coverage** (11/9/10/11) so that a
`vitest run --coverage` invocation is a *real, green* gate again, then ratchet
those numbers up as tests actually land. A truthful low floor that is enforced
is worth more — especially for a repo shown to reviewers — than a high number
nothing checks. Wiring `--coverage` into the CI job (so the floor blocks
regressions) is the next concrete step; until then the floor is enforceable
locally and via the opt-in script.

The 80% long-term target is unchanged; the path to it is reset to reality.

## Revision note — 2026-07-16 (backend Phases A+B landed; root cause found)

**Root cause of the dead measurement:** the `backend-tests` gate has carried
`--coverage` in its args all along, but `bunfig.toml`'s `coverage = false`
**silently overrides the CLI flag** in bun 1.3.13 — CI printed no coverage
table and nothing failed. Phase A was not "never landed" so much as landed and
silently disabled by config precedence.

**What changed:**

- `bunfig.toml`: removed `coverage = false` (default stays off for plain
  `bun test`; the gate opts in via `--coverage`) and added
  `coverageSkipTestFiles = true` so test files stop inflating the denominator.
- Phase B is enforced in the gate runner, not bunfig: `ci-gates.ts` declares
  `coverageFloor` per gate and `scripts/coverage-floor.ts` aggregates
  `coverage/lcov.info` (LF/LH/FNF/FNH) after a full-manifest run. A missing
  lcov file **fails the gate** — the exact "silently disabled" regression can
  no longer produce a false green. `--files`-filtered subset runs skip the
  floor (a subset's percentage is not comparable to the full-suite floor).
- Observed on 2026-07-16: **41.08% lines / 52.83% functions** (gate suite,
  lcov aggregate). Floor set per the Phase B formula (round down to nearest
  5%): **40% lines / 50% functions**.
- Scope caveat: bun coverage counts only modules loaded by the gate suite
  (16 files), not the whole backend. The floor still catches regressions in
  everything the gate exercises; widening the manifest widens the measured
  scope (and is the Phase C ratchet path).

Frontend `--coverage` wiring in CI remains open (the 2026-07-03 note's "next
concrete step").

## Revision note — 2026-12-03 (backend writes lcov only)

The backend gate no longer prints the text coverage table. `bunfig.toml` sets
`coverageReporter = ["lcov"]`, and the floor is still read from
`coverage/lcov.info` exactly as in the 2026-07-16 note.

**Why:** bun 1.3.13 writes the text table to stderr before it moves the
temporary lcov file to `coverage/lcov.info`
(`src/cli/test_command.zig:1292-1318` at tag `bun-v1.3.13`). When a table
write fails, the function returns early (`catch return`) or raises
`WriteFailed`, so the lcov file is never finalised. On 2026-12-02 CI runs
passed every test, printed a table without its closing rule, and then failed
with "lcov.info was not written". All of them ran before the GitHub Actions
incident of 16:26-20:51 UTC that day.

| Job (GitHub Actions job ID)         | Time (UTC) | Closing rule | lcov.info |
| ----------------------------------- | ---------- | ------------ | --------- |
| Test Backend, 143472961378          | 12:49      | missing      | missing   |
| Frozen Install, 143558941772        | 15:00      | missing      | missing   |
| Frozen Install, 143598374516        | 15:53      | missing      | missing   |
| Test Backend, 143503538186 (passed) | 13:38      | present      | present   |

Why the stderr write failed is not confirmed; the table is about 63-66 KB,
close to a 64 KiB Linux pipe buffer, which is an estimate only. The last row
is a passing run for comparison.

**What changed:**

- `bunfig.toml`: `coverageReporter` is `["lcov"]` (task 1727).
- `scripts/bunfig-coverage.test.ts` fails if `text` is added back. It is in
  the gate manifest.
- The floor, its values and the hard failure on a missing lcov file are
  unchanged.

To read the table locally, pass `--coverage-reporter=text` to `bun test`.
Nothing in CI or the verifier parses the table.
