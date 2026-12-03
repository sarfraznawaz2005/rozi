import { Mail } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { GmailLinkCard } from '@renderer/components/gmail-link';
import { Button } from '@renderer/components/ui/button';
import { EmptyState } from '@renderer/components/ui/misc';
import { Card, CardContent, PageHeader } from '@renderer/components/ui/primitives';
import { call } from '@renderer/lib/ipc';
import { cleanMailHtml, mailFrameDoc } from '@renderer/lib/mail-html';
import { type MailView, mailChannels } from '@shared/ipc/mail';

/**
 * Email Inbox (TASK-157, PLAN section 7a). Plain text by default. "Show formatted" puts the cleaned HTML in a frame
 * with sandbox="" (no scripts, no forms, no same origin) and its own CSP, so remote images and scripts do not load.
 */
export function InboxPage() {
  const [data, setData] = useState<{ linked: boolean; messages: MailView[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    void call(mailChannels.list, undefined).then(setData);
  }, []);
  const msg = data?.messages.find((m) => m.id === open) ?? null;
  return (
    <div className="mx-auto max-w-5xl space-y-3">
      <PageHeader title="Email Inbox" description="Customer mail, shown as plain text. Rozi drafts replies; you approve each one before it is sent." />
      <GmailLinkCard onChange={(g) => setData((d) => (d ? { ...d, linked: g.linked } : d))} />
      {data && !data.linked && <p className="text-sm text-muted-foreground" data-testid="inbox-not-linked">Gmail is not linked yet. Mail shows here after you link the business Gmail.</p>}
      {data?.linked && <p className="text-sm text-muted-foreground" data-testid="inbox-linked">Gmail is linked. Reading mail comes in a later update.</p>}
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
        {msg && <Message key={msg.id} m={msg} />}
      </div>
    </div>
  );
}

function Message({ m }: { m: MailView }) {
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
