import { CircleStop, ListChecks, Minus, MessageCircle, Pause, Play, RotateCcw, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { Badge, Card, CardContent } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { ordersEvents } from '@shared/ipc/orders';
import { GateDialog } from './gate-dialog';
import { isGated, type GatedService } from '@shared/ipc/gates';
import { KILL_CONVERSATIONS, KILL_DAYS, servicesChannels, type ServiceState, type ServiceStatus } from '@shared/ipc/services';

/**
 * Kill rule (TASK-076): each service gets 7 days or 10 conversations to find a paying customer.
 * When the rule fires, the owner pauses or retires the service, or tries again with a new ad.
 * Paused and retired services leave the New order list and the Sales Kit.
 * A service that has not passed the quick earning gate (TASK-089) is off: it is not offered at all.
 */

const STATE: Record<ServiceState, { label: string; tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' }> = {
  not_started: { label: 'Not started', tone: 'neutral' },
  trying: { label: 'Trying', tone: 'primary' },
  earning: { label: 'Earning', tone: 'success' },
  kill: { label: 'Kill rule', tone: 'danger' },
  paused: { label: 'Paused', tone: 'neutral' },
  retired: { label: 'Retired', tone: 'neutral' },
  off: { label: 'Off: gate', tone: 'warning' },
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const rs = (n: number) => `Rs ${n.toLocaleString('en')}`;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** Service statuses, live: they load again on every order or trial change, and on window focus. */
export function useServiceStatus(): { list: ServiceStatus[] | null; reload: () => void } {
  const [list, setList] = useState<ServiceStatus[] | null>(null);
  const reload = useCallback(() => void call(servicesChannels.list).then(setList, (err: unknown) => toast.error('Could not check the services', { description: errorText(err) })), []);
  useEffect(() => {
    reload();
    const off = on(ordersEvents.changed, z.unknown(), reload);
    window.addEventListener('focus', reload);
    return () => {
      off();
      window.removeEventListener('focus', reload);
    };
  }, [reload]);
  return { list, reload };
}

/** Services that are paused, retired, or off (quick earning gate). */
export const stoppedServices = (list: ServiceStatus[] | null): Set<string> =>
  new Set((list ?? []).filter((s) => s.state === 'paused' || s.state === 'retired' || s.state === 'off').map((s) => s.service));

function detail(s: ServiceStatus): string {
  switch (s.state) {
    case 'not_started':
      return 'Not offered yet. Start it when you post its first ad. The first order starts it too.';
    case 'trying':
      return `Day ${s.days} of ${KILL_DAYS}. ${s.conversations} of ${KILL_CONVERSATIONS} conversations (${plural(s.chats, 'chat')}, ${plural(s.orders, 'order')}). No paying customer yet.`;
    case 'earning':
      return `${rs(s.paidPkr)} paid since ${day(s.startedAt!)}. This service passed the kill rule.`;
    case 'kill':
      return `${s.reason} Stop it, or try again with a new ad and price.`;
    case 'paused':
      return `Paused on ${day(s.stoppedAt!)}. It is not in the New order list or the Sales Kit.`;
    case 'retired':
      return `Retired on ${day(s.stoppedAt!)}. It is not in the New order list or the Sales Kit.`;
    case 'off':
      return `${s.reason ?? 'Off.'} It is not in the New order list or the Sales Kit.`;
  }
}

function ServiceRow({ s, onChange, onGate }: { s: ServiceStatus; onChange: (n: ServiceStatus) => void; onGate: (service: GatedService) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (name: string, fn: () => Promise<ServiceStatus>) => {
    setBusy(name);
    try {
      onChange(await fn());
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(null);
    }
  };
  const start = () => act('start', () => call(servicesChannels.start, { service: s.service }));
  const chat = (delta: 1 | -1) => act(delta > 0 ? 'chat' : 'unchat', () => call(servicesChannels.chat, { service: s.service, delta }));
  const stop = (how: 'paused' | 'retired') => act(how, () => call(servicesChannels.stop, { service: s.service, how }));
  const st = STATE[s.state];

  return (
    <li className={cn('flex flex-wrap items-center gap-3 px-3 py-2.5', s.state === 'kill' && 'bg-danger-soft')} data-testid="service-row" data-service={s.service} data-state={s.state}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{s.label}</span>
          <Badge tone={st.tone} data-testid="service-state">
            {st.label}
          </Badge>
        </div>
        <p className={cn('text-[13px]', s.state === 'kill' ? 'text-danger' : 'text-muted-foreground')} data-testid="service-detail">
          {detail(s)}
        </p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {s.state === 'trying' ? (
          <>
            <Button size="sm" variant="outline" onClick={() => void chat(1)} loading={busy === 'chat'} title="Someone asked about this service and did not buy" data-testid="service-chat">
              <MessageCircle /> +1 chat
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void chat(-1)} loading={busy === 'unchat'} disabled={s.chats === 0} aria-label="One chat less" data-testid="service-chat-minus">
              <Minus />
            </Button>
          </>
        ) : null}
        {s.state === 'trying' || s.state === 'earning' || s.state === 'kill' ? (
          <Button size="sm" variant="outline" onClick={() => void stop('paused')} loading={busy === 'paused'} data-testid="service-pause">
            <Pause /> Pause
          </Button>
        ) : null}
        {s.state === 'kill' || s.state === 'paused' ? (
          <Button size="sm" variant="outline" onClick={() => void stop('retired')} loading={busy === 'retired'} data-testid="service-retire">
            <CircleStop /> Retire
          </Button>
        ) : null}
        {isGated(s.service) ? (
          <Button size="sm" variant={s.state === 'off' ? 'default' : 'outline'} onClick={() => onGate(s.service as GatedService)} data-testid="service-gate">
            <ListChecks /> Gate check
          </Button>
        ) : null}
        {s.state === 'not_started' ? (
          <Button size="sm" onClick={() => void start()} loading={busy === 'start'} data-testid="service-start">
            <Play /> Start
          </Button>
        ) : s.state === 'kill' || s.state === 'paused' || s.state === 'retired' ? (
          <Button size="sm" variant={s.state === 'kill' ? 'outline' : 'default'} onClick={() => void start()} loading={busy === 'start'} data-testid="service-retry">
            <RotateCcw /> {s.state === 'kill' ? 'Try again' : 'Start again'}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function ServicesPanel() {
  const { list, reload } = useServiceStatus();
  const [rows, setRows] = useState<ServiceStatus[] | null>(null);
  const [gate, setGate] = useState<GatedService | null>(null);
  useEffect(() => setRows(list), [list]);
  if (!rows) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return (
    <div className="space-y-3" data-testid="services">
      <p className="text-[13px] text-muted-foreground">
        Each service gets {KILL_DAYS} days or {KILL_CONVERSATIONS} conversations to find a paying customer. Click +1 chat when someone asks and does not buy. Each order counts as one
        conversation. When the kill rule fires, pause or retire the service, or try again with a new ad.
      </p>
      <ul className="divide-y rounded-lg border">
        {rows.map((s) => (
          <ServiceRow key={s.service} s={s} onGate={setGate} onChange={(n) => (setRows((all) => all && all.map((x) => (x.service === n.service ? n : x))), reload())} />
        ))}
      </ul>
      <GateDialog service={gate} onOpenChange={(o) => (o ? undefined : (setGate(null), reload()))} />
    </div>
  );
}

/** On the Orders view: the services where the kill rule fired. */
export function KillRuleBanner({ list, onOpen }: { list: ServiceStatus[] | null; onOpen: () => void }) {
  const hit = (list ?? []).filter((s) => s.state === 'kill');
  if (!hit.length) return null;
  return (
    <Card className="border-danger/40" data-testid="kill-banner">
      <CardContent className="flex items-start gap-3 p-4">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-danger" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{hit.length === 1 ? 'A service hit the kill rule' : `${hit.length} services hit the kill rule`}</div>
          <p className="text-[13px] text-muted-foreground" data-testid="kill-banner-names">
            {hit.map((s) => `${s.label}: ${s.reason}`).join(' ')} Pause or retire {hit.length === 1 ? 'it' : 'them'}, or try again.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={onOpen} data-testid="kill-banner-open">
          See services
        </Button>
      </CardContent>
    </Card>
  );
}
