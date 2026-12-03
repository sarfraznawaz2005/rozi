import { Mail } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { GmailLinkCard } from '@renderer/components/gmail-link';
import { Button } from '@renderer/components/ui/button';
import { EmptyState } from '@renderer/components/ui/misc';
import { Card, CardContent, PageHeader } from '@renderer/components/ui/primitives';
import { call, errorText } from '@renderer/lib/ipc';
import { cleanMailHtml, mailFrameDoc } from '@renderer/lib/mail-html';
import { type MailList, type MailView, mailChannels } from '@shared/ipc/mail';

/**
 * Email Inbox (TASK-157, PLAN section 7a). Plain text by default. "Show formatted" puts the cleaned HTML in a frame
 * with sandbox="" (no scripts, no forms, no same origin) and its own CSP, so remote images and scripts do not load.
 */
export function InboxPage() {
  const [data, setData] = useState<MailList | null>(null);
  const [checking, setChecking] = useState(false);
  const [showFiltered, setShowFiltered] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    void call(mailChannels.list, undefined).then(setData);
  }, []);
  // While the reader or the Support agent works, load the list again every 3 seconds.
  const working = !!data && (data.running || data.supportBusy);
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => void call(mailChannels.list, undefined).then(setData), 3000);
    return () => clearInterval(t);
  }, [working]);
  const msg = data?.messages.find((m) => m.id === open) ?? null;
  return (
    <div className="mx-auto max-w-5xl space-y-3">
      <PageHeader title="Email Inbox" description="Customer mail, shown as plain text. Rozi drafts replies; you approve each one before it is sent." />
      <GmailLinkCard onChange={(g) => setData((d) => (d ? { ...d, linked: g.linked } : d))} />
      {data && !data.linked && <p className="text-sm text-muted-foreground" data-testid="inbox-not-linked">Gmail is not linked yet. Mail shows here after you link the business Gmail.</p>}
      {data?.linked && (
        <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="inbox-linked">
          <Button
            size="sm"
            variant="outline"
            loading={checking || data.running}
            disabled={checking}
            onClick={() => {
              setChecking(true);
              void call(mailChannels.checkNow, undefined)
                .then(setData)
                .finally(() => setChecking(false));
            }}
            data-testid="inbox-check-now"
          >
            Check now
          </Button>
          <span className="text-muted-foreground" data-testid="inbox-last-run">
            {data.lastRun
              ? data.lastRun.error
                ? `Last check ${new Date(data.lastRun.at).toLocaleTimeString()}: ${data.lastRun.error}`
                : `Last check ${new Date(data.lastRun.at).toLocaleTimeString()}: ${data.lastRun.added} new, ${data.lastRun.filtered} filtered.`
              : 'Rozi checks for new mail every 5 minutes while it runs.'}
          </span>
        </div>
      )}
      {data?.supportProblem && (
        <p className="text-sm text-danger" data-testid="inbox-support-problem">
          {data.supportProblem}
        </p>
      )}
      {data && data.messages.length === 0 && <EmptyState icon={Mail} title="No mail" description="There is no mail to show." />}
      <div className="grid gap-3 md:grid-cols-[18rem_1fr]">
        <div className="space-y-1">
          {data?.messages.map((m) => (
            <button key={m.id} type="button" onClick={() => setOpen(m.id)} className={`w-full rounded border px-2 py-1 text-left text-sm ${m.id === open ? 'bg-muted' : ''}`} data-testid="inbox-item" data-id={m.id}>
              <div className="truncate font-medium">{m.subject || '(no subject)'}</div>
              <div className="truncate text-muted-foreground">{m.from}</div>
            </button>
          ))}
        </div>
        {msg && <Message key={msg.id} m={msg} onData={setData} agentBusy={!!data?.supportBusy} />}
      </div>
      {data && data.filtered.length > 0 && (
        <div className="space-y-2 text-sm">
          <Button size="sm" variant="ghost" onClick={() => setShowFiltered((x) => !x)} data-testid="inbox-filtered-toggle">
            {showFiltered ? 'Hide filtered mail' : `Filtered mail (${data.filtered.length})`}
          </Button>
          {showFiltered && (
            <div className="space-y-1">
              <p className="text-muted-foreground">Rozi does not use this mail and keeps no text of it. It is still in Gmail.</p>
              {data.filtered.map((f) => (
                <div key={f.id} className="rounded border px-2 py-1" data-testid="inbox-filtered" data-id={f.id}>
                  <div className="truncate">
                    <span className="font-medium">{f.subject || '(no subject)'}</span> <span className="text-muted-foreground">from {f.from}, {new Date(f.receivedAt).toLocaleString()}</span>
                  </div>
                  <div className="text-muted-foreground">
                    {f.reason} ({f.checks})
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Message({ m, onData, agentBusy }: { m: MailView; onData: (d: MailList) => void; agentBusy: boolean }) {
  const [rich, setRich] = useState(false);
  const doc = useMemo(() => (rich && m.html ? mailFrameDoc(cleanMailHtml(m.html)) : null), [rich, m.html]);
  return (
    <Card data-testid="inbox-message">
      <CardContent className="space-y-2 py-3 text-sm">
        <div className="font-medium">{m.subject || '(no subject)'}</div>
        <div className="text-muted-foreground">
          From {m.from}, {new Date(m.receivedAt).toLocaleString()}
        </div>
        {m.html && (
          <Button size="sm" variant="outline" onClick={() => setRich((x) => !x)} data-testid="inbox-rich">
            {rich ? 'Show plain text' : 'Show formatted'}
          </Button>
        )}
        <SupportBox m={m} onData={onData} agentBusy={agentBusy} />
        {doc ? (
          <iframe title="Formatted mail" sandbox="" srcDoc={doc} referrerPolicy="no-referrer" className="h-[28rem] w-full rounded border bg-white" data-testid="inbox-frame" />
        ) : (
          <pre className="whitespace-pre-wrap break-words font-sans" data-testid="inbox-text">
            {m.text}
          </pre>
        )}
      </CardContent>
    </Card>
  );
}

/** The Support agent's decision on one mail (TASK-154). Drafts are never sent from here: Approve and send is TASK-156. */
function SupportBox({ m, onData, agentBusy }: { m: MailView; onData: (d: MailList) => void; agentBusy: boolean }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const act = (fn: () => Promise<MailList>) => {
    setBusy(true);
    setErr(null);
    void fn()
      .then(onData)
      .catch((e) => setErr(errorText(e)))
      .finally(() => setBusy(false));
  };
  const draft = () => act(() => call(mailChannels.draft, { id: m.id }));
  const r = m.reply;
  const open = r && r.state === 'open';
  return (
    <div className="space-y-2 rounded border p-2" data-testid="inbox-support" data-outcome={r?.outcome ?? 'none'} data-state={r?.state ?? 'none'}>
      {!r ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">{agentBusy ? 'The Support agent is reading new mail…' : 'No reply draft yet.'}</span>
          <Button size="sm" onClick={draft} loading={busy} disabled={agentBusy} data-testid="inbox-draft">
            Draft reply
          </Button>
        </div>
      ) : open && r.outcome === 'elevated' ? (
        <div className="space-y-1" data-testid="inbox-elevated">
          <div className="font-medium text-warning">This email needs you. Rozi made no draft.</div>
          <ul className="list-disc pl-5">
            {r.reasons.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => act(() => call(mailChannels.replyState, { replyId: r.id, state: 'handled' }))} loading={busy} data-testid="inbox-handled">
              I handled it
            </Button>
          </div>
        </div>
      ) : open && r.outcome === 'draft' ? (
        <div className="space-y-1" data-testid="inbox-draft-box">
          <div className="font-medium">Reply draft (not sent)</div>
          <div className="text-muted-foreground">Subject: {r.subject}</div>
          <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 font-sans" data-testid="inbox-draft-text">
            {r.body}
          </pre>
          <div className="text-muted-foreground">
            Made by {r.madeBy}. Approve and send comes in the next update.
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={draft} loading={busy} disabled={agentBusy} data-testid="inbox-redraft">
              Draft again
            </Button>
            <Button size="sm" variant="ghost" onClick={() => act(() => call(mailChannels.replyState, { replyId: r.id, state: 'dismissed' }))} disabled={busy} data-testid="inbox-dismiss">
              Throw away
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">{r.state === 'handled' ? 'You handled this email.' : 'The draft was thrown away.'}</span>
          <Button size="sm" variant="outline" onClick={draft} loading={busy} data-testid="inbox-draft">
            Draft reply
          </Button>
        </div>
      )}
      {err ? <p className="text-danger" data-testid="inbox-support-error">{err}</p> : null}
    </div>
  );
}
