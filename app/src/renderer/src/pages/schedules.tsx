import { CalendarClock, Moon, Pencil, Play, Plus, SkipForward, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Badge, Card, CardContent, Input, Label, PageHeader } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { Switch } from '@renderer/components/ui/switch';
import { call, errorText, on } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { useScrollToFocus } from '@renderer/lib/focus';
import {
  ASK_MINUTES,
  DAY_NAMES,
  daysText,
  JOBS,
  schedulesChannels,
  schedulesEvents,
  type JobId,
  type MissedPolicy,
  type ScheduleView,
  type SchedulesState,
  type SlotState,
  type SlotView,
} from '@shared/ipc/schedules';

/**
 * Schedules page (TASK-095). The owner sets when each job runs. A slot only asks: it runs after the owner's
 * yes here. A slot missed while the PC slept asks again or is skipped, per schedule.
 */

const when = (iso: string | null, timeZone?: string) => {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return iso;
  }
};
const SLOT: Record<SlotState, { label: string; tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' }> = {
  asking: { label: 'Asks you', tone: 'warning' },
  running: { label: 'Running', tone: 'primary' },
  done: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  skipped: { label: 'Skipped', tone: 'neutral' },
  expired: { label: 'No answer', tone: 'neutral' },
};

type Form = { id?: string; name: string; job: JobId; time: string; days: number[]; timeZone: string; missedPolicy: MissedPolicy };

