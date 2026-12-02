import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createHashHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import '@fontsource/jetbrains-mono/latin-800.css';
import { AccountRegister, Accounts } from './accounts';
import { BudgetPage } from './budget';
import { BanksPage, RecurringPage } from './m4';
import { Household } from './household';
import { Payees } from './payees';
import { Sessions } from './sessions';
import { AiPage } from './ai';
import { Shell, Status } from './shell';
import './style.css';

const root = createRootRoute({ component: Shell });
const routeTree = root.addChildren([
  createRoute({ getParentRoute: () => root, path: '/', component: Status }),
  createRoute({ getParentRoute: () => root, path: '/budget', component: BudgetPage }),
  createRoute({ getParentRoute: () => root, path: '/banks', component: BanksPage }),
  createRoute({ getParentRoute: () => root, path: '/recurring', component: RecurringPage }),
  createRoute({ getParentRoute: () => root, path: '/accounts', component: Accounts }),
  createRoute({ getParentRoute: () => root, path: '/accounts/$accountId', component: AccountRegister }),
  createRoute({ getParentRoute: () => root, path: '/payees', component: Payees }),
  createRoute({ getParentRoute: () => root, path: '/household', component: Household }),
  createRoute({ getParentRoute: () => root, path: '/sessions', component: Sessions }),
  createRoute({ getParentRoute: () => root, path: '/insights', component: AiPage }),
]);
const router = createRouter({ routeTree, history: createHashHistory() });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>,
);
