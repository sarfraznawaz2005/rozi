import { Link } from '@tanstack/react-router';
import { ArrowRight, BadgeCheck, Coins, Hand, ListChecks, Settings, Sparkles, type LucideIcon } from 'lucide-react';
import { useEffect } from 'react';
import { QueueCard } from '@renderer/components/queue-card';
import { buttonVariants } from '@renderer/components/ui/button';
import { EmptyState } from '@renderer/components/ui/misc';
import { Card, CardContent, PageHeader } from '@renderer/components/ui/primitives';
import { nameOf } from '@renderer/lib/countries';
import { usd } from '@renderer/lib/format';
import { cn } from '@renderer/lib/utils';
import { useDashboard } from '@renderer/stores/dashboard';
import { Country } from '@shared/ipc/setup';

const num = new Intl.NumberFormat('en');
const rupees = new Intl.NumberFormat('en', { style: 'currency', currency: 'PKR', maximumFractionDigits: 0 });

function longDate(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

type To = '/approvals' | '/needs-you' | '/earnings' | '/agents';

/** One number. `value` null means the feature is not built yet: show a dash and the phase, never a fake 0. */
function Tile({ icon: Icon, label, value, notYet, to, alert }: { icon: LucideIcon; label: string; value: string | null; notYet: string; to: To; alert?: boolean }) {
  return (
    <Link to={to} className="group block rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <Card className={cn('h-full transition-colors group-hover:border-primary/40', alert && 'border-primary/50 bg-primary-soft/40')}>
        <CardContent className="p-5">
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Icon className="size-4" />
            {label}
          </div>
          <div className={cn('mt-3 text-[26px] font-semibold tabular-nums tracking-tight', value === null && 'text-muted-foreground/60')} data-testid={`tile${to.replace('/', '-')}`}>
            {value ?? '—'}
          </div>
          <div className="mt-1 text-[12px] text-muted-foreground">{value === null ? notYet : 'Today'}</div>
        </CardContent>
      </Card>
    </Link>
  );
}

/** Today view (PLAN section 9): approvals, Needs You, income, and cost. Live: it fetches again on every change. */
export function HomePage() {
  const { today: t, error, load, watch } = useDashboard();
  useEffect(() => {
    void load();
    return watch();
  }, [load, watch]);

  if (!t) {
    return (
      <div className="mx-auto max-w-5xl space-y-6">
        <PageHeader title="Dashboard" />
        <p className="text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
      </div>
    );
  }

  const waiting = (t.approvals ?? 0) + (t.needsYou ?? 0);
  const used = t.cost.tokensUsed;
  const pct = used === null || t.cost.tokenLimit === 0 ? 0 : Math.min(100, Math.round((used / t.cost.tokenLimit) * 100));
  const country = Country.safeParse(t.country);

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Dashboard" description={longDate(t.date)} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Tile icon={BadgeCheck} label="Approvals" to="/approvals" value={t.approvals === null ? null : num.format(t.approvals)} notYet="Comes in Phase 4" alert={!!t.approvals} />
        <Tile icon={Hand} label="Needs You" to="/needs-you" value={t.needsYou === null ? null : num.format(t.needsYou)} notYet="Comes in Phase 4" alert={!!t.needsYou} />
        <Tile icon={Coins} label="Income today" to="/earnings" value={t.incomePkr === null ? null : rupees.format(t.incomePkr)} notYet="Comes in Phase 10" />
        <Tile icon={Sparkles} label="AI cost today" to="/agents" value={t.cost.usd === null ? null : usd(t.cost.usd)} notYet="Comes in Phase 2" />
      </div>

      <QueueCard />

      <Card>
        <CardContent className="space-y-3 p-5">
          <div className="flex items-baseline justify-between gap-4">
            <div className="text-sm font-medium">Daily token limit</div>
            <div className="text-[13px] tabular-nums text-muted-foreground" data-testid="token-limit">
              {used === null ? `${num.format(t.cost.tokenLimit)} tokens` : `${num.format(used)} of ${num.format(t.cost.tokenLimit)} tokens`}
            </div>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Tokens used today" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
            <div className={cn('h-full rounded-full', pct >= 90 ? 'bg-danger' : 'bg-primary')} style={{ width: `${pct}%` }} />
          </div>
          <div className="text-[12px] text-muted-foreground">
            {used === null ? 'Rozi counts tokens from Phase 2, when agents start to run. ' : 'AI work stops when the limit is full. '}
            <Link to="/settings" className="text-primary hover:underline">
              Change the limit in Settings
            </Link>
          </div>
        </CardContent>
      </Card>

      {waiting === 0 ? (
        <EmptyState
          icon={ListChecks}
          title="Nothing needs you now"
          description="When an agent needs a yes from you, or your help, it shows here. Rozi also shows a Windows notification."
          actions={
            <Link to="/settings" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              <Settings /> Check your settings
            </Link>
          }
        />
      ) : (
        <Card>
          <CardContent className="flex items-center justify-between gap-4 p-5">
            <div className="text-sm font-medium">{waiting === 1 ? '1 item needs you' : `${num.format(waiting)} items need you`}</div>
            <Link to={t.approvals ? '/approvals' : '/needs-you'} className={buttonVariants({ size: 'sm' })}>
              Open <ArrowRight />
            </Link>
          </CardContent>
        </Card>
      )}

      <p className="text-[12px] text-muted-foreground" data-testid="setup-summary">
        Earning ways are filtered for {country.success ? nameOf(country.data) : 'no country'} and {t.payoutMethods} payout method
        {t.payoutMethods === 1 ? '' : 's'}.{' '}
        <Link to="/settings" className="text-primary hover:underline">
          Change
        </Link>
      </p>
    </div>
  );
}
