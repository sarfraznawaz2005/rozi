import { ChevronDown, Copy, Megaphone, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Badge, Card, CardContent, Input, Label } from '@renderer/components/ui/primitives';
import { timeAgo } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { appChannels } from '@shared/ipc/app';
import { salesKitChannels, type SalesKitView } from '@shared/ipc/sales-kit';

/**
 * Sales Kit (TASK-074): per service, an OLX ad, a WhatsApp Status text, a price list and sample work.
 * The owner sets the prices, Rozi writes the text, and the owner copies and posts it by hand.
 */

type Line = { item: string; price: string };

async function copy(text: string, what: string) {
  try {
    await call(appChannels.copyText, { text });
    toast.success(`${what} copied`);
  } catch (err) {
    toast.error('Could not copy', { description: errorText(err) });
  }
}

function Piece({ title, text, testid, mark }: { title: string; text: string; testid: string; mark?: boolean }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">{title}</span>
        <Button size="sm" variant="ghost" onClick={() => void copy(text, title)} data-testid="kit-copy" aria-label={`Copy ${title}`}>
          <Copy /> Copy
        </Button>
      </div>
      <pre
        dir="auto"
        data-testid={testid}
        className={cn('max-h-72 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/40 p-3 font-sans text-[13px] leading-relaxed', mark && 'border-dashed border-warning')}
      >
        {text}
      </pre>
    </div>
  );
}

function KitCard({ k, onChange }: { k: SalesKitView; onChange: (k: SalesKitView) => void }) {
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<Line[]>(() => (k.prices.length ? k.prices.map((p) => ({ item: p.item, price: String(p.pricePkr) })) : [{ item: '', price: '' }]));
  const [saving, setSaving] = useState(false);
  const [making, setMaking] = useState(false);

  const parsed = lines.map((l) => ({ item: l.item.trim(), pricePkr: Number(l.price.replace(/rs\.?/i, '').replaceAll(',', '').trim()) }));
  const dirty = parsed.map((p) => `${p.item}=${p.pricePkr}`).join('|') !== k.prices.map((p) => `${p.item}=${p.pricePkr}`).join('|');

  const save = async () => {
    const prices = parsed;
    if (prices.some((p) => !Number.isInteger(p.pricePkr) || p.pricePkr < 1)) return toast.error('Each price must be a whole number of rupees.');
    setSaving(true);
    try {
      onChange(await call(salesKitChannels.setPrices, { service: k.service, prices }));
      toast.success('Prices saved');
    } catch (err) {
      toast.error('Could not save the prices', { description: errorText(err) });
    } finally {
      setSaving(false);
    }
  };
  const make = async () => {
    setMaking(true);
    try {
      onChange(await call(salesKitChannels.make, { service: k.service }));
      toast.success('Kit ready. Read it before you post it.');
    } catch (err) {
      toast.error('Could not make the kit', { description: errorText(err) });
    } finally {
      setMaking(false);
    }
  };

  const status = !k.prices.length
    ? { label: 'No prices', tone: 'neutral' as const }
    : !k.kit
      ? { label: 'Not made', tone: 'primary' as const }
      : k.stale
        ? { label: 'Old prices', tone: 'warning' as const }
        : { label: 'Ready', tone: 'success' as const };

  return (
    <Card data-testid="kit-card" data-service={k.service}>
      <CardContent className="p-4">
        <button type="button" className="flex w-full items-start gap-3 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{k.label}</span>
              <Badge tone={status.tone} data-testid="kit-status">
                {status.label}
              </Badge>
              <ChevronDown className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-180')} />
            </div>
            <div className="mt-0.5 text-[13px] text-muted-foreground">{k.hint ? `Estimate: ${k.hint}. Check real prices first.` : 'No estimate. Check real prices first.'}</div>
          </div>
        </button>

        {open ? (
          <div className="mt-4 space-y-5 border-t pt-4">
            <div className="space-y-2">
              <Label>Your prices</Label>
              <p className="text-[12px] text-muted-foreground">Use prices from your own research on OLX and local groups. The kit uses only these prices.</p>
              {lines.map((l, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input
                    aria-label="What the customer gets"
                    placeholder="What the customer gets, e.g. CV with cover letter"
                    value={l.item}
                    maxLength={80}
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, item: e.target.value } : x)))}
                    data-testid="kit-price-item"
                  />
                  <Input
                    aria-label="Price in rupees"
                    placeholder="Rs"
                    inputMode="numeric"
                    className="w-28"
                    value={l.price}
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))}
                    data-testid="kit-price-amount"
                  />
                  <Button size="icon-sm" variant="subtle" aria-label="Remove this price" disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                    <Trash2 />
                  </Button>
                </div>
              ))}
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={lines.length >= 10} onClick={() => setLines([...lines, { item: '', price: '' }])} data-testid="kit-price-add">
                  <Plus /> Add a price
                </Button>
                <Button size="sm" variant="outline" disabled={!dirty} loading={saving} onClick={() => void save()} data-testid="kit-prices-save">
                  Save prices
                </Button>
                <Button size="sm" disabled={!k.prices.length || dirty} loading={making} onClick={() => void make()} data-testid="kit-make">
                  <Sparkles /> {k.kit ? 'Make again' : 'Make kit'}
                </Button>
              </div>
              {making ? <p className="text-[12px] text-muted-foreground">Rozi is writing the kit. This can take a minute.</p> : null}
            </div>

            {k.stale ? (
              <p className="text-[13px] text-warning" data-testid="kit-stale">
                You changed the prices after this kit was made. Make it again before you post it.
              </p>
            ) : null}

            {k.priceList ? <Piece title="Price list" text={k.priceList} testid="kit-price-list" /> : null}
            {k.kit ? (
              <>
                <p className="text-[12px] text-muted-foreground">
                  Made {timeAgo(k.kit.madeAt)}. Read every word before you post it. You post it yourself on OLX and in WhatsApp Status.
                </p>
                <Piece title="OLX ad title" text={k.kit.olxTitle} testid="kit-olx-title" />
                <Piece title="OLX ad" text={k.kit.olxBody} testid="kit-olx-body" />
                <Piece title="WhatsApp Status" text={k.kit.statusText} testid="kit-status-text" />
                <Piece title={`Sample work: ${k.kit.sample.title}`} text={k.kit.sample.text} testid="kit-sample" mark />
              </>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** stopped: paused and retired services (kill rule, TASK-076). Their kits are hidden. */
export function SalesKitPanel({ stopped }: { stopped: Set<string> }) {
  const [kits, setKits] = useState<SalesKitView[] | null>(null);
  useEffect(() => {
    void call(salesKitChannels.list).then(setKits, (err: unknown) => toast.error('Could not load the Sales Kit', { description: errorText(err) }));
  }, []);

  if (!kits) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return (
    <div className="space-y-3" data-testid="sales-kit">
      <div className="flex items-start gap-2 text-[13px] text-muted-foreground">
        <Megaphone className="mt-0.5 size-4 shrink-0" />
        <p>
          For each service: set your prices, then Rozi writes an OLX ad, a WhatsApp Status text and a sample. Samples use made-up details and carry a SAMPLE mark. You post
          each one by hand. No bulk messages.
        </p>
      </div>
      {kits.filter((k) => !stopped.has(k.service)).map((k) => (
        <KitCard key={k.service} k={k} onChange={(n) => setKits((all) => all && all.map((x) => (x.service === n.service ? n : x)))} />
      ))}
    </div>
  );
}
