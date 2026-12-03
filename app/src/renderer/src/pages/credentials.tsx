import { Globe, KeyRound, LogIn, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Badge, Card, CardContent, PageHeader } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import type { CredentialInfo } from '@shared/credentials';
import { credentialsChannels, credentialsEvents } from '@shared/ipc/credentials';
import { KIND_RULES } from '@shared/credentials';
import { CHANNEL_LABEL, type SiteState, type SiteView } from '@shared/browser/sites';
import { browserChannels, browserEvents } from '@shared/ipc/browser';

/**
 * Credentials page (TASK-114). What the owner gave agents access to: the service, who asked and why, the fields.
 * Never a value: main returns none. Remove stops the handle at once. New requests come as Needs You items.
 */
export function CredentialsPage() {
  const [list, setList] = useState<CredentialInfo[] | null>(null);
  const load = useCallback(() => void call(credentialsChannels.list, undefined).then(setList, (e) => toast.error(errorText(e))), []);
  useEffect(() => {
    load();
    return on(credentialsEvents.changed, z.unknown(), load);
  }, [load]);

  const remove = async (c: CredentialInfo) => {
    const ok = await confirm({ title: `Remove access to ${c.service}?`, description: 'The handle stops working at once. An agent must ask again.', confirmLabel: 'Remove', cancelLabel: 'Keep it', tone: 'danger' });
    if (!ok) return;
    try {
      await call(credentialsChannels.remove, { id: c.id });
      load();
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="Credentials" description="Access you gave agents. Rozi seals the values on this PC (Windows DPAPI). Agents get only a handle. Website passwords are never stored: you sign in yourself." />
      <p className="text-[13px] text-muted-foreground">An agent asks on the Needs You page. You see who asks and why, and you can say no. Other apps that run as your Windows user can still open sealed values: keep this PC to yourself.</p>
      {list && !list.length ? (
        <Card>
          <CardContent className="flex items-center gap-3 p-4 text-sm text-muted-foreground" data-testid="credentials-empty">
            <KeyRound className="size-4" /> No saved access.
          </CardContent>
        </Card>
      ) : null}
      {list?.map((c) => (
        <Card key={c.id} data-testid="credential-row" data-service={c.service}>
          <CardContent className="flex flex-wrap items-start justify-between gap-3 p-4 text-[13px]">
            <div className="space-y-1">
              <div className="font-medium">{c.service}</div>
              <p>
                Asked by {c.askedBy} on {c.createdAt.slice(0, 10)}: {c.why}
              </p>
              <p className="text-muted-foreground">
                Fields: {c.fields.map((f) => `${f.label} (${KIND_RULES[f.kind].label})`).join(', ')} · {c.lastUsedAt ? `last used ${c.lastUsedAt.slice(0, 16).replace('T', ' ')}` : 'not used yet'}
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => void remove(c)} data-testid="credential-remove">
              <Trash2 /> Remove
            </Button>
          </CardContent>
        </Card>
      ))}
      <WebsitesSection />
    </div>
  );
}

const STATE: Record<SiteState, { text: string; tone: 'success' | 'warning' | 'neutral' | 'primary' }> = {
  'signed-in': { text: 'Signed in', tone: 'success' },
  'signed-out': { text: 'Signed out', tone: 'warning' },
  'signing-in': { text: 'Waiting for you to close the window', tone: 'primary' },
  unknown: { text: 'Not checked yet', tone: 'neutral' },
};

/**
 * Websites (TASK-118). One browser profile per site. "Sign in" opens normal Chrome (no remote control) on the site's
 * sign-in page; you sign in and close it, then Rozi checks the account page. Rozi never sees your password.
 */
function WebsitesSection() {
  const [sites, setSites] = useState<SiteView[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => void call(browserChannels.list, undefined).then(setSites, (e) => toast.error(errorText(e))), []);
  useEffect(() => {
    load();
    return on(browserEvents.changed, z.unknown(), load);
  }, [load]);

  const act = async (id: string, what: 'signIn' | 'check') => {
    setBusy(id);
    try {
      const v = await call(browserChannels[what], { id });
      if (what === 'signIn') toast.info(`Sign in to ${v.name} in the window that opened, then close that window.`);
      else toast(STATE[v.state].text);
      load();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="space-y-2 pt-2" data-testid="websites">
      <h2 className="text-base font-semibold">Websites</h2>
      <p className="text-[13px] text-muted-foreground">
        Each website has its own browser profile on this PC. You sign in yourself in a normal Chrome window, then close it. Agents use the profile only for that website. Profiles hold live sign-ins: they are never in backups or logs.
      </p>
      {sites && !sites.length ? (
        <Card>
          <CardContent className="flex items-center gap-3 p-4 text-sm text-muted-foreground" data-testid="websites-empty">
            <Globe className="size-4" /> No website uses the browser yet. A website is added only after its rules on browser use are checked.
          </CardContent>
        </Card>
      ) : null}
      {sites?.map((s) => (
        <Card key={s.id} data-testid="website-row" data-site={s.id}>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4 text-[13px]">
            <div className="space-y-1">
              <div className="flex items-center gap-2 font-medium">
                {s.name}
                <Badge tone={STATE[s.state].tone} data-testid="website-state" data-state={s.state}>
                  {STATE[s.state].text}
                </Badge>
              </div>
              <p className="text-muted-foreground">
                {s.origin}
                {s.channel ? ` · ${CHANNEL_LABEL[s.channel]}` : ''}
                {s.checkedAt ? ` · checked ${s.checkedAt.slice(0, 16).replace('T', ' ')}` : ''}
              </p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => void act(s.id, 'signIn')} disabled={busy === s.id || s.open} data-testid="website-signin">
                <LogIn /> Sign in
              </Button>
              <Button size="sm" variant="outline" onClick={() => void act(s.id, 'check')} loading={busy === s.id} disabled={busy === s.id || s.open} data-testid="website-check">
                <RefreshCw /> Check
              </Button>
            </div>
          </CardContent>
        </Card>
      ))}
    </section>
  );
}
