-- Keep this list aligned with grants in prisma/migrations. Backups intentionally
-- omit PostgreSQL ACLs so they remain portable between isolated fixtures.
GRANT SELECT, INSERT ON TABLE public."Household", public."AuditEntry" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE public."Member" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."LoginSession", public."EmailCode", public."AuthWindow", public."HouseholdSecret" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."Account", public."Payee", public."Transaction", public."TransactionSplit", public."Transfer", public."Reconciliation" TO euroflow_runtime;
GRANT SELECT, INSERT ON TABLE public."Mutation" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."Budget", public."BudgetCategoryGroup", public."BudgetCategory", public."BudgetAssignment" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."RecurringTemplate", public."RecurringOccurrence", public."BankConnection", public."BankAccountMap", public."BankConsentState", public."BankImport" TO euroflow_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."AiConfiguration", public."AiCategoryProposal", public."AiCategoryRule", public."AiEgressConfirmation" TO euroflow_runtime;
