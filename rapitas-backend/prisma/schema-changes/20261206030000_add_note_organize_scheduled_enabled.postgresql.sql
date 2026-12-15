ALTER TABLE "UserSettings" ADD COLUMN IF NOT EXISTS "noteOrganizeScheduledEnabled" BOOLEAN NOT NULL DEFAULT false;
