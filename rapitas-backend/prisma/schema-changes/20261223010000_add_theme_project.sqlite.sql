-- Default goal of a theme (task 2225). Existing rows stay NULL (no backfill).
ALTER TABLE "Theme" ADD COLUMN "projectId" INTEGER;
