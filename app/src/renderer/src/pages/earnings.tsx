import { Check, ClipboardPaste, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { Badge, Card, CardContent, Input, PageHeader, Textarea } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { KIND_LABEL, type PastePlatform } from '@shared/earnings/earnings';
import { type EarningView, earningsChannels, earningsEvents } from '@shared/ipc/earnings';
import { EarningsTotals } from './earnings-totals';

/**
 * Earnings (TASK-149). Only real records, each with its source. Totals, charts and the tax export: TASK-162, TASK-163.
 * Gumroad sales come from its API; other platforms from a page you paste, checked line by line, confirmed by you.
 */
export function EarningsPage() {
  const [data, setData] = useState<{ records: EarningView[]; proposed: EarningView[] } | null>(null);
  const load = useCallback(() => {
    call(earningsChannels.list).then(setData, (e) => toast.error(errorText(e)));
  }, []);
  useEffect(() => load(), [load]);
  useEffect(() => on(earningsEvents.changed, z.unknown(), load), [load]);
  return (
    <div className="space-y-4">
      <PageHeader title="Earnings" description="Real money only, each row with its source. Rozi never makes up income." />
      <GumroadSync />
      <PasteBox />
      {data && data.proposed.length > 0 && (
        <section className="space-y-2" data-testid="earnings-proposed">
          <h2 className="font-medium">Waiting for your yes</h2>
          <p className="text-[13px] text-muted-foreground">Read each line from your page. Yes records it; No drops it.</p>
          {data.proposed.map((e) => (
            <Row key={e.id} e={e} ask />
          ))}
        </section>
      )}
      <EarningsTotals />
      <section className="space-y-2" data-testid="earnings-records">
        <h2 className="font-medium">Records</h2>
        {data === null ? (
          <p className="text-[13px] text-muted-foreground">Loading...</p>
        ) : data.records.length === 0 ? (
          <p className="text-[13px] text-muted-foreground" data-testid="earnings-empty">
            No earnings recorded yet.
          </p>
        ) : (
          data.records.map((e) => <Row key={e.id} e={e} />)
        )}
      </section>
    </div>
  );
}

const money = (e: EarningView) => `${(e.amountMinor / 100).toFixed(2)} ${e.currency}`;

function Row({ e, ask }: { e: EarningView; ask?: boolean }) {
  const [busy, setBusy] = useState(false);
  const decide = async (yes: boolean) => {
    setBusy(true);
    try {
      await call(earningsChannels.decide, { id: e.id, yes });
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid={ask ? 'earning-proposed' : 'earning-row'} data-id={e.id}>
      <CardContent className="space-y-1 pt-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium" data-testid="earning-amount">
            {money(e)}
          </span>
          <Badge tone="neutral">{KIND_LABEL[e.kind]}</Badge>
          <span className="text-muted-foreground">
            {e.platform}
            {e.occurredOn ? `, ${e.occurredOn}` : ''}
            {e.label ? `, ${e.label}` : ''}
          </span>
          {e.feeMinor !== null && <span className="text-muted-foreground">fee {(e.feeMinor / 100).toFixed(2)} {e.currency}</span>}
          {e.refunded && <Badge tone="warning">Refunded</Badge>}
          {e.chargedback && <Badge tone="warning">Disputed</Badge>}
        </div>
        <p className="text-muted-foreground" data-testid="earning-source">
          Source: {e.sourceKind === 'gumroad_api' ? `Gumroad sales API, sale ${e.sourceRef}` : 'your pasted page'} ({e.sourceUrl}). Read by {e.readBy}.
        </p>
        {e.sourceKind === 'paste' && (
          <p className="rounded bg-muted px-2 py-1 font-mono text-[12px]" data-testid="earning-evidence">
            {e.evidence}
          </p>
        )}
        {ask && (
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => void decide(true)} data-testid="earning-yes">
              <Check className="size-4" /> Yes, record it
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide(false)} data-testid="earning-no">
              <X className="size-4" /> No
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function GumroadSync() {
  const [busy, setBusy] = useState(false);
  const sync = async () => {
    setBusy(true);
    try {
      const r = await call(earningsChannels.gumroadSync);
      toast.success(`Gumroad: ${r.added} new sale(s), ${r.updated} change(s).${r.skipped.length ? ` ${r.skipped[0]}` : ''}`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="earnings-gumroad">
      <CardContent className="space-y-2 pt-3 text-[13px]">
        <p className="font-medium">Gumroad sales</p>
        <p className="text-muted-foreground">Reads your sales from Gumroad's API with the token in Settings. The token needs the view_sales scope. Rozi keeps the amount, fee, date and product, never the buyer's email.</p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void sync()} data-testid="earnings-sync">
          <RefreshCw className="size-4" /> {busy ? 'Reading...' : 'Read Gumroad sales'}
        </Button>
      </CardContent>
    </Card>
  );
}

const PLATFORMS: [PastePlatform, string][] = [
  ['freelancer', 'Freelancer.com'],
  ['upwork', 'Upwork'],
  ['fiverr', 'Fiverr'],
  ['payoneer', 'Payoneer'],
  ['bank', 'Bank or wallet'],
  ['other', 'Other'],
];

function PasteBox() {
  const [platform, setPlatform] = useState<PastePlatform>('freelancer');
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const read = async () => {
    setBusy(true);
    try {
      const r = await call(earningsChannels.paste, { platform, url: url.trim(), text });
      toast.success(`${r.proposed.length} row(s) wait for your yes${r.duplicates ? `, ${r.duplicates} already known` : ''}.`);
      setText('');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="earnings-paste">
      <CardContent className="space-y-2 pt-3 text-[13px]">
        <p className="font-medium">Paste a platform page</p>
        <p className="text-muted-foreground">Open your transactions or payments page, select all its text, copy it, and paste it here with the page address. Emails, phone numbers and card numbers are removed before the Accountant reads it.</p>
        <div className="flex flex-wrap gap-2">
          <select className="rounded border bg-background px-2 py-1" value={platform} onChange={(e) => setPlatform(e.target.value as PastePlatform)} data-testid="earnings-platform">
            {PLATFORMS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          <Input className="min-w-80 flex-1" placeholder="https://... (the page address)" value={url} onChange={(e) => setUrl(e.target.value)} data-testid="earnings-url" />
        </div>
        <Textarea rows={6} maxLength={50000} placeholder="Paste the page text here." value={text} onChange={(e) => setText(e.target.value)} data-testid="earnings-text" />
        <Button size="sm" disabled={busy || text.trim().length < 10 || !url.trim()} onClick={() => void read()} data-testid="earnings-read">
          <ClipboardPaste className="size-4" /> {busy ? 'Reading...' : 'Read the page'}
        </Button>
      </CardContent>
    </Card>
  );
}
