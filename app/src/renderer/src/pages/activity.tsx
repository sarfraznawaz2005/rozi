import { ChevronLeft, ChevronRight, ScrollText } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { EmptyState, Segmented } from '@renderer/components/ui/misc';
import { Badge, Card, CardContent, PageHeader } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { call, errorText, on } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { activityChannels, activityEvents, type ActivityEntry, type ActivityFacets, type ActivityKind, type DaySummary } from '@shared/ipc/activity';

/**
 * Activity Log (TASK-099) with the daily summary (TASK-103). Every action of the agents, the scheduler, the
 * owner and Rozi, newest first, with its way and platform. Nothing here can be changed or deleted.
 */

const ALL = '__all';
const KIND: Record<ActivityKind, string> = { run: 'Run', tool: 'Tool', slot: 'Schedule', answer: 'Answer', stop_all: 'Stop all', recovery: 'Recovery', way: 'Earning way', credential: 'Credential', browser: 'Browser' };
const OUTCOME = { ok: 'success', failed: 'danger', stopped: 'warning', waiting: 'primary' } as const;

const p2 = (n: number) => String(n).padStart(2, '0');
const dayOf = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const shiftDay = (day: string, by: number) => {
  const [y, m, d] = day.split('-').map(Number);
  return dayOf(new Date(y!, m! - 1, d! + by));
};
const dayText = (day: string) => {
  const today = dayOf(new Date());
  if (day === today) return 'Today';
  if (day === shiftDay(today, -1)) return 'Yesterday';
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
};
const time = (iso: string, withDay: boolean) =>
  new Date(iso).toLocaleString('en-GB', withDay ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false } : { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function SummaryCard({ day, summary, onDay }: { day: string; summary: DaySummary | null; onDay: (d: string) => void }) {
  const today = dayOf(new Date());
  return (
    <Card data-testid="day-summary">
      <CardContent className="space-y-3 p-5">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold" data-testid="summary-day" data-day={day}>
              Daily summary: {dayText(day)}
            </div>
            <div className="text-[12px] text-muted-foreground">What happened and what it cost. Made from Rozi's records, with no AI.</div>
          </div>
          <div className="flex gap-1">
            <Button size="icon-sm" variant="outline" aria-label="Day before" onClick={() => onDay(shiftDay(day, -1))} data-testid="summary-prev">
              <ChevronLeft />
            </Button>
            <Button size="icon-sm" variant="outline" aria-label="Next day" disabled={day >= today} onClick={() => onDay(shiftDay(day, 1))} data-testid="summary-next">
              <ChevronRight />
            </Button>
          </div>
        </div>
        {summary ? (
          <>
            <ul className="space-y-1 text-sm">
              {summary.lines.map((l) => (
                <li key={l} data-testid="summary-line">
                  {l}
                </li>
              ))}
            </ul>
            {summary.ai.byProvider.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {summary.ai.byProvider.map((p) => (
                  <Badge key={`${p.name}-${p.billing}`} tone="neutral" data-testid="summary-provider">
                    {p.name}: {p.calls} call{p.calls === 1 ? '' : 's'}, {p.tokens.toLocaleString('en-US')} tokens{p.billing === 'api' ? `, $${p.usd.toFixed(2)}` : p.billing === 'unknown' ? ', price unknown' : `, ${p.billing}`}
                  </Badge>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="text-sm text-muted-foreground">Loading…</div>
        )}
      </CardContent>
    </Card>
  );
}

function Row({ e, withDay }: { e: ActivityEntry; withDay: boolean }) {
  return (
    <div className="flex items-start gap-3 border-b px-4 py-2.5 text-sm last:border-b-0" data-testid="activity-row" data-kind={e.kind} data-actor={e.actor} data-run={e.runId ?? ''} data-outcome={e.outcome ?? ''}>
      <div className="w-[118px] shrink-0 pt-0.5 font-mono text-[12px] text-muted-foreground">{time(e.at, withDay)}</div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">{e.actor}</Badge>
          <Badge tone={e.outcome ? OUTCOME[e.outcome] : 'neutral'}>{KIND[e.kind]}</Badge>
          {e.way && <Badge tone="primary">Way: {e.way}</Badge>}
          {e.platform && <Badge tone="primary">{e.platform}</Badge>}
        </div>
        <div className={cn('break-words', e.outcome === 'failed' && 'text-danger')} data-testid="activity-summary">
          {e.summary}
        </div>
      </div>
    </div>
  );
}

export function ActivityPage() {
  const [day, setDay] = useState(() => dayOf(new Date()));
  const [scope, setScope] = useState<'day' | 'all'>('day');
  const [actor, setActor] = useState(ALL);
  const [kind, setKind] = useState(ALL);
  const [way, setWay] = useState(ALL);
  const [platform, setPlatform] = useState(ALL);
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [more, setMore] = useState(false);
  const [facets, setFacets] = useState<ActivityFacets>({ actors: [], ways: [], platforms: [] });
  const [summary, setSummary] = useState<DaySummary | null>(null);

  const query = useCallback(
    (before?: string) => ({
      day: scope === 'day' ? day : undefined,
      actor: actor === ALL ? undefined : actor,
      kind: kind === ALL ? undefined : (kind as ActivityKind),
      way: way === ALL ? undefined : way,
      platform: platform === ALL ? undefined : platform,
      before,
      limit: 100,
    }),
    [day, scope, actor, kind, way, platform],
  );

  const load = useCallback(() => {
    void call(activityChannels.list, query()).then(
      (p) => {
        setEntries(p.entries);
        setMore(p.more);
        setFacets(p.facets);
      },
      (e: unknown) => toast.error('Could not load the Activity Log', { description: errorText(e) }),
    );
    void call(activityChannels.summary, { day }).then(setSummary, () => setSummary(null));
  }, [query, day]);

  useEffect(() => {
    load();
    const off = on(activityEvents.changed, z.unknown(), load);
    return off;
  }, [load]);

  const showMore = async () => {
    const last = entries.at(-1);
    if (!last) return;
    try {
      const p = await call(activityChannels.list, query(last.at));
      setEntries([...entries, ...p.entries]);
      setMore(p.more);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  const opts = (list: string[], all: string) => [{ value: ALL, label: all }, ...list.map((v) => ({ value: v, label: v }))];

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader title="Activity Log" description="What each agent, the scheduler, you and Rozi did, with the way and the time. Nothing here can be changed or deleted." />
      <SummaryCard day={day} summary={summary} onDay={setDay} />
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          ariaLabel="Days"
          value={scope}
          onChange={setScope}
          options={[
            { value: 'day', label: dayText(day) },
            { value: 'all', label: 'All days' },
          ]}
        />
        <div className="w-40">
          <Select ariaLabel="Who" value={actor} onChange={setActor} options={opts(facets.actors, 'Everyone')} />
        </div>
        <div className="w-36">
          <Select ariaLabel="What" value={kind} onChange={setKind} options={[{ value: ALL, label: 'Every action' }, ...Object.entries(KIND).map(([value, label]) => ({ value, label }))]} />
        </div>
        <div className="w-40">
          <Select ariaLabel="Way" value={way} onChange={setWay} options={opts(facets.ways, 'Every way')} />
        </div>
        <div className="w-40">
          <Select ariaLabel="Platform" value={platform} onChange={setPlatform} options={opts(facets.platforms, 'Every platform')} />
        </div>
      </div>
      {entries.length === 0 ? (
        <EmptyState icon={ScrollText} title="Nothing here" description={scope === 'day' ? 'Nothing was done on this day with these filters.' : 'Nothing was done yet with these filters.'} />
      ) : (
        <Card>
          <CardContent className="p-0" data-testid="activity-list">
            {entries.map((e) => (
              <Row key={e.id} e={e} withDay={scope === 'all'} />
            ))}
          </CardContent>
        </Card>
      )}
      {more && (
        <div className="flex justify-center">
          <Button variant="outline" onClick={() => void showMore()} data-testid="activity-more">
            Show more
          </Button>
        </div>
      )}
    </div>
  );
}
