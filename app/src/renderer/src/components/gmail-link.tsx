import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, Input } from '@renderer/components/ui/primitives';
import { call, errorText } from '@renderer/lib/ipc';
import { type GmailStatus, mailChannels } from '@shared/ipc/mail';

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '');

/**
 * The Gmail link card (TASK-038). Step 1: the owner's Desktop client (the downloaded file, or typed). Step 2: Link
 * Gmail, which opens Google's page in the browser. The secret and the token stay in main; this card only sees the status.
 */
export function GmailLinkCard({ onChange }: { onChange?: (s: GmailStatus) => void }) {
  const [s, setS] = useState<GmailStatus | null>(null);
  const [busy, setBusy] = useState<'file' | 'save' | 'sign-in' | 'check' | 'unlink' | null>(null);
  const [typed, setTyped] = useState(false);
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = (d: GmailStatus) => {
    setS(d);
    onChange?.(d);
  };
  useEffect(() => {
    void call(mailChannels.gmailStatus).then(load);
  }, []);
  if (!s) return null;

  const run = async (what: NonNullable<typeof busy>, fn: () => Promise<{ status: GmailStatus; error: string | null }>, okText: string) => {
    setBusy(what);
    setMsg(null);
    try {
      const r = await fn();
      load(r.status);
      setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: okText });
      return !r.error;
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };
  const saveTyped = async () => {
    if (await run('save', () => call(mailChannels.gmailSaveClient, { clientId: id.trim(), clientSecret: secret.trim() }), 'The client is saved.')) {
      setId('');
      setSecret('');
      setTyped(false);
    }
  };
  const unlink = async () => {
    const ok = await confirm({ title: 'Unlink Gmail?', description: 'Rozi asks Google to end its access and forgets the sign-in. Your mail in Gmail is not changed.', confirmLabel: 'Unlink', cancelLabel: 'Keep it', tone: 'danger' });
    if (!ok) return;
    setBusy('unlink');
    try {
      load(await call(mailChannels.gmailUnlink));
      setMsg(null);
      toast.success('Gmail unlinked');
    } finally {
      setBusy(null);
    }
  };
  const forget = async () => {
    const ok = await confirm({ title: 'Remove the Google client?', description: 'Rozi forgets the client ID and secret, and unlinks Gmail.', confirmLabel: 'Remove', cancelLabel: 'Keep it', tone: 'danger' });
    if (!ok) return;
    load(await call(mailChannels.gmailForget));
    setMsg(null);
  };

  return (
    <Card data-testid="gmail-link" data-linked={s.linked ? '1' : '0'}>
      <CardHeader>
        <CardTitle>Gmail link</CardTitle>
        <CardDescription>Your business Gmail, through your own Google Cloud project. Rozi asks for 2 permissions only: read mail and send mail.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!s.clientSet ? (
          <div className="space-y-2" data-testid="gmail-step-client">
            <p>
              <strong>Step 1.</strong> Add your Desktop client. Choose the JSON file you downloaded from{' '}
              <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer" className="underline">
                Google Cloud, Clients
              </a>
              .
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void run('file', () => call(mailChannels.gmailPickClientFile), 'The client is saved.')} loading={busy === 'file'} disabled={!!busy} data-testid="gmail-pick-file">
                Choose the file
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setTyped((x) => !x)} disabled={!!busy} data-testid="gmail-type">
                Type them instead
              </Button>
            </div>
            {typed ? (
              <div className="grid max-w-xl gap-2">
                <Input aria-label="Client ID" autoComplete="off" spellCheck={false} placeholder="…apps.googleusercontent.com" value={id} onChange={(e) => setId(e.target.value)} data-testid="gmail-client-id" />
                <Input aria-label="Client secret" type="password" autoComplete="off" spellCheck={false} placeholder="Client secret" value={secret} onChange={(e) => setSecret(e.target.value)} data-testid="gmail-client-secret" />
                <div>
                  <Button size="sm" onClick={() => void saveTyped()} loading={busy === 'save'} disabled={!!busy || !id.trim() || !secret.trim()} data-testid="gmail-save-client">
                    Save client
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : !s.linked ? (
          <div className="space-y-2" data-testid="gmail-step-link">
            <p>
              <strong>Step 2.</strong> Click Link Gmail. Your browser opens Google. Sign in with the <strong>business</strong> Gmail.
            </p>
            <p className="text-muted-foreground">Google shows "Google hasn't verified this app". This is normal for your own project. Click Advanced, then Go to Rozi App. Tick both boxes, then Continue.</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => void run('sign-in', () => call(mailChannels.gmailSignIn), 'Gmail is linked.')} loading={busy === 'sign-in'} disabled={!!busy} data-testid="gmail-sign-in">
                Link Gmail
              </Button>
              {busy === 'sign-in' ? (
                <Button size="sm" variant="outline" onClick={() => void call(mailChannels.gmailCancel).then(load)} data-testid="gmail-cancel">
                  Stop
                </Button>
              ) : null}
              <span className="text-muted-foreground">Client {s.clientHint}</span>
              <Button size="sm" variant="ghost" onClick={() => void forget()} disabled={!!busy} data-testid="gmail-forget">
                Remove client
              </Button>
            </div>
            {busy === 'sign-in' ? <p data-testid="gmail-waiting">Waiting for Google. Finish the sign-in in your browser (up to 5 minutes).</p> : null}
          </div>
        ) : (
          <div className="space-y-2" data-testid="gmail-step-linked">
            <p>
              Linked: <strong data-testid="gmail-account">{s.account}</strong>
            </p>
            <p className="text-muted-foreground">
              Since {when(s.linkedAt)}.{s.lastOkAt ? ` Last check that worked: ${when(s.lastOkAt)}.` : ''}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => void run('check', () => call(mailChannels.gmailCheck), 'The link works.')} loading={busy === 'check'} disabled={!!busy} data-testid="gmail-check">
                Check the link
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void unlink()} loading={busy === 'unlink'} disabled={!!busy} data-testid="gmail-unlink">
                Unlink
              </Button>
            </div>
          </div>
        )}
        {msg ? (
          <p className={msg.ok ? 'text-success' : 'text-danger'} data-testid="gmail-msg">
            {msg.text}
          </p>
        ) : s.problem ? (
          <p className="text-danger" data-testid="gmail-msg">
            {s.problem}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
