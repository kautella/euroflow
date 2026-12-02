-- Keep this list aligned with grants in prisma/migrations. Backups intentionally
-- omit PostgreSQL ACLs so they remain portable between isolated fixtures.
GRANT SELECT, INSERT ON "Household", "AuditEntry" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE ON "Member" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON "LoginSession", "EmailCode", "AuthWindow", "HouseholdSecret" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Account", "Payee", "Transaction", "TransactionSplit", "Transfer", "Reconciliation" TO euroflow_runtime;
GRANT SELECT, INSERT ON "Mutation" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Budget", "BudgetCategoryGroup", "BudgetCategory", "BudgetAssignment" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON "RecurringTemplate", "RecurringOccurrence", "BankConnection", "BankAccountMap", "BankConsentState", "BankImport" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON "AiConfiguration", "AiCategoryProposal", "AiCategoryRule", "AiEgressConfirmation" TO euroflow_runtime;
