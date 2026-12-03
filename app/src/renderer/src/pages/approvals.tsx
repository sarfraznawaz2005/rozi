import { Ban, Check, CircleCheck, ExternalLink, Hand, Globe, X, XCircle } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Badge, Card, CardContent, Input, PageHeader, Textarea } from '@renderer/components/ui/primitives';
import { useScrollToFocus } from '@renderer/lib/focus';
import { call, errorText, on } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { credentialsChannels } from '@shared/ipc/credentials';
import type { CredentialForm } from '@shared/credentials';
import { approvalsChannels, approvalsEvents, type Action, type AnsweredItem, type ApprovalsState, type ItemKind, type OwnerItem } from '@shared/ipc/approvals';

/**
 * Approvals (TASK-096) and Needs You (TASK-098). One engine in main lists what waits for the owner.
 * Everything the agent wrote is shown as plain text. Links open in the browser after the link check.
 */

const when = (iso: string | null) => {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return iso;
  }
};

const SOURCE: Record<OwnerItem['source'], string> = { schedule: 'Schedule', agent: 'Agent', 'paid-key': 'Paid key', resume: 'Go on?', 'way-test': 'Way test', browser: 'Browser', publish: 'Go live', share: 'Share', sell: 'Sell My App', mail: 'Email' };
const OUTCOME: Record<string, { label: string; tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' }> = {
  running: { label: 'Working', tone: 'primary' },
  done: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  stopped: { label: 'Cancelled', tone: 'neutral' },
  skipped: { label: 'Not run', tone: 'neutral' },
  waiting: { label: 'Asks again', tone: 'warning' },
};
const ACTION_TEXT: Record<Action, string> = { yes: 'You said yes', no: 'You said no', done: 'You pressed Done', cannot: 'You said you cannot do it', cancel: 'You cancelled it' };

function useApprovals() {
  const [state, setState] = useState<ApprovalsState | null>(null);
  const load = useCallback(() => void call(approvalsChannels.state).then(setState, (e: unknown) => toast.error('Could not load the list', { description: errorText(e) })), []);
  useEffect(() => {
    load();
    const off = on(approvalsEvents.changed, z.unknown(), load);
    window.addEventListener('focus', load);
    return () => {
      off();
      window.removeEventListener('focus', load);
    };
  }, [load]);
  return { state, load };
}

async function answer(item: OwnerItem, action: Action, note?: string): Promise<boolean> {
  try {
    await call(approvalsChannels.decide, { id: item.id, action, note: note?.trim() || undefined });
    return true;
  } catch (e) {
    toast.error('Rozi could not do that', { description: errorText(e) });
    return false;
  }
}

function Calls({ item }: { item: OwnerItem }) {
  if (!item.calls.length) return null;
  return (
    <div className="space-y-2">
      {item.calls.map((c, i) => (
        <div key={i} className="rounded-md border bg-muted/40 p-2" data-testid="approval-call">
          <div className="text-[13px] font-medium">
            Tool: <code>{c.tool}</code>
            {c.reason ? <span className="font-normal text-muted-foreground"> · {c.reason}</span> : null}
          </div>
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs">{c.input}</pre>
        </div>
      ))}
    </div>
  );
}

