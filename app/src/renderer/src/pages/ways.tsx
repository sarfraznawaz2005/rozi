import { Ban, Check, FlaskConical, Pause, Play, RotateCcw, ScrollText, Search } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { confirm } from '@renderer/components/ui/confirm';
import { Badge, Card, CardContent, Input, PageHeader, Textarea } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { Switch } from '@renderer/components/ui/switch';
import { useScrollToFocus } from '@renderer/lib/focus';
import { call, errorText, on } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { useSettings } from '@renderer/stores/settings';
import { scamCheck } from '@shared/scam/guard';
import { waysChannels, waysEvents, type WayView } from '@shared/ipc/ways';
import { CATEGORY_LABEL, type WayCategory } from '@shared/ways/catalog';
import type { PolicyCheckView } from '@shared/ways/policy';

/**
 * Earning Ways page (TASK-111, with TASK-112 readiness and TASK-113 rechecks). Every way in the catalog, with
 * the reason it shows or not for the owner's country and payout methods. The owner turns ways on and off,
 * pauses, retires and brings them back. Only ways that are on and not paused run, and each run still asks.
 */

type View = 'usable' | 'on' | 'test' | 'hidden' | 'retired' | 'all';
const VIEWS: { value: View; label: string }[] = [
  { value: 'usable', label: 'You can use' },
  { value: 'on', label: 'On' },
  { value: 'test', label: 'Needs a test' },
  { value: 'hidden', label: 'Hidden or blocked' },
  { value: 'retired', label: 'Retired' },
  { value: 'all', label: 'All ways' },
];
const STATUS_TONE = { verified: 'success', reported: 'primary', 'test-needed': 'warning', blocked: 'danger' } as const;

const inView = (v: WayView, view: View) => {
  const retired = v.way.state === 'retired';
  if (view === 'all') return true;
  if (view === 'retired') return retired;
  if (retired) return false;
  if (view === 'usable') return v.gate.shows;
  if (view === 'on') return v.way.enabled;
  if (view === 'test') return v.gate.shows && v.gate.needsTest;
  return !v.gate.shows;
};

