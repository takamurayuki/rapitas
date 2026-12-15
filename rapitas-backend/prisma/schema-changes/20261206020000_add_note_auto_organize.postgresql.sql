ALTER TABLE "Note" ADD COLUMN IF NOT EXISTS "organizeExempt" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "NoteAutoOrganization" (
  "noteId" TEXT NOT NULL,
  "workspaceId" INTEGER,
  "folderId" INTEGER NOT NULL,
  "folderCreated" BOOLEAN NOT NULL DEFAULT false,
  "runId" INTEGER NOT NULL,
  "organizedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "NoteAutoOrganization_pkey" PRIMARY KEY ("noteId"),
  CONSTRAINT "NoteAutoOrganization_noteId_fkey"
    FOREIGN KEY ("noteId") REFERENCES "Note" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "NoteAutoOrganization_workspaceId_idx"
  ON "NoteAutoOrganization"("workspaceId");
CREATE INDEX IF NOT EXISTS "NoteAutoOrganization_folderId_idx"
  ON "NoteAutoOrganization"("folderId");

CREATE TABLE IF NOT EXISTS "NoteOrganizeRun" (
  "id" SERIAL NOT NULL,
  "workspaceId" INTEGER,
  "trigger" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'running',
  "movedCount" INTEGER NOT NULL DEFAULT 0,
  "createdFolders" INTEGER NOT NULL DEFAULT 0,
  "skippedCount" INTEGER NOT NULL DEFAULT 0,
  "failedCount" INTEGER NOT NULL DEFAULT 0,
  "deferredCount" INTEGER NOT NULL DEFAULT 0,
  "deferredReasons" TEXT NOT NULL DEFAULT '{}',
  "errorSummary" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "NoteOrganizeRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "NoteOrganizeRun_workspaceId_trigger_startedAt_idx"
  ON "NoteOrganizeRun"("workspaceId", "trigger", "startedAt");

CREATE TABLE IF NOT EXISTS "NoteOrganizeCarryover" (
  "noteId" TEXT NOT NULL,
  "workspaceId" INTEGER,
  "folderId" INTEGER,
  "seedNoteId" TEXT,
  "failCount" INTEGER NOT NULL DEFAULT 0,
  "lastFailedAt" TIMESTAMP(3),
  "failedAtVersion" TEXT,
  "runId" INTEGER NOT NULL,
  CONSTRAINT "NoteOrganizeCarryover_pkey" PRIMARY KEY ("noteId"),
  CONSTRAINT "NoteOrganizeCarryover_noteId_fkey"
    FOREIGN KEY ("noteId") REFERENCES "Note" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "NoteOrganizeCarryover_workspaceId_idx"
  ON "NoteOrganizeCarryover"("workspaceId");
CREATE INDEX IF NOT EXISTS "NoteOrganizeCarryover_folderId_idx"
  ON "NoteOrganizeCarryover"("folderId");
