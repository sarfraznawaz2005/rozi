import { Link } from '@tanstack/react-router';
import { Square } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { Badge, Card, CardContent, PageHeader } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { agentsChannels, agentsEvents, type AgentRow, type AgentsOverview } from '@shared/ipc/agents';

/**
 * Agents and Budget (TASK-102): the agents, today's token use against the limits, each paid key's money cap,
 * AI providers at a limit, and the runs that work now. Live: it updates when a run changes, and every 5 seconds.
 */

const num = (n: number) => n.toLocaleString('en-US');
const usd = (n: number) => `$${n.toFixed(2)}`;
const KIND = { session: 'session limit', weekly: 'weekly limit', rate: 'rate limit' } as const;

/** Known cost, or "price unknown" when some paid calls have no price. A null price is never shown as $0. */
const cost = (usdToday: number, unpriced: number, used: boolean) => {
  if (!used) return '-';
  if (unpriced > 0) return usdToday > 0 ? `${usd(usdToday)} + price unknown` : 'price unknown';
  return usd(usdToday);
};

function Bar({ used, reserved, limit }: { used: number; reserved: number; limit: number }) {
  const u = Math.min(100, (used / Math.max(1, limit)) * 100);
  const r = Math.min(100 - u, (reserved / Math.max(1, limit)) * 100);
  return (
    <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
      <div className={cn('h-full', u >= 100 ? 'bg-danger' : u >= 80 ? 'bg-warning' : 'bg-primary')} style={{ width: `${u}%` }} />
      <div className="h-full bg-primary/35" style={{ width: `${r}%` }} />
    </div>
  );
}

function status(a: AgentRow) {
  if (a.working) return <Badge tone="primary">Working ({a.working})</Badge>;
  if (a.waiting) return <Badge tone="warning">Waits for you ({a.waiting})</Badge>;
  if (a.notBuilt) return <Badge tone="neutral">Not built yet ({a.notBuilt})</Badge>;
  return <Badge tone="success">Ready</Badge>;
}

