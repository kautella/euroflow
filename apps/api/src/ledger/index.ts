import type { FastifyInstance } from 'fastify';
import { accountRoutes } from './accounts.js';
import type { LedgerSettings } from './http.js';
import { payeeRoutes } from './payees.js';
import { reconciliationRoutes } from './reconciliations.js';
import { transactionRoutes } from './transactions.js';
import { transferRoutes } from './transfers.js';
import { budgetRoutes } from '../budget/http.js';
import { recurringRoutes } from '../recurring/http.js';
import { bankRoutes } from '../banks/http.js';
import { aiRoutes } from '../ai/http.js';

export function ledgerRoutes(app: FastifyInstance, settings: LedgerSettings) {
  accountRoutes(app, settings);
  payeeRoutes(app, settings);
  transactionRoutes(app, settings);
  transferRoutes(app, settings);
  reconciliationRoutes(app, settings);
  budgetRoutes(app, settings);
  recurringRoutes(app, settings);
  bankRoutes(app, settings);
  aiRoutes(app, settings);
}
