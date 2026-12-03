import { FileSpreadsheet } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { bytes } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import { sheetChannels, type SheetCustomer, type SheetItem, type SheetKind, type SheetLang, type SheetView, type SheetWork } from '@shared/ipc/sheets';
import type { OrderView } from '@shared/ipc/orders';

/**
 * Excel stock, udhaar and invoice sheets for one order (TASK-079). The owner picks the kind and the
 * language, types the shop's items or customers (one per line), and Rozi makes the workbook. No AI.
 */

const amount = (s: string | undefined): number | null => {
  const n = Number((s ?? '').replace(/rs\.?|,|\s/gi, ''));
  return (s ?? '').trim() && Number.isFinite(n) && n >= 0 ? n : null;
};
const cells = (line: string) => line.split(',').map((x) => x.trim());
const show = (n: number | null) => (n === null ? '' : String(n));

export function parseItems(text: string): SheetItem[] {
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      const [name = '', unit = '', price, opening, reorder] = cells(l);
      return { name: name.slice(0, 80), unit: unit.slice(0, 20), price: amount(price), opening: amount(opening), reorder: amount(reorder) };
    })
    .filter((i) => i.name);
}
export function parseCustomers(text: string): SheetCustomer[] {
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      const [name = '', phone = '', opening] = cells(l);
      return { name: name.slice(0, 80), phone: phone.slice(0, 30), opening: amount(opening) };
    })
    .filter((c) => c.name);
}
const itemsText = (items: SheetItem[]) => items.map((i) => [i.name, i.unit, show(i.price), show(i.opening), show(i.reorder)].join(', ').replace(/(, )+$/, '')).join('\n');
const customersText = (cs: SheetCustomer[]) => cs.map((c) => [c.name, c.phone, show(c.opening)].join(', ').replace(/(, )+$/, '')).join('\n');

function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={className ?? 'block space-y-1'}>
      <span className="text-[12px] text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

const TRAINING = [
  'Open the file with the shopkeeper on their PC or phone.',
  'Go through the How to use sheet together.',
  'Type one practice line together, and show how the grey cells change.',
  'Delete the practice lines when they can do it alone.',
  'Show them how to save a copy every week.',
];

export function SheetWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<SheetView | null>(null);
  const [work, setWork] = useState<SheetWork | null>(null);
  const [lists, setLists] = useState({ items: '', customers: '' });
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const showView = (v: SheetView) => {
    setView(v);
    setWork(v.work);
    setLists({ items: itemsText(v.work.items), customers: customersText(v.work.customers) });
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setError(null);
    call(sheetChannels.get, { orderId: order.id }).then(showView, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: SheetWork) => {
    setWork(w);
    setDirty(true);
  };
  const current = (): SheetWork | null => (work ? { ...work, items: parseItems(lists.items), customers: parseCustomers(lists.customers) } : null);

  const step = async (name: string, fn: (orderId: string) => Promise<SheetView | void>) => {
    const w = current();
    if (!order || !w) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) showView(await call(sheetChannels.save, { orderId: order.id, work: w }));
      const v = await fn(order.id);
      if (v) showView(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const save = () => step('save', async () => void toast.success('Saved'));
  const make = () =>
    step('make', async (orderId) => {
      const v = await call(sheetChannels.make, { orderId });
      toast.success('Excel file made');
      return v;
    });

  const kind = work?.kind;
  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1000px)] flex-col" title={`Excel sheet: ${order?.customerName ?? ''}`} description="Rozi builds the sheet with working formulas. You train the shop to use it.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_300px] gap-4" data-testid="sheet-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <div className="text-[12px] text-muted-foreground">Sheet</div>
                  <div>
                    <Segmented<SheetKind> ariaLabel="Sheet kind" value={work.kind} onChange={(k) => edit({ ...work, kind: k })} options={[{ value: 'stock', label: 'Stock' }, { value: 'udhaar', label: 'Udhaar' }, { value: 'invoice', label: 'Invoice' }]} />
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="text-[12px] text-muted-foreground">Language</div>
                  <div>
                    <Segmented<SheetLang> ariaLabel="Sheet language" value={work.lang} onChange={(lang) => edit({ ...work, lang })} options={[{ value: 'en', label: 'English' }, { value: 'ur', label: 'اردو Urdu' }]} />
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <Field label="Shop name">
                  <Input value={work.shopName} onChange={(e) => edit({ ...work, shopName: e.target.value })} data-testid="sheet-shop" />
                </Field>
                <Field label="Shop phone">
                  <Input value={work.shopPhone} onChange={(e) => edit({ ...work, shopPhone: e.target.value })} />
                </Field>
                <Field label="Shop address">
                  <Input value={work.shopAddress} onChange={(e) => edit({ ...work, shopAddress: e.target.value })} />
                </Field>
              </div>
              {kind === 'udhaar' ? (
                <Field label="Customers, one per line: name, phone, old balance">
                  <Textarea rows={10} dir="auto" value={lists.customers} onChange={(e) => (setLists({ ...lists, customers: e.target.value }), setDirty(true))} placeholder={'Ahmed Ali, 0300 1112223, 1000\nBilal'} data-testid="sheet-customers" />
                </Field>
              ) : (
                <Field label={kind === 'stock' ? 'Items, one per line: name, unit, price, opening stock, reorder at' : 'Items for the price list (optional), one per line: name, unit, price'}>
                  <Textarea rows={10} dir="auto" value={lists.items} onChange={(e) => (setLists({ ...lists, items: e.target.value }), setDirty(true))} placeholder={'Rice 50kg bag, bag, 9000, 10, 3\nSugar, kg, 150, 40, 10'} data-testid="sheet-items" />
                </Field>
              )}
              <div className="flex flex-wrap items-center gap-4 text-[13px]">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={work.practice} onChange={(e) => edit({ ...work, practice: e.target.checked })} data-testid="sheet-practice" />
                  Add practice lines for training
                </label>
                {kind !== 'invoice' ? (
                  <label className="flex items-center gap-2">
                    Empty lines to type in
                    <Input type="number" className="w-24" min={20} max={2000} value={work.rows} onChange={(e) => edit({ ...work, rows: Math.max(20, Math.min(2000, Math.round(Number(e.target.value) || 20))) })} />
                  </label>
                ) : null}
              </div>
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void save()} loading={busy === 'save'} disabled={!dirty} data-testid="sheet-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" onClick={() => void make()} loading={busy === 'make'} data-testid="sheet-make">
                  <FileSpreadsheet /> Make Excel file
                </Button>
              </div>
              {view?.files.length ? (
                <div className="space-y-1 text-[13px]" data-testid="sheet-files">
                  <div className="text-muted-foreground">Files in the order's folder</div>
                  {view.files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
                      onClick={() => order && call(sheetChannels.open, { orderId: order.id, name: f.name }).catch((e) => toast.error(errorText(e)))}
                      data-testid="sheet-file"
                    >
                      <FileSpreadsheet className="size-3.5" /> <span className="flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground">{bytes(f.bytes)}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="sheet-error">
                  {error}
                </p>
              ) : null}
              <div className="rounded-lg border p-3 text-[13px]">
                <div className="mb-1 font-medium">Train the shop</div>
                <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
                  {TRAINING.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ol>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
