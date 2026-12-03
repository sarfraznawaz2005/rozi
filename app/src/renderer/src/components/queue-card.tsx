import { Clock, CreditCard } from 'lucide-react';
import { useEffect } from 'react';
import { Button } from '@renderer/components/ui/button';
import { Card, CardContent } from '@renderer/components/ui/primitives';
import { useQueue } from '@renderer/stores/queue';

const when = (iso: string) => new Date(iso).toLocaleString('en', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const KIND = { session: 'session limit', weekly: 'weekly limit', rate: 'rate limit' } as const;

/**
 * AI limits and the run queue (PLAN section 9, "Rate limits"): which provider is at a limit,
 * when work can go on, and runs that wait for the owner's OK to use a paid key.
 * Shows nothing when there is nothing to show.
 */
export function QueueCard() {
  const { status, error, load, watch, consent } = useQueue();
  useEffect(() => {
    void load();
    return watch();
  }, [load, watch]);

  const asks = status?.entries.filter((e) => e.state === 'needs_consent') ?? [];
  const paused = status?.entries.filter((e) => e.state === 'paused') ?? [];
  const limits = status?.limits ?? [];
  if (!asks.length && !paused.length && !limits.length) return error ? <p className="text-[12px] text-danger">{error}</p> : null;

  return (
    <Card data-testid="queue-card">
      <CardContent className="space-y-4 p-5">
        {limits.map((l) => (
          <div key={l.providerId} className="flex items-start gap-3 text-sm" data-testid="limit-row">
            <Clock className="mt-0.5 size-4 text-muted-foreground" />
            <div>
              <div className="font-medium">
                {l.providerName} reached its {KIND[l.kind]}.
              </div>
              <div className="text-[13px] text-muted-foreground">Work can go on at {when(l.until)}. Rozi starts it again by itself then.</div>
            </div>
          </div>
        ))}
        {paused.length > 0 && <div className="text-[13px] text-muted-foreground">{paused.length === 1 ? '1 run waits for the limit to end.' : `${paused.length} runs wait for the limit to end.`}</div>}
        {asks.map((e) => (
          <div key={e.id} className="rounded-lg border border-primary/40 bg-primary-soft/40 p-4" data-testid="consent-row">
            <div className="flex items-start gap-3">
              <CreditCard className="mt-0.5 size-4 text-primary" />
              <div className="space-y-1">
                <div className="text-sm font-medium">
                  Use {e.paidProvider} for one {e.agent} run?
                </div>
                <div className="text-[13px] text-muted-foreground">
                  It costs money. If you say no, the run waits{e.until ? ` until ${when(e.until)}` : ''} and then runs at no extra cost.
                </div>
              </div>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={() => void consent(e.id, false)} data-testid="consent-no">
                No, wait
              </Button>
              <Button size="sm" onClick={() => void consent(e.id, true)} data-testid="consent-yes">
                Yes, for this run
              </Button>
            </div>
          </div>
        ))}
        {error && <p className="text-[12px] text-danger">{error}</p>}
      </CardContent>
    </Card>
  );
}
