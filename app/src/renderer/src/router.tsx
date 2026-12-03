import { createHashHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { ErrorScreen } from './components/layout/error-screen';
import { Shell } from './components/layout/shell';
import { ActivityPage } from './pages/activity';
import { AgentsPage } from './pages/agents';
import { ApprovalsPage, NeedsYouPage } from './pages/approvals';
import { CredentialsPage } from './pages/credentials';
import { HomePage } from './pages/home';
import { LocalServicesPage } from './pages/local';
import { PlaceholderPage } from './pages/placeholder';
import { InboxPage } from './pages/inbox';
import { SchedulesPage } from './pages/schedules';
import { WaysPage } from './pages/ways';
import { IdeasPage } from './pages/ideas';
import { EarningsPage } from './pages/earnings';
import { JobsPage } from './pages/jobs';
import { SellPage } from './pages/sell';
import { ProjectsPage } from './pages/projects';
import { ProvidersPage } from './pages/providers';
import { SettingsPage } from './pages/settings';
import { SetupPage } from './pages/setup';

const root = createRootRoute({ component: Shell });

const page = <P extends string>(path: P, component: () => React.JSX.Element) =>
  createRoute({ getParentRoute: () => root, path, component, errorComponent: ErrorScreen });

// One route per page in nav.ts (PLAN section 9). tests/routes.test.ts checks the two lists match.
// PlaceholderPage shows the page title and its build phase until that phase fills it.
export const routeTree = root.addChildren([
  page('/', HomePage),
  page('/approvals', ApprovalsPage),
  page('/needs-you', NeedsYouPage),
  page('/inbox', InboxPage),
  page('/ways', WaysPage),
  page('/local', LocalServicesPage),
  page('/jobs', JobsPage),
  page('/ideas', IdeasPage),
  page('/projects', ProjectsPage),
  page('/sell', SellPage),
  page('/earnings', EarningsPage),
  page('/schedules', SchedulesPage),
  page('/activity', ActivityPage),
  page('/agents', AgentsPage),
  page('/providers', ProvidersPage),
  page('/credentials', CredentialsPage),
  page('/settings', SettingsPage),
  page('/setup', () => <SetupPage />),
]);

// Hash history: the route lives after #, so rozi://app/index.html is the only page ever loaded.
export const router = createRouter({ routeTree, history: createHashHistory(), defaultPreload: false });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
