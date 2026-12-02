ALTER TABLE "AuditEntry" ADD COLUMN "details" JSONB;

CREATE TABLE "Budget" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "householdId" INTEGER NOT NULL DEFAULT 1,
    "startMonth" DATE NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Budget_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Budget_singleton" CHECK ("id" = 1)
);

CREATE TABLE "BudgetCategoryGroup" (
    "id" UUID NOT NULL,
    "householdId" INTEGER NOT NULL DEFAULT 1,
    "name" VARCHAR(120) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BudgetCategoryGroup_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BudgetCategory" (
    "id" UUID NOT NULL,
    "householdId" INTEGER NOT NULL DEFAULT 1,
    "groupId" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BudgetCategory_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BudgetAssignment" (
    "id" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "month" DATE NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "BudgetAssignment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BudgetAssignment_month_start" CHECK (EXTRACT(DAY FROM "month") = 1)
);

ALTER TABLE "Transaction" ADD COLUMN "categoryId" UUID;
ALTER TABLE "TransactionSplit" ADD COLUMN "categoryId" UUID;

CREATE UNIQUE INDEX "BudgetCategoryGroup_householdId_name_key" ON "BudgetCategoryGroup"("householdId", "name");
CREATE INDEX "BudgetCategoryGroup_householdId_position_idx" ON "BudgetCategoryGroup"("householdId", "position");
CREATE UNIQUE INDEX "BudgetCategory_groupId_name_key" ON "BudgetCategory"("groupId", "name");
CREATE INDEX "BudgetCategory_householdId_groupId_position_idx" ON "BudgetCategory"("householdId", "groupId", "position");
CREATE UNIQUE INDEX "BudgetAssignment_categoryId_month_key" ON "BudgetAssignment"("categoryId", "month");
CREATE INDEX "BudgetAssignment_month_idx" ON "BudgetAssignment"("month");
CREATE INDEX "Transaction_categoryId_idx" ON "Transaction"("categoryId");
CREATE INDEX "TransactionSplit_categoryId_idx" ON "TransactionSplit"("categoryId");

ALTER TABLE "Budget" ADD CONSTRAINT "Budget_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BudgetCategoryGroup" ADD CONSTRAINT "BudgetCategoryGroup_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BudgetCategory" ADD CONSTRAINT "BudgetCategory_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BudgetCategory" ADD CONSTRAINT "BudgetCategory_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "BudgetCategoryGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BudgetAssignment" ADD CONSTRAINT "BudgetAssignment_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TransactionSplit" ADD CONSTRAINT "TransactionSplit_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "Budget" ("id", "householdId", "startMonth")
SELECT 1, "id", date_trunc('month', CURRENT_DATE)::date FROM "Household" WHERE "id" = 1
ON CONFLICT ("id") DO NOTHING;

GRANT SELECT, INSERT, UPDATE, DELETE ON "Budget", "BudgetCategoryGroup", "BudgetCategory", "BudgetAssignment" TO euroflow_runtime;
GRANT SELECT, INSERT ON "AuditEntry" TO euroflow_runtime;
