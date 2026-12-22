-- Default goal of a theme (task 2225). Existing rows stay NULL (no backfill).
ALTER TABLE "Theme" ADD COLUMN IF NOT EXISTS "projectId" INTEGER;
ALTER TABLE "Theme" DROP CONSTRAINT IF EXISTS "Theme_projectId_fkey";
ALTER TABLE "Theme" ADD CONSTRAINT "Theme_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