export function AgentsPage() {
  const [o, setO] = useState<AgentsOverview | null>(null);
  const load = useCallback(() => void call(agentsChannels.overview).then(setO, (e: unknown) => toast.error('Could not load agents', { description: errorText(e) })), []);
  useEffect(() => {
    load();
    const off = on(agentsEvents.changed, z.unknown(), load);
    const t = setInterval(load, 5000);
    return () => {
      off();
      clearInterval(t);
    };
  }, [load]);

  const stop = async (id: string) => {
    try {
      await call(agentsChannels.stop, { id });
      toast.success('Stopping the run');
    } catch (e) {
      toast.error(errorText(e));
    }
    load();
  };

  if (!o) return <div className="mx-auto max-w-5xl text-sm text-muted-foreground">Loading…</div>;
  const b = o.budget;
  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader title="Agents and Budget" description="Your agents, today's token use, the limits, and the money cap of each paid key. Updates live." />

      <div className="grid gap-4 md:grid-cols-2">
        <Card data-testid="budget-card">
          <CardContent className="space-y-3 p-5">
            <div className="flex items-baseline justify-between">
              <div className="text-sm font-semibold">Tokens today</div>
              <Link to="/settings" className="text-[12px] text-primary hover:underline">
                Change the limits
              </Link>
            </div>
            <div className="text-2xl font-semibold tabular-nums" data-testid="tokens-used" data-used={b.used} data-limit={b.dailyLimit}>
              {num(b.used)} <span className="text-sm font-normal text-muted-foreground">of {num(b.dailyLimit)}</span>
            </div>
            <Bar used={b.used} reserved={b.reserved} limit={b.dailyLimit} />
            <div className="grid grid-cols-3 gap-2 text-[12px] text-muted-foreground">
              <div>
                Held for running work: <span className="text-foreground tabular-nums" data-testid="tokens-reserved">{num(b.reserved)}</span>
              </div>
              <div>
                Left today: <span className="text-foreground tabular-nums" data-testid="tokens-left">{num(b.left)}</span>
              </div>
              <div>
                Limit per run: <span className="text-foreground tabular-nums">{num(b.runLimit)}</span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card data-testid="caps-card">
          <CardContent className="space-y-3 p-5">
            <div className="flex items-baseline justify-between">
              <div className="text-sm font-semibold">Money caps today</div>
              <Link to="/providers" className="text-[12px] text-primary hover:underline">
                Change a cap
              </Link>
            </div>
            {o.keys.length === 0 ? (
              <div className="text-sm text-muted-foreground">No paid key. Free providers and the Claude subscription cost no extra money.</div>
            ) : (
              o.keys.map((k) => (
                <div key={k.id} className="space-y-1" data-testid="cap-row" data-key={k.name}>
                  <div className="flex justify-between text-sm">
                    <span className="font-medium">{k.name}</span>
                    <span className={cn('tabular-nums', k.reached && 'text-danger')}>
                      {usd(k.spentUsd)} of {usd(k.capUsd)}
                      {k.reached ? ' (cap reached: paid work stopped)' : ''}
                    </span>
                  </div>
                  <Bar used={k.spentUsd} reserved={0} limit={k.capUsd} />
                </div>
              ))
            )}
            {o.limits.map((l) => (
              <div key={l.providerId} className="text-[13px] text-warning" data-testid="limit-row">
                {l.providerName} is at its {KIND[l.kind]} until {new Date(l.until).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card data-testid="live-card">
        <CardContent className="space-y-2 p-5">
          <div className="text-sm font-semibold">Working now</div>
          {o.live.length === 0 ? (
            <div className="text-sm text-muted-foreground" data-testid="live-none">
              No agent run is working now.{o.queued ? ` ${o.queued} wait${o.queued === 1 ? 's' : ''} in the queue.` : ''}
            </div>
          ) : (
            o.live.map((r) => (
              <div key={r.id} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm" data-testid="live-run" data-run={r.id}>
                <Badge tone="primary">{r.agent}</Badge>
                <div className="min-w-0 flex-1 truncate">{r.title}</div>
                <div className="text-[12px] tabular-nums text-muted-foreground">
                  step {r.steps}, {num(r.usedTokens)} of {num(r.tokenLimit)} tokens
                </div>
                <Button size="sm" variant="danger-ghost" onClick={() => void stop(r.id)} data-testid="live-stop">
                  <Square />
                  Stop
                </Button>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          <table className="w-full text-sm" data-testid="agents-table">
            <thead>
              <tr className="border-b text-left text-[12px] text-muted-foreground">
                <th className="px-4 py-2 font-medium">Agent</th>
                <th className="px-2 py-2 font-medium">Status</th>
                <th className="px-2 py-2 text-right font-medium">Skills</th>
                <th className="px-2 py-2 text-right font-medium">Runs today</th>
                <th className="px-2 py-2 text-right font-medium">Tokens today</th>
                <th className="px-4 py-2 text-right font-medium">Cost today</th>
              </tr>
            </thead>
            <tbody>
              {o.agents.map((a) => (
                <tr key={a.name} className="border-b last:border-b-0" data-testid="agent-row" data-agent={a.name} data-tokens={a.tokensToday}>
                  <td className="px-4 py-2">
                    <div className="font-medium">{a.label}</div>
                    <div className="text-[12px] text-muted-foreground">{a.job}</div>
                  </td>
                  <td className="px-2 py-2">{status(a)}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{a.skills}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{a.runsToday}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{a.tokensToday ? num(a.tokensToday) : '-'}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{cost(a.usdToday, a.unpricedToday, a.tokensToday > 0)}</td>
                </tr>
              ))}
              <tr className="bg-muted/40" data-testid="other-row" data-tokens={o.other.tokens}>
                <td className="px-4 py-2">
                  <div className="font-medium">Other AI use</div>
                  <div className="text-[12px] text-muted-foreground">Local Services work and key tests, outside agent runs.</div>
                </td>
                <td className="px-2 py-2" />
                <td className="px-2 py-2" />
                <td className="px-2 py-2 text-right tabular-nums">{o.other.calls} calls</td>
                <td className="px-2 py-2 text-right tabular-nums">{o.other.tokens ? num(o.other.tokens) : '-'}</td>
                <td className="px-4 py-2 text-right tabular-nums">{cost(o.other.usdToday, o.other.unpricedToday, o.other.tokens > 0)}</td>
              </tr>
            </tbody>
          </table>
        </CardContent>
      </Card>
    </div>
  );
}
