CREATE TABLE "AiEgressConfirmation" (
  "id" UUID NOT NULL,
  "householdId" INTEGER NOT NULL DEFAULT 1,
  "memberId" UUID NOT NULL,
  "sessionId" UUID NOT NULL,
  "operation" VARCHAR(16) NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "model" VARCHAR(120) NOT NULL,
  "fingerprint" VARCHAR(64) NOT NULL,
  "input" JSONB NOT NULL,
  "transactionIds" UUID[] NOT NULL,
  "categoryIds" UUID[] NOT NULL,
  "status" VARCHAR(16) NOT NULL DEFAULT 'READY',
  "result" JSONB,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AiEgressConfirmation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AiEgressConfirmation_status_check" CHECK ("status" IN ('READY', 'PROCESSING', 'COMPLETED', 'FAILED')),
  CONSTRAINT "AiEgressConfirmation_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AiEgressConfirmation_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AiEgressConfirmation_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "LoginSession"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AiEgressConfirmation_memberId_sessionId_status_expiresAt_idx"
  ON "AiEgressConfirmation"("memberId", "sessionId", "status", "expiresAt");
GRANT SELECT, INSERT, UPDATE, DELETE ON "AiEgressConfirmation" TO euroflow_runtime;
