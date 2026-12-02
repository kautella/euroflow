CREATE TABLE "AiConfiguration" (
  "householdId" INTEGER NOT NULL DEFAULT 1,
  "provider" VARCHAR(32) NOT NULL DEFAULT 'openai',
  "model" VARCHAR(120) NOT NULL,
  "updatedBy" UUID NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "AiConfiguration_pkey" PRIMARY KEY ("householdId"),
  CONSTRAINT "AiConfiguration_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
ALTER TABLE "AiConfiguration" ADD CONSTRAINT "AiConfiguration_updatedBy_fkey" FOREIGN KEY ("updatedBy") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "AiCategoryProposal" (
  "id" UUID NOT NULL,
  "householdId" INTEGER NOT NULL DEFAULT 1,
  "transactionId" UUID NOT NULL,
  "transactionVersion" INTEGER NOT NULL,
  "categoryId" UUID NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "confidence" INTEGER NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "model" VARCHAR(120) NOT NULL,
  "proposedBy" UUID NOT NULL,
  "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  "reviewedBy" UUID,
  "reviewedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AiCategoryProposal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AiCategoryProposal_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AiCategoryProposal_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AiCategoryProposal_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
ALTER TABLE "AiCategoryProposal" ADD CONSTRAINT "AiCategoryProposal_proposedBy_fkey" FOREIGN KEY ("proposedBy") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AiCategoryProposal" ADD CONSTRAINT "AiCategoryProposal_reviewedBy_fkey" FOREIGN KEY ("reviewedBy") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "AiCategoryProposal_householdId_status_createdAt_idx" ON "AiCategoryProposal"("householdId", "status", "createdAt");

CREATE TABLE "AiCategoryRule" (
  "id" UUID NOT NULL,
  "householdId" INTEGER NOT NULL DEFAULT 1,
  "payeeId" UUID,
  "matchMemo" VARCHAR(500),
  "categoryId" UUID NOT NULL,
  "createdBy" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "AiCategoryRule_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AiCategoryRule_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AiCategoryRule_payeeId_fkey" FOREIGN KEY ("payeeId") REFERENCES "Payee"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AiCategoryRule_one_match_check" CHECK (("payeeId" IS NOT NULL) <> ("matchMemo" IS NOT NULL)),
  CONSTRAINT "AiCategoryRule_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
ALTER TABLE "AiCategoryRule" ADD CONSTRAINT "AiCategoryRule_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "AiCategoryRule_householdId_payeeId_key" ON "AiCategoryRule"("householdId", "payeeId");
CREATE UNIQUE INDEX "AiCategoryRule_householdId_matchMemo_key" ON "AiCategoryRule"("householdId", "matchMemo");
CREATE INDEX "AiCategoryRule_categoryId_idx" ON "AiCategoryRule"("categoryId");

GRANT SELECT, INSERT, UPDATE, DELETE ON "AiConfiguration", "AiCategoryProposal", "AiCategoryRule" TO euroflow_runtime;
GRANT INSERT ON "AuditEntry" TO euroflow_runtime;
