import { FileImage, FileText } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { bytes } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import { menuChannels, menuText, parseMenuText, type MenuLang, type MenuStyle, type MenuView, type MenuWork } from '@shared/ipc/menus';
import type { OrderView } from '@shared/ipc/orders';

/**
 * Menus and price lists for one order (TASK-080). The owner types the shop's sections, items and prices
 * (from the shop, never guessed), picks the language and the look, and Rozi makes a PDF and a PNG. No AI.
 */

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[12px] text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
/** A label above buttons. Not a <label>: that would give its name to the first button. */
function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[12px] text-muted-foreground">{label}</div>
      <div>{children}</div>
    </div>
  );
}

const PLACEHOLDER = `# Karahi | کڑاہی | Half / Full
Chicken karahi | چکن کڑاہی | 950 / 1,800
Mutton karahi | مٹن کڑاہی | 1,600 / 3,100 | Fresh daily
# Drinks | مشروبات
Tea | چائے | 80`;

export function MenuWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<MenuView | null>(null);
  const [work, setWork] = useState<MenuWork | null>(null);
  const [lines, setLines] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const show = (v: MenuView) => {
    setView(v);
    setWork(v.work);
    setLines(menuText(v.work.sections));
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setPreview(null);
    setError(null);
    call(menuChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: MenuWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<MenuView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(menuChannels.save, { orderId: order.id, work: { ...work, sections: parseMenuText(lines) } }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const save = () => step('save', async () => void toast.success('Saved'));
  const showPreview = () => step('preview', async (orderId) => setPreview((await call(menuChannels.preview, { orderId })).png));
  const make = () =>
    step('make', async (orderId) => {
      const v = await call(menuChannels.make, { orderId });
      toast.success('PDF and PNG made');
      return v;
    });

  const pdf = view?.files.find((f) => f.kind === 'pdf');
  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1180px)] flex-col" title={`Menu: ${order?.customerName ?? ''}`} description="Rozi does the layout. You get every price from the shop, and read the page with them before print.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_380px] gap-4" data-testid="menu-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="flex flex-wrap items-end gap-3">
                <Group label="Kind">
                  <Segmented<MenuWork['kind']> ariaLabel="Kind" value={work.kind} onChange={(kind) => edit({ ...work, kind })} options={[{ value: 'menu', label: 'Menu' }, { value: 'prices', label: 'Price list' }]} />
                </Group>
                <Group label="Language">
                  <Segmented<MenuLang> ariaLabel="Menu language" value={work.lang} onChange={(lang) => edit({ ...work, lang })} options={[{ value: 'both', label: 'Both' }, { value: 'en', label: 'English' }, { value: 'ur', label: 'اردو Urdu' }]} />
                </Group>
                <Group label="Look">
                  <Segmented<MenuStyle> ariaLabel="Menu look" value={work.style} onChange={(style) => edit({ ...work, style })} options={[{ value: 'classic', label: 'Classic' }, { value: 'bold', label: 'Bold' }, { value: 'plain', label: 'Black and white' }]} />
                </Group>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Shop name in English">
                  <Input value={work.shopName} onChange={(e) => edit({ ...work, shopName: e.target.value })} data-testid="menu-shop" />
                </Field>
                <Field label="Shop name in Urdu">
                  <Input dir="rtl" value={work.shopNameUr} onChange={(e) => edit({ ...work, shopNameUr: e.target.value })} data-testid="menu-shop-ur" />
                </Field>
                <Field label="Phone">
                  <Input value={work.phone} onChange={(e) => edit({ ...work, phone: e.target.value })} data-testid="menu-phone" />
                </Field>
                <Field label="Address">
                  <Input dir="auto" value={work.address} onChange={(e) => edit({ ...work, address: e.target.value })} />
                </Field>
              </div>
              <Field label='Items, one per line: English name | Urdu name | price | note. A section line starts with "#". Two prices: 950 / 1,800.'>
                <Textarea rows={14} dir="auto" className="font-mono text-[13px]" value={lines} onChange={(e) => (setLines(e.target.value), setDirty(true))} placeholder={PLACEHOLDER} data-testid="menu-lines" />
              </Field>
              <Field label="Last line (optional)">
                <Input dir="auto" value={work.footer} onChange={(e) => edit({ ...work, footer: e.target.value })} placeholder="Home delivery 12 pm - 11 pm" />
              </Field>
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void save()} loading={busy === 'save'} disabled={!dirty} data-testid="menu-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" variant="outline" onClick={() => void showPreview()} loading={busy === 'preview'} data-testid="menu-preview-btn">
                  Show page
                </Button>
                <Button size="sm" onClick={() => void make()} loading={busy === 'make'} disabled={!dirty && !!view?.blockers.length} data-testid="menu-make">
                  <FileText /> Make PDF and PNG
                </Button>
              </div>
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="menu-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view && (view.blockers.length || view.checks.length) ? (
                <ul className="space-y-1 text-[13px]" data-testid="menu-checks">
                  {view.blockers.map((b) => (
                    <li key={b} className="text-danger" data-testid="menu-blocker">
                      {b}
                    </li>
                  ))}
                  {view.checks.map((c) => (
                    <li key={c} className="text-warning" data-testid="menu-check">
                      {c}
                    </li>
                  ))}
                </ul>
              ) : null}
              {view?.files.length ? (
                <div className="space-y-1 text-[13px]" data-testid="menu-files">
                  <div className="text-muted-foreground">Files in the order's folder</div>
                  {view.files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
                      onClick={() => order && call(menuChannels.open, { orderId: order.id, name: f.name }).catch((e) => toast.error(errorText(e)))}
                      data-testid="menu-file"
                    >
                      {f.kind === 'pdf' ? <FileText className="size-3.5" /> : <FileImage className="size-3.5" />} <span className="flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground">{bytes(f.bytes)}</span>
                    </button>
                  ))}
                  {pdf?.pages && pdf.pages > 1 ? <p className="text-warning" data-testid="menu-pages">The PDF has {pdf.pages} pages. The PNG shows page 1 only.</p> : null}
                </div>
              ) : null}
              {preview ? <img src={`data:image/png;base64,${preview}`} alt="Menu page 1" className="w-full rounded-md border shadow-sm" data-testid="menu-preview" /> : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
