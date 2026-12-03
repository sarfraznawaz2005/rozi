import {
  Bot,
  Briefcase,
  CalendarClock,
  CircleCheck,
  Coins,
  FolderKanban,
  Hand,
  Inbox,
  KeyRound,
  LayoutDashboard,
  Lightbulb,
  Rocket,
  ScrollText,
  Settings,
  Sparkles,
  Store,
  Wallet,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** One line under the page title. */
  description: string;
  /** Build phase that fills the page (PLAN section 11). The page is a placeholder until then. */
  phase: number;
  /** Words the command palette also matches on. */
  keywords?: string[];
  shortcut?: string;
}

export interface NavGroup {
  label?: string;
  items: NavItem[];
}

/** Every page from PLAN section 9, in sidebar order. The setup wizard is a separate route (/setup). */
export const NAV: NavGroup[] = [
  {
    items: [
      { to: '/', label: 'Dashboard', icon: LayoutDashboard, phase: 1, description: 'What Rozi did today, what it cost, and what needs you.', keywords: ['home', 'start', 'today', 'summary'] },
      { to: '/approvals', label: 'Approvals', icon: CircleCheck, phase: 4, description: 'Drafts, posts, and spending that wait for your OK.', keywords: ['approve', 'deny', 'review'] },
      { to: '/needs-you', label: 'Needs You', icon: Hand, phase: 4, description: 'Things only you can do: sign in, solve a check, upload a file.', keywords: ['blocked', 'help', 'owner'] },
      { to: '/inbox', label: 'Email Inbox', icon: Inbox, phase: 9, description: 'Customer email with reply drafts for you to approve.', keywords: ['gmail', 'mail', 'support'] },
    ],
  },
  {
    label: 'Earn',
    items: [
      { to: '/ways', label: 'Earning Ways', icon: Coins, phase: 5, description: 'Every way to earn, with payout status for your country.', keywords: ['catalog', 'platforms', 'payout'] },
      { to: '/local', label: 'Local Services', icon: Store, phase: 3, description: 'Services you sell to local customers, paid by Raast or wallet.', keywords: ['cv', 'translation', 'orders', 'customers'] },
      { to: '/jobs', label: 'Job Leads', icon: Briefcase, phase: 7, description: 'Gig and job posts that match your skills, with draft proposals.', keywords: ['upwork', 'freelancer', 'proposals'] },
      { to: '/ideas', label: 'Ideas', icon: Lightbulb, phase: 7, description: 'Product and app ideas, scored by demand and effort.', keywords: ['market', 'demand', 'finder'] },
      { to: '/projects', label: 'Projects', icon: FolderKanban, phase: 8, description: 'Products and apps Rozi is building with you.', keywords: ['builder', 'build brief', 'gumroad'] },
      { to: '/sell', label: 'Sell My App', icon: Rocket, phase: 8, description: 'Get an app you made ready to sell, and draft its store page.', keywords: ['inspector', 'readiness', 'marketing'] },
    ],
  },
  {
    label: 'Track',
    items: [
      { to: '/earnings', label: 'Earnings', icon: Wallet, phase: 10, description: 'Money earned per way, against what the AI cost.', keywords: ['income', 'money', 'export'] },
      { to: '/schedules', label: 'Schedules', icon: CalendarClock, phase: 4, description: 'When each agent runs, and what it missed while the PC slept.', keywords: ['cron', 'timer', 'jobs'] },
      { to: '/activity', label: 'Activity Log', icon: ScrollText, phase: 4, description: 'Everything Rozi did, step by step.', keywords: ['log', 'history', 'audit'] },
    ],
  },
  {
    label: 'Control',
    items: [
      { to: '/agents', label: 'Agents and Budget', icon: Bot, phase: 2, description: 'Each agent, its daily token budget, and the Stop all switch.', keywords: ['tokens', 'cost', 'limit', 'stop'] },
      { to: '/providers', label: 'AI Providers', icon: Sparkles, phase: 2, description: 'AI services and keys Rozi can use, and which models do what.', keywords: ['openrouter', 'anthropic', 'ollama', 'model', 'api key'] },
      { to: '/credentials', label: 'Credentials', icon: KeyRound, phase: 5, description: 'Sign-ins and keys, stored encrypted. Agents never see the values.', keywords: ['passwords', 'secrets', 'accounts'] },
    ],
  },
];

export const SETTINGS_ITEM: NavItem = {
  to: '/settings',
  label: 'Settings',
  icon: Settings,
  phase: 1,
  description: 'Theme, start with Windows, notifications, and backups.',
  keywords: ['preferences', 'theme'],
  shortcut: ',',
};

export const ALL_NAV: NavItem[] = [...NAV.flatMap((g) => g.items), SETTINGS_ITEM];

export function navItemFor(pathname: string): NavItem | undefined {
  return ALL_NAV.find((i) => (i.to === '/' ? pathname === '/' : pathname.startsWith(i.to)));
}
