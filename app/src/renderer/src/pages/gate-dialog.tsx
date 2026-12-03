import { Check, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Input, Label, Textarea } from '@renderer/components/ui/primitives';
import { call, errorText } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { GATE_DEMAND_DAYS, GATE_DEMAND_LINKS, GATE_MAX_HUMAN_MINUTES, gatesChannels, type GatedService, type GateView } from '@shared/ipc/gates';

/**
 * Quick earning gate check (TASK-089). The owner enters what code cannot know: the minutes for one trial
 * job, whether it goes online for $0, and three live priced listings. Rozi checks the nine rules and
 * records the result. A fail keeps the service off.
 */
export function GateDialog({ service, onOpenChange }: { service: GatedService | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<GateView | null>(null);
  const [minutes, setMinutes] = useState('');
  const [free, setFree] = useState(false);
  const [links, setLinks] = useState('');
  const [seen, setSeen] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!service) return;
    setView(null);
    setError(null);
    call(gatesChannels.get, { service }).then((v) => {
      setView(v);
      const i = v.record?.input;
      setMinutes(i?.humanMinutes ? String(i.humanMinutes) : '');
      setFree(i?.freeToPublish ?? false);
      setLinks(i?.demandLinks.join('\n') ?? '');
      setSeen(i?.demandSeenOn ?? '');
    }, (e) => setError(errorText(e)));
  }, [service]);

  const check = async () => {
    if (!service) return;
    const m = minutes.trim() ? Number(minutes.trim()) : null;
    if (m !== null && (!Number.isInteger(m) || m < 1)) return setError('Enter the minutes as a whole number, for example 45.');
    setBusy(true);
    setError(null);
    try {
      const v = await call(gatesChannels.check, {
        service,
        input: { humanMinutes: m, freeToPublish: free, demandLinks: links.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), demandSeenOn: seen || null },
      });
      setView(v);
      if (v.passed) toast.success(`${v.label} passed the gate. It is on.`);
      else toast.message('Gate result recorded. The service stays off.');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!service} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(94vw,760px)]" title={`Quick earning gate: ${view?.label ?? ''}`} description="This service is off until it passes all nine rules. Unknown counts as a fail.">
        {!view ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5" data-testid="gate">
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="g-min">Rule 1: your minutes for one trial site</Label>
                <Input id="g-min" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder="Not timed yet" data-testid="gate-minutes" />
                <p className="text-[12px] text-muted-foreground">
                  Time all your work for one site: the talk with the shop, the facts, the check, putting it online, and teaching the shop. The limit is {GATE_MAX_HUMAN_MINUTES} minutes.
                </p>
              </div>
              <Checkbox checked={free} onChange={setFree} data-testid="gate-free">
                <span className="text-[13px]">Rule 4: the site goes online with no money paid first (free hosting, no paid domain).</span>
              </Checkbox>
              <div className="space-y-1.5">
                <Label htmlFor="g-links">Rule 5: links to {GATE_DEMAND_LINKS} live priced listings or job posts, one per line</Label>
                <Textarea id="g-links" rows={4} value={links} onChange={(e) => setLinks(e.target.value)} placeholder="https://www.olx.com.pk/item/..." data-testid="gate-links" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="g-seen">The day you saw them (at most {GATE_DEMAND_DAYS} days ago)</Label>
                <Input id="g-seen" type="date" value={seen} onChange={(e) => setSeen(e.target.value)} data-testid="gate-seen" />
              </div>
              {error ? (
                <p className="text-[13px] text-danger" role="alert">
                  {error}
                </p>
              ) : null}
              <Button onClick={() => void check()} loading={busy} data-testid="gate-check">
                Check and record
              </Button>
            </div>
            <div className="space-y-2">
              <div className={cn('rounded-md border p-2.5 text-[13px] font-medium', view.passed ? 'border-success/40 text-success' : 'border-danger/40 text-danger')} data-testid="gate-result">
                {view.record ? (view.passed ? 'Passed. The service is on.' : 'Not passed. The service stays off.') : 'Never checked. The service is off.'}
                {view.record ? <span className="block text-[12px] font-normal text-muted-foreground">Recorded {new Date(view.record.checkedAt).toLocaleString('en-GB')}</span> : null}
              </div>
              <ol className="space-y-1.5" data-testid="gate-rules">
                {view.rules.map((r) => (
                  <li key={r.n} className="flex gap-2 text-[13px]" data-testid="gate-rule" data-pass={r.pass}>
                    {r.pass ? <Check className="mt-0.5 size-4 shrink-0 text-success" /> : <X className="mt-0.5 size-4 shrink-0 text-danger" />}
                    <span>
                      <span className="font-medium">
                        {r.n}. {r.title}
                      </span>
                      <span className="block text-muted-foreground">{r.note}</span>
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
