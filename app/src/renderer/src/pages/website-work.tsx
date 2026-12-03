import { Globe } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { call, errorText } from '@renderer/lib/ipc';
import type { OrderView } from '@shared/ipc/orders';
import { parseSiteItems, siteItemsText, websiteChannels, type SiteColor, type SiteLang, type WebsiteView, type WebsiteWork } from '@shared/ipc/website';
import { Field, Files, Problems } from './work-parts';

/**
 * Simple shop website (TASK-089, test-only). The owner types the shop's facts. Rozi builds one page from a
 * template, with no AI. It makes the HTML file and a phone-size picture. Off until the quick earning gate passes.
 */

const TEXT: { key: keyof WebsiteWork; label: string; max: number; rows?: number; rtl?: boolean }[] = [
  { key: 'shopName', label: 'Shop name (English)', max: 80 },
  { key: 'shopNameUr', label: 'Shop name (Urdu)', max: 80, rtl: true },
  { key: 'tagline', label: 'One line about the shop (English)', max: 140 },
  { key: 'taglineUr', label: 'One line about the shop (Urdu)', max: 140, rtl: true },
  { key: 'about', label: 'About the shop (English)', max: 800, rows: 3 },
  { key: 'aboutUr', label: 'About the shop (Urdu)', max: 800, rows: 3, rtl: true },
  { key: 'hours', label: 'Hours', max: 160 },
  { key: 'address', label: 'Address', max: 200 },
  { key: 'phone', label: 'Phone', max: 40 },
  { key: 'whatsapp', label: 'WhatsApp number', max: 40 },
  { key: 'mapLink', label: 'Google Maps share link (optional)', max: 300 },
];

export function WebsiteWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<WebsiteView | null>(null);
  const [work, setWork] = useState<WebsiteWork | null>(null);
  const [items, setItems] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const show = (v: WebsiteView) => {
    setView(v);
    setWork(v.work);
    setItems(siteItemsText(v.work.items));
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setError(null);
    call(websiteChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: WebsiteWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<WebsiteView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(websiteChannels.save, { orderId: order.id, work: { ...work, items: parseSiteItems(items) } }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1100px)] flex-col" title={`Shop website: ${order?.customerName ?? ''}`} description="Test-only. Rozi builds one page from your facts. The shop puts it online.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_300px] gap-4" data-testid="site-work">
            <div className="min-h-0 space-y-2.5 overflow-y-auto pr-1">
              <div className="grid grid-cols-2 gap-2">
                <Field label="Language">
                  <Select<SiteLang> ariaLabel="Language" value={work.lang} onChange={(v) => edit({ ...work, lang: v })} options={[{ value: 'both', label: 'English and Urdu' }, { value: 'en', label: 'English' }, { value: 'ur', label: 'Urdu' }]} />
                </Field>
                <Field label="Colour">
                  <Select<SiteColor> ariaLabel="Colour" value={work.color} onChange={(v) => edit({ ...work, color: v })} options={(['teal', 'blue', 'maroon', 'green'] as const).map((c) => ({ value: c, label: c[0]!.toUpperCase() + c.slice(1) }))} />
                </Field>
              </div>
              {TEXT.map((f) => {
                const value = String(work[f.key] ?? '');
                const set = (v: string) => edit({ ...work, [f.key]: v });
                const common = { value, maxLength: f.max, dir: f.rtl ? 'rtl' : undefined, lang: f.rtl ? 'ur' : undefined, 'data-testid': `site-${f.key}` } as const;
                return (
                  <Field key={f.key} label={f.label}>
                    {f.rows ? <Textarea rows={f.rows} {...common} onChange={(e) => set(e.target.value)} /> : <Input {...common} onChange={(e) => set(e.target.value)} />}
                  </Field>
                );
              })}
            </div>
            <div className="min-h-0 space-y-1 overflow-y-auto pr-1">
              <Field label="What the shop offers, one per line: English | Urdu | price">
                <Textarea
                  rows={18}
                  value={items}
                  onChange={(e) => (setItems(e.target.value), setDirty(true))}
                  placeholder={'Haircut | بال کٹوائی | 300\nShave | شیو | 150'}
                  data-testid="site-items"
                />
              </Field>
              <p className="text-[12px] text-muted-foreground">Get every price from the shop. Rozi writes no price and no claim of its own.</p>
            </div>
            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              {view?.off ? (
                <p className="rounded-md border border-warning/40 p-2.5 text-[13px] text-warning" data-testid="site-off">
                  {view.off}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void step('save', async () => void toast.success('Saved'))} loading={busy === 'save'} disabled={!dirty} data-testid="site-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button
                  size="sm"
                  onClick={() =>
                    void step('make', async (orderId) => {
                      const v = await call(websiteChannels.make, { orderId });
                      toast.success('Site file and phone picture made');
                      return v;
                    })
                  }
                  loading={busy === 'make'}
                  disabled={!!view?.off || (!dirty && !!view?.blockers.length)}
                  data-testid="site-make"
                >
                  <Globe /> Make site
                </Button>
              </div>
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="site-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view ? <Problems blockers={view.blockers} checks={view.checks} prefix="site" /> : null}
              {view ? <Files files={view.files} prefix="site" onOpen={(name) => call(websiteChannels.open, { orderId: view.orderId, name })} /> : null}
              <p className="text-[12px] text-muted-foreground">Click the picture to see the page. The HTML file opens in its folder: give it to the shop, or put it online with the shop's own free account.</p>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
