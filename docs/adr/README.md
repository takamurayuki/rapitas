# Architecture Decision Records (ADR)

This directory captures **decisions that shape the architecture of rapitas** —
not bug fixes, not feature work. The goal is that a future contributor (or
future you) can read an ADR and understand _why_ the codebase is the way it is,
without having to reconstruct the reasoning from git archeology.

## When to write an ADR

Write one when a decision:

- Constrains how future code must be structured
- Trades off two reasonable approaches (and the loser is non-obvious)
- Reverses a previous decision
- Touches a cross-cutting concern (build, deploy, runtime, data model)

Bug fixes, refactors, and "we picked library X because it was popular" do not
need an ADR.

## Format

Each ADR is a single Markdown file named `NNNN-kebab-case-title.md`, numbered
sequentially. Use this template:

```markdown
# NNNN. Title

- Status: proposed | accepted | superseded by ADR-XXXX
- Date: YYYY-MM-DD
- Deciders: @takamurayuki

## Context

What problem are we solving? What constraints exist? Quote dates and links.

## Decision

What did we decide? Be specific.

## Alternatives considered

1. **Option A** — pros / cons / why not
2. **Option B** — pros / cons / why not

## Consequences

- Positive: ...
- Negative: ...
- Neutral: ...

## Follow-ups

- [ ] open tasks created by this decision
```

## Index

| #                                                              | Title                                                                | Status                            |
| -------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------- |
| [0001](./0001-three-runtimes-coexistence.md)                   | Three runtimes (npm + pnpm + bun) coexistence                        | accepted                          |
| [0002](./0002-coverage-gate-staging.md)                        | Stepwise coverage gate instead of a single 80% target                | accepted                          |
| [0003](./0003-prisma-migration-strategy.md)                    | Move from `prisma db push` to `prisma migrate` before public release | accepted                          |
| [0004](./0004-typescript-strictness-ratchet.md)                | TypeScript strictness ratchet                                        | accepted                          |
| [0005](./0005-realtime-transport.md)                           | Realtime transport: keep `ws`, remove dead Socket.IO                 | accepted (implemented 2026-04-09) |
| [0006](./0006-prisma-schema-folder-split.md)                   | Split `schema.prisma` into a `prismaSchemaFolder`                    | accepted (implemented 2026-04-09) |
| [0007](./0007-always-red-ci-gates-file-size-and-full-suite.md) | Always-red CI gates: file-size ratchet and Full Suite (Advisory)     | accepted                          |
| [0008](./0008-jury-of-claude-models.md)                        | Rebuild the adversarial jury out of Claude models                    | accepted                          |
| [0009](./0009-score-models-on-the-repair-loop.md)              | Score a model choice on the repair loop, not on process exit         | accepted                          |
| [0010](./0010-desktop-rust-boundary.md)                        | What moves from the backend sidecar into the desktop's Rust          | accepted                          |
| [0011](./0011-rapi-browser-operation.md)                       | ラピのブラウザー操作の役割分け                                       | accepted                          |
