# Runbook: database

Failures of the Prisma client, the database server and the schema.
Part of the [Runbook](../RUNBOOK.md); section numbers are the Runbook's.

---

## 3. Prisma client out of sync

**Symptom:** TypeScript errors like `Property 'fooField' does not exist on
type 'PrismaClient'` after pulling.

**Diagnosis:** The schema changed but `prisma generate` was not re-run.

**Fix:**

```bash
make db-generate
# or manually:
cd rapitas-backend && bun run db:generate
```

> [!WARNING]
> **CLAUDE.md §1:** AI agents must NOT run `prisma generate` or
> `prisma db push` manually. The dev script handles this; if you need a
> regen, restart the dev environment instead.

---

## 4. PostgreSQL not running

**Symptom:** `PrismaClientInitializationError: Can't reach database server at
localhost:5432`.

**Diagnosis:** PostgreSQL is not running, or `DATABASE_URL` is wrong.

**Fix:**

```bash
# Validate the .env first
make env-check

# Start PostgreSQL
# macOS (Homebrew)
brew services start postgresql@16

# Linux (systemd)
sudo systemctl start postgresql

# Windows (services manager)
net start postgresql-x64-16

# Verify
psql "$(grep DATABASE_URL rapitas-backend/.env | cut -d= -f2-)" -c '\l'
```

If `make env-check` reports the placeholder credentials warning, edit
`rapitas-backend/.env` and replace `user:password` with your actual DB user.

---

## 7. Schema drift after pulling develop

**Symptom:** `make dev` reports `Drift detected: Your database schema is not
in sync with your Prisma schema file`.

**Diagnosis:** Your local DB has columns/tables from a feature branch you
were testing earlier, but `develop` doesn't expect them.

**Fix (development DB only — not production):**

```bash
cd rapitas-backend
npx prisma db push --force-reset   # DESTRUCTIVE: wipes data (no migration history exists to reset to)
```

If you need the data, dump it first:

```bash
pg_dump -d rapitas > backup-$(date +%F).sql
```

> Once ADR-0003 (Prisma migration strategy) reaches Phase 2, drift handling
> will use `prisma migrate deploy` instead.

---

## 11. Dev schema change not applied (column does not exist)

**Symptom:** After adding a column/table to `prisma/schema/` and restarting,
every API call touching it returns HTTP 500, e.g.
`The column main.Task.goals does not exist in the current database`.
(A `main.*` prefix means the running DB is **SQLite**.)

**Diagnosis:** The dev schema sync did not reach the active database. The runtime
Prisma client knew the column (its SQL referenced it) but the DB table lacked it.
Two distinct causes by launcher (full analysis:
[docs/design/dev-schema-sync.md](../design/dev-schema-sync.md)):

- **`dev.ts` (backend, `bun run dev`)**: the startup `prisma db push` ran without
  `RAPITAS_DB_PROVIDER`, defaulted to the PostgreSQL schema while
  `DATABASE_URL=file:...` (SQLite), failed on the mismatch, and the non-zero exit
  was swallowed. Fixed in `scripts/dev/prisma-sync.ts`.
- **`dev.js` (desktop/Tauri)**: applies schema only via the startup init-SQL
  self-heal, which created missing **tables** but never `ALTER`ed an existing
  table to add a new **column**. Fixed by the column-level self-heal in
  `config/desktop-sqlite.ts` (`addMissingColumns`).

**Both are now fixed** — a normal restart self-heals the DB. If you still hit it
on an already-drifted DB, apply the nullable columns directly (non-destructive,
no restart needed — the running client already knows them):

```bash
# Desktop SQLite DB (no prisma, no restart)
bun -e "const {Database}=require('bun:sqlite'); const db=new Database('rapitas-desktop/.data/rapitas-dev.db'); for (const c of ['goals','constraints','acceptanceCriteria']) { try { db.run('ALTER TABLE \"Task\" ADD COLUMN \"'+c+'\" TEXT'); } catch {} }"
```

```bash
# PostgreSQL dev DB
cd rapitas-backend
RAPITAS_DB_PROVIDER=postgresql bunx prisma db push --skip-generate
```

> [!WARNING]
> **CLAUDE.md §1:** AI agents must NOT run `prisma db push`/`generate`. The
> raw additive `ALTER` above touches neither — it is safe for nullable columns
> and re-syncs the DB to the already-generated client.
>
> **Never hand-edit `prisma/schema.desktop/`** — it is regenerated from
> `prisma/schema/`. Edit the source folder only.