function ApprovalCard({ item, focused, onDone }: { item: OwnerItem; focused: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState<Action | null>(null);
  const act = async (a: Action) => {
    setBusy(a);
    await answer(item, a);
    setBusy(null);
    onDone();
  };
  return (
    <Card className={cn(focused && 'ring-2 ring-primary')} data-testid="approval-item" data-item={item.id} data-focus-id={item.id}>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="neutral">{SOURCE[item.source]}</Badge>
              {item.outside ? (
                <Badge tone="warning">
                  <Globe className="size-3" /> Acts outside your PC
                </Badge>
              ) : null}
              <span className="text-sm font-medium" data-testid="approval-title">
                {item.title}
              </span>
            </div>
            <p className="mt-1 text-[13px] text-muted-foreground">{item.summary}</p>
            <p className="text-xs text-muted-foreground">
              Since {when(item.createdAt)}
              {item.expiresAt ? ` · no answer by ${when(item.expiresAt)} means it does not run` : ' · it waits until you answer; nothing runs before'}
            </p>
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void act('yes')} loading={busy === 'yes'} disabled={!!busy} data-testid="approval-yes">
              <Check /> Yes
            </Button>
            <Button size="sm" variant="outline" onClick={() => void act('no')} loading={busy === 'no'} disabled={!!busy} data-testid="approval-no">
              <X /> No
            </Button>
          </div>
        </div>
        <Calls item={item} />
        {item.error ? (
          <p className="text-[13px] text-danger" data-testid="approval-error">
            Your last answer could not be carried out: {item.error}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Shot({ item, name }: { item: OwnerItem; name: string }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    void call(approvalsChannels.screenshot, { id: item.id, name }).then(
      (r) => setSrc(r.dataUrl),
      () => setSrc(null),
    );
  }, [item.id, name]);
  if (src === undefined) return null;
  if (!src) return <p className="text-xs text-muted-foreground">Picture "{name}" was not found in the agent's work folder.</p>;
  return <img src={src} alt={name} className="max-h-72 rounded-md border" data-testid="needs-you-shot" />;
}

/**
 * The credential form (TASK-114). Built from the agent's request in main; who asks comes from the saved run.
 * Values go to main on their own channel and are cleared from the page at once. Main seals them.
 */
function CredentialFormView({ item, form, onDone }: { item: OwnerItem; form: CredentialForm; onDone: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const refused = form.problems.length > 0;
  const save = async () => {
    setBusy(true);
    try {
      await call(credentialsChannels.submit, { itemId: item.id, values });
      setValues({});
      toast.success(`Saved. ${form.asker} gets a handle, not the value.`);
    } catch (e) {
      toast.error('Rozi could not save it', { description: errorText(e) });
    } finally {
      setBusy(false);
      onDone();
    }
  };
  return (
    <div className="space-y-2 rounded-md border p-3" data-testid="credential-form">
      <p className="text-[13px]">
        <span className="font-medium" data-testid="credential-asker">
          {form.asker}
        </span>{' '}
        asks for access to <span className="font-medium">{form.service}</span>. Rozi seals what you type on this PC. The agent never sees it. Never type a website password, a code or a PIN here.
      </p>
      {form.warnings.map((w) => (
        <p key={w} className="text-[13px] text-warning" data-testid="credential-warning">
          {w}
        </p>
      ))}
      {refused ? (
        <div className="text-[13px] text-danger" data-testid="credential-refused">
          Rozi refuses this request. Press Cannot do.
          <ul className="ml-5 list-disc">
            {form.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : (
        <>
          {form.fields.map((f) => (
            <label key={f.name} className="block space-y-1 text-[13px]">
              <span className="font-medium">{f.label}</span> <span className="text-muted-foreground">({f.hint})</span>
              <Input
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                spellCheck={false}
                value={values[f.name] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                data-testid="credential-field"
                data-field={f.name}
              />
            </label>
          ))}
          <Button size="sm" onClick={() => void save()} loading={busy} disabled={busy || form.fields.some((f) => !(values[f.name] ?? '').trim())} data-testid="credential-save">
            <CircleCheck /> Save and continue
          </Button>
        </>
      )}
    </div>
  );
}

function NeedsYouCardView({ item, focused, onDone }: { item: OwnerItem; focused: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const c = item.card!;
  // A way test (TASK-107) is the owner's own task: no agent waits behind it.
  const test = item.source === 'way-test';
  const act = async (a: Action) => {
    if (a === 'cancel') {
      const ok = await confirm(
        test
          ? { title: 'Close this test task?', description: 'Nothing changes: the way still needs a test.', confirmLabel: 'Close task', cancelLabel: 'Keep it' }
          : { title: 'Cancel this task?', description: 'The agent stops for good. Work it already did stays in its folder.', confirmLabel: 'Cancel task', cancelLabel: 'Keep waiting', tone: 'danger' },
      );
      if (!ok) return;
    }
    setBusy(a);
    const ok = await answer(item, a, note);
    setBusy(null);
    if (ok) setNote('');
    onDone();
  };
  return (
    <Card className={cn(focused && 'ring-2 ring-primary')} data-testid="needs-you-item" data-item={item.id} data-focus-id={item.id}>
      <CardContent className="space-y-3 p-4">
        <div>
          <div className="text-sm font-medium" data-testid="needs-you-goal">
            {c.goal}
          </div>
          <p className="text-xs text-muted-foreground">
            {test ? `Way test · asked ${when(item.createdAt)}` : `${item.title.split(':')[0]} · stopped ${when(item.createdAt)} · it waits for you; nothing runs before`}
          </p>
        </div>
        {c.done.length ? (
          <div>
            <h3 className="text-[13px] font-medium">What it already did</h3>
            <ul className="ml-5 list-disc text-[13px]" data-testid="needs-you-done">
              {c.done.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {c.links.length ? (
          <ul className="space-y-1 text-[13px]">
            {c.links.map((l) => (
              <li key={l}>
                <a href={l} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">
                  <ExternalLink className="size-3" /> {l}
                </a>
              </li>
            ))}
          </ul>
        ) : null}
        {c.screenshots.map((s) => (
          <Shot key={s} item={item} name={s} />
        ))}
        <div>
          <h3 className="text-[13px] font-medium">{test ? 'Why a test' : 'Why it stopped'}</h3>
          <p className="text-[13px]" data-testid="needs-you-why">
            {c.why}
          </p>
        </div>
        <div>
          <h3 className="text-[13px] font-medium">Your steps</h3>
          <ol className="ml-5 list-decimal text-[13px]" data-testid="needs-you-steps">
            {c.steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </div>
        <Calls item={item} />
        {item.form ? <CredentialFormView item={item} form={item.form} onDone={onDone} /> : null}
        {item.form ? null : <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={2} placeholder={test ? 'What happened (optional), for example the payout day and amount, or why it failed.' : 'Note for the agent (optional), for example the code you used or why you cannot.'} data-testid="needs-you-note" />}
        {item.error ? (
          <p className="text-[13px] text-danger" data-testid="approval-error">
            Your last answer could not be carried out: {item.error}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {item.form ? null : (
            <Button size="sm" onClick={() => void act('done')} loading={busy === 'done'} disabled={!!busy} data-testid="needs-you-done-continue">
              <CircleCheck /> {test ? 'Done: it paid me' : 'Done, continue'}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void act('cannot')} loading={busy === 'cannot'} disabled={!!busy} data-testid="needs-you-cannot">
            <Ban /> {test ? 'It did not work' : 'Cannot do'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void act('cancel')} loading={busy === 'cancel'} disabled={!!busy} data-testid="needs-you-cancel">
            <XCircle /> Cancel
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function Answered({ list, focus }: { list: AnsweredItem[]; focus: string | null }) {
  if (!list.length) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">Answered since Rozi started</h2>
      <ul className="divide-y rounded-lg border text-[13px]" data-testid="answered-list">
        {list.map((a) => {
          const o = OUTCOME[a.outcome] ?? { label: a.outcome, tone: 'neutral' as const };
          return (
            <li
              key={`${a.item.id}-${a.at}`}
              className={cn('flex flex-wrap items-center gap-2 px-3 py-2', focus === a.item.id && 'bg-primary/10 ring-2 ring-primary ring-inset')}
              data-testid="answered-row"
              data-item={a.item.id}
              data-outcome={a.outcome}
              data-focus-id={focus === a.item.id ? a.item.id : undefined}
            >
              <Badge tone={o.tone}>{o.label}</Badge>
              <span className="font-medium">{a.item.kind === 'needs_you' ? a.item.card?.goal : a.item.title}</span>
              <span className="text-muted-foreground">
                {ACTION_TEXT[a.action]} · {when(a.at)}
              </span>
              {a.detail ? (
                <span className="min-w-0 flex-1 truncate text-muted-foreground" title={a.detail}>
                  {a.detail}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function OwnerList({ kind }: { kind: ItemKind }) {
  const { state, load } = useApprovals();
  const focus = useScrollToFocus(state);
  const waiting = state?.waiting.filter((i) => i.kind === kind) ?? [];
  const answered = state?.answered.filter((a) => a.item.kind === kind) ?? [];
  // A waiting item is focused by its own card; an answered one by its row (data-focus-id set only on the match).
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      {kind === 'approval' ? (
        <PageHeader title="Approvals" description="Things that wait for your yes. No answer means nothing runs." />
      ) : (
        <PageHeader title="Needs You" description="Steps only you can do. The agent waits, then goes on from where it stopped." />
      )}
      <section className="space-y-3" data-testid={kind === 'approval' ? 'approvals-waiting' : 'needs-you-waiting'}>
        {state && !waiting.length ? (
          <Card>
            <CardContent className="flex items-center gap-3 p-4 text-sm text-muted-foreground" data-testid="owner-empty">
              {kind === 'approval' ? <CircleCheck className="size-4" /> : <Hand className="size-4" />}
              {kind === 'approval' ? 'Nothing waits for your yes.' : 'No agent needs you now.'}
            </CardContent>
          </Card>
        ) : null}
        {waiting.map((i) =>
          kind === 'approval' ? <ApprovalCard key={i.id} item={i} focused={focus === i.id} onDone={load} /> : <NeedsYouCardView key={i.id} item={i} focused={focus === i.id} onDone={load} />,
        )}
      </section>
      <Answered list={answered} focus={waiting.some((i) => i.id === focus) ? null : focus} />
    </div>
  );
}

export function ApprovalsPage() {
  return <OwnerList kind="approval" />;
}

export function NeedsYouPage() {
  return <OwnerList kind="needs_you" />;
}