function ScheduleDialog({ form, onClose }: { form: Form | null; onClose: () => void }) {
  const [f, setF] = useState<Form | null>(form);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setF(form);
    setError(null);
  }, [form]);
  if (!f) return null;
  const set = (p: Partial<Form>) => setF({ ...f, ...p });
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await call(schedulesChannels.save, f);
      toast.success(f.id ? 'Schedule saved' : 'Schedule added');
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const job = JOBS.find((j) => j.id === f.job);
  return (
    <Dialog open={!!form} onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent className="w-[min(92vw,520px)]" title={f.id ? 'Change schedule' : 'New schedule'} description="Rozi asks you at each time. It runs only after you say yes.">
        <div className="mt-4 space-y-3" data-testid="schedule-form">
          <div className="space-y-1.5">
            <Label htmlFor="s-name">Name</Label>
            <Input id="s-name" value={f.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} data-testid="schedule-name" />
          </div>
          <div className="space-y-1.5">
            <Label>Job</Label>
            <Select<JobId> ariaLabel="Job" value={f.job} onChange={(v) => set({ job: v })} options={JOBS.filter((j) => !j.devOnly).map((j) => ({ value: j.id, label: j.label, hint: j.ready ? undefined : 'Not built yet' }))} />
            {job ? <p className="text-[12px] text-muted-foreground">{job.note}</p> : null}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="s-time">Time (24 hours)</Label>
              <Input id="s-time" type="time" value={f.time} onChange={(e) => set({ time: e.target.value })} data-testid="schedule-time" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="s-zone">Time zone</Label>
              <Input id="s-zone" value={f.timeZone} maxLength={60} onChange={(e) => set({ timeZone: e.target.value })} data-testid="schedule-zone" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Days</Label>
            <div className="flex flex-wrap gap-1.5" data-testid="schedule-days">
              {DAY_NAMES.map((d, i) => {
                const onDay = f.days.includes(i);
                return (
                  <Button key={d} size="sm" variant={onDay ? 'default' : 'outline'} aria-pressed={onDay} onClick={() => set({ days: onDay ? f.days.filter((x) => x !== i) : [...f.days, i] })} data-testid={`schedule-day-${i}`}>
                    {d}
                  </Button>
                );
              })}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>If the PC slept or Rozi was closed at that time</Label>
            <Select<MissedPolicy>
              ariaLabel="Missed slot"
              value={f.missedPolicy}
              onChange={(v) => set({ missedPolicy: v })}
              options={[
                { value: 'ask', label: 'Ask me when Rozi is back' },
                { value: 'skip', label: 'Skip it, and wait for the next time' },
              ]}
            />
          </div>
          {error ? (
            <p className="text-[13px] text-danger" role="alert" data-testid="schedule-error">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={() => void save()} loading={busy} data-testid="schedule-save">
              Save
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function AskCard({ s, onDone }: { s: SlotView; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (what: 'run' | 'skip') => {
    setBusy(what);
    try {
      await call(what === 'run' ? schedulesChannels.run : schedulesChannels.skip, { id: s.id });
      toast.success(what === 'run' ? `${s.scheduleName} started` : `${s.scheduleName} skipped`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      onDone();
    }
  };
  return (
    <li className="flex flex-wrap items-center gap-3 px-3 py-2.5" data-testid="slot-ask" data-slot={s.id}>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">
          {s.scheduleName} <span className="font-normal text-muted-foreground">· {when(s.slotAt)}</span>
        </div>
        <p className="text-[13px] text-muted-foreground">{s.reason ?? `It is time. Run it now?`} No answer by {when(s.expiresAt)} means it does not run.</p>
      </div>
      <Button size="sm" onClick={() => void act('run')} loading={busy === 'run'} data-testid="slot-run">
        <Play /> Run now
      </Button>
      <Button size="sm" variant="outline" onClick={() => void act('skip')} loading={busy === 'skip'} data-testid="slot-skip">
        <SkipForward /> Skip
      </Button>
    </li>
  );
}

export function SchedulesPage() {
  const [state, setState] = useState<SchedulesState | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [zone, setZone] = useState('Asia/Karachi');
  const focus = useScrollToFocus(state);
  const load = useCallback(() => void call(schedulesChannels.state).then(setState, (e: unknown) => toast.error('Could not load schedules', { description: errorText(e) })), []);
  useEffect(() => {
    load();
    void call(schedulesChannels.zone).then((z) => setZone(z.timeZone), () => undefined);
    const off = on(schedulesEvents.changed, z.unknown(), load);
    window.addEventListener('focus', load);
    return () => {
      off();
      window.removeEventListener('focus', load);
    };
  }, [load]);

  const edit = (s?: ScheduleView) =>
    setForm(s ? { id: s.id, name: s.name, job: s.job as JobId, time: s.time, days: s.days, timeZone: s.timeZone, missedPolicy: s.missedPolicy } : { name: 'Daily backup', job: 'backup', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6], timeZone: zone, missedPolicy: 'ask' });
  const pause = async (s: ScheduleView, paused: boolean) => {
    try {
      await call(schedulesChannels.pause, { id: s.id, paused });
    } catch (e) {
      toast.error(errorText(e));
    }
    load();
  };
  const remove = async (s: ScheduleView) => {
    if (!(await confirm({ title: `Delete "${s.name}"?`, description: 'Its past slots are deleted too.', confirmLabel: 'Delete', tone: 'danger' }))) return;
    try {
      await call(schedulesChannels.remove, { id: s.id });
    } catch (e) {
      toast.error(errorText(e));
    }
    load();
  };

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader
        title="Schedules"
        description="When each job runs. At each time Rozi asks you first. No answer means no run."
        actions={
          <Button onClick={() => edit()} data-testid="schedule-new">
            <Plus /> New schedule
          </Button>
        }
      />
      <Card>
        <CardContent className="flex items-start gap-3 p-4 text-[13px] text-muted-foreground" data-testid="schedules-sleep-note">
          <Moon className="mt-0.5 size-4 shrink-0" />
          <p>
            A sleeping or switched-off PC runs nothing. Rozi must be open, or in the tray. While a run works, Rozi keeps the PC awake, then lets it sleep again. A time missed while the PC slept
            follows the schedule's setting: Rozi asks you, or skips it. It never runs a missed time by itself.
            {state?.keepingAwake ? <span className="ml-1 font-medium text-foreground" data-testid="schedules-awake">A run is keeping the PC awake now.</span> : null}
          </p>
        </CardContent>
      </Card>

      {state?.asking.length ? (
        <section className="space-y-2">
          <h2 className="text-sm font-medium">Waiting for your answer</h2>
          <ul className="divide-y rounded-lg border border-warning/40" data-testid="slots-asking">
            {state.asking.map((s) => (
              <AskCard key={s.id} s={s} onDone={load} />
            ))}
          </ul>
          <p className="text-[12px] text-muted-foreground">Each question waits {ASK_MINUTES} minutes.</p>
        </section>
      ) : null}

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Schedules</h2>
        {!state ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : !state.schedules.length ? (
          <p className="text-sm text-muted-foreground" data-testid="schedules-empty">
            No schedules yet. Add one with New schedule.
          </p>
        ) : (
          <ul className="divide-y rounded-lg border" data-testid="schedules">
            {state.schedules.map((s) => (
              <li key={s.id} className={cn('flex flex-wrap items-center gap-3 px-3 py-2.5', s.paused && 'opacity-70')} data-testid="schedule-row" data-schedule={s.id}>
                <CalendarClock className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{s.name}</span>
                    {!s.jobReady ? <Badge tone="neutral">Not built yet</Badge> : null}
                    {s.paused ? <Badge tone="neutral" data-testid="schedule-paused">Paused</Badge> : null}
                  </div>
                  <p className="text-[13px] text-muted-foreground" data-testid="schedule-detail">
                    {s.jobLabel} · {daysText(s.days)} at {s.time} ({s.timeZone}) · missed: {s.missedPolicy === 'ask' ? 'ask me' : 'skip'} ·{' '}
                    {s.paused ? 'no next time' : `next ${when(s.nextRunAt, s.timeZone)}`}
                    {s.lastSlot ? ` · last: ${SLOT[s.lastSlot.state].label.toLowerCase()}` : ''}
                  </p>
                </div>
                <Switch checked={!s.paused} onChange={(v) => void pause(s, !v)} ariaLabel={`${s.paused ? 'Resume' : 'Pause'} ${s.name}`} />
                <Button size="sm" variant="ghost" onClick={() => edit(s)} aria-label={`Change ${s.name}`} data-testid="schedule-edit">
                  <Pencil />
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void remove(s)} aria-label={`Delete ${s.name}`} data-testid="schedule-delete">
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {state?.recent.length ? (
        <section className="space-y-2">
          <h2 className="text-sm font-medium">Recent times</h2>
          <ul className="divide-y rounded-lg border text-[13px]" data-testid="slots-recent">
            {state.recent.map((s) => (
              <li
                key={s.id}
                className={cn('flex flex-wrap items-center gap-2 px-3 py-2', focus === s.id && 'bg-primary/10 ring-2 ring-primary ring-inset')}
                data-testid="slot-row"
                data-state={s.state}
                data-focus-id={s.id}
              >
                <Badge tone={SLOT[s.state].tone}>{SLOT[s.state].label}</Badge>
                <span className="font-medium">{s.scheduleName}</span>
                <span className="text-muted-foreground">{when(s.slotAt)}</span>
                {s.missed ? <Badge tone="warning">Missed</Badge> : null}
                <span className="min-w-0 flex-1 truncate text-muted-foreground" title={s.result ?? s.reason ?? ''}>
                  {s.result ?? s.reason ?? ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <ScheduleDialog form={form} onClose={() => (setForm(null), load())} />
    </div>
  );
}
