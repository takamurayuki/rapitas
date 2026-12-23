CREATE TABLE IF NOT EXISTS "GoalStudyConfig" (
  "id" SERIAL NOT NULL,
  "workspaceId" INTEGER,
  "projectId" INTEGER NOT NULL,
  "kindsJson" TEXT NOT NULL,
  "fieldsJson" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "GoalStudyConfig_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalStudyConfig_projectId_fkey"
    FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "GoalStudyResult" (
  "id" SERIAL NOT NULL,
  "workspaceId" INTEGER,
  "projectId" INTEGER NOT NULL,
  "taskId" INTEGER,
  "kindId" TEXT NOT NULL,
  "score" INTEGER NOT NULL,
  "mistakesJson" TEXT NOT NULL,
  "solvedOn" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GoalStudyResult_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalStudyResult_projectId_fkey"
    FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GoalStudyResult_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "GoalStudyConfig_projectId_key"
  ON "GoalStudyConfig"("projectId");
CREATE INDEX IF NOT EXISTS "GoalStudyConfig_workspaceId_idx"
  ON "GoalStudyConfig"("workspaceId");
CREATE INDEX IF NOT EXISTS "GoalStudyResult_workspaceId_idx"
  ON "GoalStudyResult"("workspaceId");
CREATE INDEX IF NOT EXISTS "GoalStudyResult_projectId_solvedOn_idx"
  ON "GoalStudyResult"("projectId", "solvedOn");
CREATE INDEX IF NOT EXISTS "GoalStudyResult_taskId_idx"
  ON "GoalStudyResult"("taskId");