export function WaysPage() {
  const [list, setList] = useState<WayView[] | null>(null);
  const [view, setView] = useState<View>('usable');
  const [category, setCategory] = useState<WayCategory | 'any'>('any');
  const [q, setQ] = useState('');
  const settings = useSettings((s) => s.settings);

  const load = useCallback(() => {
    call(waysChannels.list).then(
      (r) => setList(r.ways),
      (e) => toast.error(errorText(e)),
    );
  }, []);
  // The list depends on the country, payout methods and AI images: load again when Settings change.
  useEffect(() => load(), [load, settings]);
  useEffect(() => on(waysEvents.changed, z.unknown(), load), [load]);
  const focus = useScrollToFocus(list);

  const replace = (v: WayView) => setList((l) => l?.map((x) => (x.way.id === v.way.id ? v : x)) ?? null);
  const run = async (p: Promise<WayView>, ok?: string) => {
    try {
      replace(await p);
      if (ok) toast.success(ok);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  const shown = useMemo(() => {
    const words = q.trim().toLowerCase();
    return (list ?? [])
      .filter((v) => (focus && v.way.id === focus) || inView(v, view))
      .filter((v) => category === 'any' || v.way.category === category)
      .filter((v) => !words || `${v.way.name} ${v.way.summary} ${v.gate.reason}`.toLowerCase().includes(words))
      .sort((a, b) => Number(b.way.enabled) - Number(a.way.enabled) || Number(b.gate.shows) - Number(a.gate.shows) || a.way.name.localeCompare(b.way.name));
  }, [list, view, category, q, focus]);

  const counts = useMemo(() => {
    const l = list ?? [];
    return { all: l.length, usable: l.filter((v) => v.gate.shows && v.way.state !== 'retired').length, on: l.filter((v) => v.way.enabled).length, running: l.filter((v) => v.gate.active).length };
  }, [list]);

  return (
    <div className="space-y-4">
      <PageHeader title="Earning Ways" description="Every way to earn, with its payout status for your country. Only ways that are on and not paused run, and each run still asks your permission." />
      <p className="text-[13px] text-muted-foreground" data-testid="ways-counts">
        {counts.all} ways in the catalog. {counts.usable} you can use with your country and payout methods. {counts.on} on, {counts.running} running now (not paused).
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-44">
          <Select value={view} onChange={setView} options={VIEWS} ariaLabel="Show" />
        </div>
        <div className="w-56">
          <Select
            value={category}
            onChange={setCategory}
            ariaLabel="Group"
            options={[{ value: 'any' as const, label: 'Every group' }, ...(Object.keys(CATEGORY_LABEL) as WayCategory[]).map((c) => ({ value: c, label: CATEGORY_LABEL[c] }))]}
          />
        </div>
        <div className="relative w-64">
          <Search className="absolute left-2 top-2.5 size-4 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search ways" className="pl-8" aria-label="Search ways" />
        </div>
      </div>
      {list === null ? (
        <p className="text-[13px] text-muted-foreground">Loading...</p>
      ) : shown.length === 0 ? (
        <p className="text-[13px] text-muted-foreground" data-testid="ways-empty">
          No way matches. Try "All ways".
        </p>
      ) : (
        <div className="space-y-2">
          {shown.map((v) => (
            <WayRow key={v.way.id} v={v} focused={focus === v.way.id} run={run} />
          ))}
        </div>
      )}
    </div>
  );
}

function WayRow({ v, focused, run }: { v: WayView; focused: boolean; run: (p: Promise<WayView>, ok?: string) => Promise<void> }) {
  const { way, gate, quick, readiness } = v;
  const [open, setOpen] = useState(focused);
  const retired = way.state === 'retired';
  const id = way.id;

  const toggle = async (on: boolean) => {
    if (on && !quick.passed) {
      const ok = await confirm({
        title: `Turn on ${way.name}?`,
        description: `It does not pass the quick earning gate yet: rule ${quick.failed.join(', ')} failed. You can turn it on, but the gate stops each idea that fails. See "Details".`,
        confirmLabel: 'Turn on',
        cancelLabel: 'Not now',
      });
      if (!ok) return;
    }
    await run(call(waysChannels.enable, { id, on }), on ? `${way.name} is on.` : `${way.name} is off.`);
  };
  const retire = async () => {
    const ok = await confirm({ title: `Retire ${way.name}?`, description: 'It turns off for good and moves to "Retired". You can bring it back later.', confirmLabel: 'Retire', cancelLabel: 'Keep it', tone: 'danger' });
    if (ok) await run(call(waysChannels.retire, { id, retired: true }), `${way.name} is retired.`);
  };

  return (
    <Card className={cn(focused && 'ring-2 ring-primary', retired && 'opacity-75')} data-testid="way-row" data-way={id} data-focus-id={id}>
      <CardContent className="space-y-2 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{way.name}</span>
          <Badge tone="neutral">{CATEGORY_LABEL[way.category]}</Badge>
          {gate.status ? (
            <Badge tone={STATUS_TONE[gate.status]} data-testid="way-status">
              {gate.status}
            </Badge>
          ) : null}
          {way.state === 'paused' ? <Badge tone="warning">Paused</Badge> : null}
          {retired ? <Badge tone="neutral">Retired</Badge> : null}
          {gate.active ? <Badge tone="success">Running</Badge> : null}
          {v.recheckDue ? <Badge tone="warning">Recheck due</Badge> : null}
          {v.way.source === 'finder' ? <Badge tone="neutral">Found by Market Finder</Badge> : null}
          <div className="ml-auto flex items-center gap-2">
            {gate.needsTest && !retired ? (
              way.testRequestedAt ? (
                <span className="text-xs text-muted-foreground">Test asked: see Needs You</span>
              ) : (
                <Button size="sm" variant="outline" onClick={() => void run(call(waysChannels.requestTest, { id }), 'A test task is on the Needs You page.')} data-testid="way-test">
                  <FlaskConical /> Test this way
                </Button>
              )
            ) : null}
            {way.enabled && !retired ? (
              <Button size="sm" variant="outline" onClick={() => void run(call(waysChannels.pause, { id, paused: way.state !== 'paused' }))} data-testid="way-pause">
                {way.state === 'paused' ? <Play /> : <Pause />} {way.state === 'paused' ? 'Resume' : 'Pause'}
              </Button>
            ) : null}
            {retired ? (
              <Button size="sm" variant="outline" onClick={() => void run(call(waysChannels.retire, { id, retired: false }), `${way.name} is back. It is off.`)} data-testid="way-restore">
                <RotateCcw /> Bring back
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={() => void retire()} data-testid="way-retire">
                <Ban /> Retire
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)} data-testid="way-details">
              {open ? 'Less' : 'Details'}
            </Button>
            <Switch ariaLabel={`${way.name} on`} checked={way.enabled} disabled={retired || (!way.enabled && !gate.canEnable)} onChange={(on) => void toggle(on)} />
          </div>
        </div>
        <p className="text-[13px]" data-testid="way-reason">
          {gate.reason}
        </p>
        {way.stateReason ? <p className="text-[13px] text-warning" data-testid="way-state-reason">{way.stateReason}</p> : null}
        {way.enabled && !retired ? (
          <p className={cn('text-[13px]', readiness.ready ? 'text-success' : 'text-muted-foreground')} data-testid="way-readiness">
            {readiness.ready ? 'Ready: earnings can arrive.' : `Payout readiness: ${readiness.left} of ${readiness.items.length} things left before earnings can arrive.`}
          </p>
        ) : null}
        {open ? <Details v={v} run={run} /> : null}
      </CardContent>
    </Card>
  );
}

function Details({ v, run }: { v: WayView; run: (p: Promise<WayView>, ok?: string) => Promise<void> }) {
  const { way, gate, quick, readiness } = v;
  const id = way.id;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<{ at: string; outcome: string; changes: { text: string }[]; by: string }[]>([]);
  // Scam Guard (TASK-115) as the owner pastes; main checks the same text again.
  const scam = useMemo(() => scamCheck(text), [text]);
  const canRecheck = way.enabled && way.category !== 'local' && way.state !== 'retired';
  useEffect(() => {
    if (canRecheck) void call(waysChannels.rechecks, { id }).then(setHistory, () => undefined);
  }, [id, canRecheck, way.recheckedAt]);

  const recheck = async () => {
    setBusy(true);
    try {
      const r = await call(waysChannels.recheck, { id, text });
      setText('');
      for (const w of r.warnings) toast.warning(`Scam Guard: ${w.text}`);
      if (r.outcome === 'changed') toast.warning(`Rules changed: ${way.name} is paused. ${r.changes.map((c) => c.text).join(' ')}`);
      else toast.success('No rule changed.');
      await run(Promise.resolve(r.view));
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 border-t pt-2 text-[13px]">
      <p>{way.summary}</p>
      <div className="grid gap-1 sm:grid-cols-2">
        {way.agentDoes ? <p><b>Agent does:</b> {way.agentDoes}</p> : null}
        {way.ownerDoes ? <p><b>You do:</b> {way.ownerDoes}</p> : null}
        <p><b>AI rule:</b> {way.aiPolicy}</p>
        <p><b>Bots:</b> {way.botPolicy}</p>
        {way.api ? <p className="sm:col-span-2"><b>API:</b> {way.api}</p> : null}
        {way.cost ? <p className="sm:col-span-2"><b>Cost:</b> {way.cost}</p> : null}
        {way.countries.map((c) => (
          <p key={c.country} className="sm:col-span-2 text-muted-foreground">
            {c.country}: {c.status}. Checked {c.checkedOn ?? 'never'}. {c.evidenceUrl ? c.evidenceUrl : c.evidenceNote}
          </p>
        ))}
      </div>
      <div data-testid="way-quick">
        <h3 className="font-medium">Quick earning gate: {quick.passed ? 'passes' : `${quick.failed.length} of 9 rules fail`}</h3>
        <ul className="ml-5 list-disc">
          {quick.rules.map((r) => (
            <li key={r.n} className={r.pass ? 'text-muted-foreground' : 'text-danger'}>
              {r.pass ? <Check className="mr-1 inline size-3" /> : null}Rule {r.n}: {r.note}
            </li>
          ))}
        </ul>
      </div>
      {way.enabled && way.state !== 'retired' ? (
        <div data-testid="way-readiness-list">
          <h3 className="font-medium">Payout readiness</h3>
          <div className="space-y-1">
            {readiness.items.map((i) =>
              i.kind === 'auto' ? (
                <p key={i.text} className={i.done ? 'text-success' : 'text-danger'}>
                  {i.done ? 'Done' : 'Not yet'}: {i.text}
                </p>
              ) : (
                <div key={i.text} data-testid="way-step">
                  <Checkbox checked={i.done} onChange={(done) => void run(call(waysChannels.tick, { id, step: i.text, done }))}>
                    {i.text}
                    {i.at ? <span className="text-muted-foreground"> (done {i.at})</span> : null}
                  </Checkbox>
                </div>
              ),
            )}
          </div>
        </div>
      ) : null}
      <PayoutLink v={v} run={run} />
      {canRecheck ? (
        <div className="space-y-1" data-testid="way-recheck">
          <h3 className="font-medium">
            <ScrollText className="mr-1 inline size-4" />
            Rule recheck {way.recheckedAt ? `(last ${way.recheckedAt.slice(0, 10)})` : '(not done yet)'}
          </h3>
          <p className="text-muted-foreground">Rules change. Once a month, open the site and paste its current payout, fee and AI rule text here. An AI with no tools reads it. If a rule changed, Rozi pauses the way and tells you.</p>
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} maxLength={40000} placeholder="Paste the site's payout and AI rule text" data-testid="way-recheck-text" />
          {scam.hits.length ? (
            <ul className="space-y-0.5 text-warning" data-testid="way-scam">
              {scam.hits.map((h) => (
                <li key={h.sign}>
                  {h.blocks ? 'Blocked' : 'Warning'}: {h.text} ("{h.match}")
                </li>
              ))}
            </ul>
          ) : null}
          <Button size="sm" onClick={() => void recheck()} loading={busy} disabled={busy || text.trim().length < 40} data-testid="way-recheck-go">
            Check the rules
          </Button>
          {history.map((h) => (
            <p key={h.at} className="text-muted-foreground">
              {h.at.slice(0, 10)}: {h.outcome === 'changed' ? `changed. ${h.changes.map((c) => c.text).join(' ')}` : 'no change'} ({h.by})
            </p>
          ))}
        </div>
      ) : null}
      {way.category !== 'local' ? <PolicyChecks v={v} /> : null}
      {!gate.shows ? <p className="text-muted-foreground">Why it does not show: {gate.reason}</p> : null}
    </div>
  );
}

/** Policy Checker and Market Finder evidence (TASK-128, TASK-129): each quote with Rozi's verdict. */
/** Gate rule 6: the owner pastes the site's official payout page link (https). Rozi does not open it. */
function PayoutLink({ v, run }: { v: WayView; run: (p: Promise<WayView>, ok?: string) => Promise<void> }) {
  const saved = typeof v.way.facts['evidenceUrl'] === 'string' ? (v.way.facts['evidenceUrl'] as string) : '';
  const [url, setUrl] = useState(saved);
  useEffect(() => setUrl(saved), [saved]);
  return (
    <div className="space-y-1" data-testid="way-payout-link">
      <h3 className="font-medium">Official payout page</h3>
      <p className="text-muted-foreground">Paste the link to the site's own page that says how it pays people (gate rule 6). Only https links.</p>
      <div className="flex gap-2">
        <Input className="flex-1" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://..." data-testid="way-payout-url" />
        <Button size="sm" variant="outline" disabled={url.trim() === saved} onClick={() => void run(call(waysChannels.payoutLink, { id: v.way.id, url: url.trim() || null }), url.trim() ? 'Payout page link saved.' : 'Payout page link removed.')} data-testid="way-payout-save">
          Save link
        </Button>
      </div>
    </div>
  );
}

function PolicyChecks({ v }: { v: WayView }) {
  const { way } = v;
  const [checks, setChecks] = useState<PolicyCheckView[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void call(waysChannels.policyChecks, { id: way.id }).then(setChecks, () => undefined);
  }, [way.id, way.updatedAt]);
  const start = async () => {
    setBusy(true);
    try {
      await call(waysChannels.policyCheck, { id: way.id });
      toast.success('The Policy Checker started. It reads the site and stores what it finds here. See Agents for the run.');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1" data-testid="way-policy">
      <h3 className="font-medium">Policy checks by agents</h3>
      <p className="text-muted-foreground">
        An agent reads the site's own pages. Rozi keeps a fact only when its quote is on a page the agent read. An unknown AI rule keeps the way blocked. A check never turns a way on.
        {way.website ? ` Site: ${way.website}` : ''}
      </p>
      {way.state !== 'retired' ? (
        <Button size="sm" variant="secondary" onClick={() => void start()} loading={busy} disabled={busy} data-testid="way-policy-go">
          Ask the Policy Checker
        </Button>
      ) : null}
      {checks.map((c) => (
        <div key={c.id} className="rounded border p-2" data-testid="way-policy-check" data-outcome={c.outcome}>
          <p>
            <b>{c.at.slice(0, 10)}</b> {c.kind === 'found' ? 'Market Finder' : 'Policy Checker'}: {c.outcome}. AI rule {c.found.aiRule}, pays your country {c.found.paysCountry}.
          </p>
          <p className="text-muted-foreground">{c.summary}</p>
          <ul className="ml-5 list-disc">
            {c.evidence.map((e, i) => (
              <li key={i} className={e.ok ? '' : 'text-muted-foreground line-through'} data-testid="way-evidence" data-ok={e.ok ? '1' : '0'}>
                {e.about}: "{e.quote}" ({e.url}){e.ok ? '' : ` Not used: ${e.why}`}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">By {c.by}</p>
        </div>
      ))}
    </div>
  );
}
