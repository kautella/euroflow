CREATE TABLE "RecurringTemplate" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(), "householdId" INTEGER NOT NULL DEFAULT 1,
    "accountId" UUID NOT NULL, "payeeId" UUID, "categoryId" UUID,
    "description" VARCHAR(120) NOT NULL, "amountCents" INTEGER NOT NULL, "currency" VARCHAR(3) NOT NULL,
    "memo" VARCHAR(500), "frequency" VARCHAR(16) NOT NULL, "interval" INTEGER NOT NULL DEFAULT 1,
    "nextDate" DATE NOT NULL, "anchorDate" DATE NOT NULL DEFAULT CURRENT_DATE, "active" BOOLEAN NOT NULL DEFAULT true, "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "RecurringTemplate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RecurringTemplate_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "RecurringTemplate_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "RecurringTemplate_payeeId_fkey" FOREIGN KEY ("payeeId") REFERENCES "Payee"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "RecurringTemplate_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "RecurringTemplate_householdId_active_nextDate_idx" ON "RecurringTemplate"("householdId", "active", "nextDate");
CREATE TABLE "RecurringOccurrence" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(), "templateId" UUID NOT NULL, "dueDate" DATE NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'DUE', "transactionId" UUID, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RecurringOccurrence_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RecurringOccurrence_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "RecurringTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RecurringOccurrence_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "RecurringOccurrence_transactionId_key" ON "RecurringOccurrence"("transactionId");
CREATE UNIQUE INDEX "RecurringOccurrence_templateId_dueDate_key" ON "RecurringOccurrence"("templateId", "dueDate");
CREATE INDEX "RecurringOccurrence_status_dueDate_idx" ON "RecurringOccurrence"("status", "dueDate");
CREATE TABLE "BankConnection" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(), "householdId" INTEGER NOT NULL DEFAULT 1,
    "institution" VARCHAR(120) NOT NULL, "countryCode" VARCHAR(2) NOT NULL DEFAULT 'PT', "consentUntil" TIMESTAMPTZ(3) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE', "lastSyncAt" TIMESTAMPTZ(3), "lastSyncStatus" VARCHAR(20), "lastSyncError" VARCHAR(80), "nextSyncAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BankConnection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BankConnection_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "BankConnection_householdId_status_consentUntil_idx" ON "BankConnection"("householdId", "status", "consentUntil");
CREATE TABLE "BankAccountMap" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(), "connectionId" UUID NOT NULL,
    "providerAccountUid" VARCHAR(160) NOT NULL, "identificationHash" VARCHAR(200) NOT NULL, "syncCursor" VARCHAR(500), "syncFrom" DATE, "syncTo" DATE, "accountId" UUID, "displayName" VARCHAR(160) NOT NULL, "currency" VARCHAR(3) NOT NULL,
    CONSTRAINT "BankAccountMap_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BankAccountMap_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BankConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BankAccountMap_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BankAccountMap_connectionId_providerAccountUid_key" ON "BankAccountMap"("connectionId", "providerAccountUid");
CREATE UNIQUE INDEX "BankAccountMap_accountId_connectionId_key" ON "BankAccountMap"("accountId", "connectionId");
CREATE TABLE "BankConsentState" (
    "state" VARCHAR(64) NOT NULL, "memberId" UUID NOT NULL, "sessionId" UUID NOT NULL, "aspspName" VARCHAR(120) NOT NULL,
    "country" VARCHAR(2) NOT NULL, "renewalConnectionId" UUID, "expiresAt" TIMESTAMPTZ(3) NOT NULL, "consumedAt" TIMESTAMPTZ(3), "continuationToken" VARCHAR(64), "providerCode" VARCHAR(512),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BankConsentState_pkey" PRIMARY KEY ("state")
);
CREATE INDEX "BankConsentState_expiresAt_idx" ON "BankConsentState"("expiresAt");
CREATE TABLE "BankImport" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(), "connectionId" UUID NOT NULL, "providerAccountUid" VARCHAR(160) NOT NULL, "identificationHash" VARCHAR(200) NOT NULL,
    "providerTransactionId" VARCHAR(200) NOT NULL, "transactionId" UUID, "status" VARCHAR(24) NOT NULL DEFAULT 'IMPORTED',
    "issue" VARCHAR(80), "sourceDate" DATE, "sourceDateRaw" VARCHAR(80) NOT NULL,
    "amountCents" INTEGER, "signedAmountCents" INTEGER, "sourceAmount" VARCHAR(80) NOT NULL, "currency" VARCHAR(3), "sourceCurrency" VARCHAR(16) NOT NULL,
    "description" VARCHAR(500) NOT NULL, "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "reviewedAt" TIMESTAMPTZ(3),
    CONSTRAINT "BankImport_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BankImport_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BankConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BankImport_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BankImport_transactionId_key" ON "BankImport"("transactionId");
CREATE UNIQUE INDEX "BankImport_identificationHash_providerTransactionId_key" ON "BankImport"("identificationHash", "providerTransactionId");
CREATE INDEX "BankImport_status_firstSeenAt_idx" ON "BankImport"("status", "firstSeenAt");

GRANT SELECT, INSERT, UPDATE, DELETE ON "RecurringTemplate", "RecurringOccurrence", "BankConnection", "BankAccountMap", "BankConsentState", "BankImport" TO euroflow_runtime;
