import { FileImage, FileText } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { bytes } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import { FLYER_MAX_POINTS, FLYER_SIZES, flyerChannels, parsePoints, pointsText, type FlyerLang, type FlyerLook, type FlyerSize, type FlyerView, type FlyerWork } from '@shared/ipc/flyers';
import type { OrderView } from '@shared/ipc/orders';
import { POST_ICONS, type PostIcon } from '@shared/ipc/social';

/**
 * Text-and-template flyers for one order (TASK-082). The owner types the shop's words and prices (from
 * the shop, never guessed), picks the language, look, size and icon, and Rozi makes a PDF and a PNG.
 * No AI and no AI images.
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

/** The longest text each box takes (the same limits as FlyerWork). */
const MAX: Partial<Record<keyof FlyerWork, number>> = { shopName: 80, shopNameUr: 80, headline: 60, headlineUr: 60, offer: 24, offerUr: 24, until: 60, untilUr: 60, phone: 40, address: 120 };

const PLACEHOLDER = `Free home delivery | مفت ہوم ڈیلیوری
Fresh every morning | ہر صبح تازہ
Open 9 am - 11 pm | صبح 9 سے رات 11 بجے تک`;

export function FlyerWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<FlyerView | null>(null);
  const [work, setWork] = useState<FlyerWork | null>(null);
  const [lines, setLines] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const show = (v: FlyerView) => {
    setView(v);
    setWork(v.work);
    setLines(pointsText(v.work.points));
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setPreview(null);
    setError(null);
    call(flyerChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: FlyerWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<FlyerView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(flyerChannels.save, { orderId: order.id, work: { ...work, points: parsePoints(lines) } }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const save = () => step('save', async () => void toast.success('Saved'));
  const showPreview = () => step('preview', async (orderId) => setPreview((await call(flyerChannels.preview, { orderId })).png));
  const make = () =>
    step('make', async (orderId) => {
      const v = await call(flyerChannels.make, { orderId });
      toast.success('PDF and PNG made');
      return v;
    });

  const text = (key: keyof FlyerWork, label: string, testId: string, rtl = false, placeholder = '') =>
    work ? (
      <Field label={label}>
        <Input dir={rtl ? 'rtl' : 'auto'} value={String(work[key])} maxLength={MAX[key]} placeholder={placeholder} onChange={(e) => edit({ ...work, [key]: e.target.value })} data-testid={testId} />
      </Field>
    ) : null;
  const pointCount = lines.split(/\r?\n/).filter((l) => l.trim()).length;

  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1180px)] flex-col" title={`Flyer: ${order?.customerName ?? ''}`} description="Rozi does the layout. You get every word and price from the shop, and read the flyer with them before print.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_380px] gap-4" data-testid="flyer-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="flex flex-wrap items-end gap-3">
                <Group label="Language">
                  <Segmented<FlyerLang> ariaLabel="Flyer language" value={work.lang} onChange={(lang) => edit({ ...work, lang })} options={[{ value: 'both', label: 'Both' }, { value: 'en', label: 'English' }, { value: 'ur', label: 'اردو Urdu' }]} />
                </Group>
                <Group label="Look">
                  <Segmented<FlyerLook> ariaLabel="Flyer look" value={work.look} onChange={(look) => edit({ ...work, look })} options={[{ value: 'sunrise', label: 'Sunrise' }, { value: 'ocean', label: 'Ocean' }, { value: 'mono', label: 'Black and white' }]} />
                </Group>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <Group label="Size">
                  <Select<FlyerSize> ariaLabel="Flyer size" value={work.size} onChange={(size) => edit({ ...work, size })} options={(Object.keys(FLYER_SIZES) as FlyerSize[]).map((s) => ({ value: s, label: FLYER_SIZES[s].label }))} />
                </Group>
                <Group label="Icon">
                  <Select<PostIcon> ariaLabel="Flyer icon" value={work.icon} onChange={(icon) => edit({ ...work, icon })} options={POST_ICONS.map((i) => ({ value: i, label: i }))} />
                </Group>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {text('shopName', 'Shop name in English', 'flyer-shop')}
                {text('shopNameUr', 'Shop name in Urdu', 'flyer-shop-ur', true)}
                {text('headline', 'Headline in English (60 letters at most)', 'flyer-headline', false, 'Eid sale on all suits')}
                {text('headlineUr', 'Headline in Urdu', 'flyer-headline-ur', true)}
                {text('offer', 'Offer badge (optional)', 'flyer-offer', false, '20% OFF')}
                {text('offerUr', 'Offer badge in Urdu (optional)', 'flyer-offer-ur', true)}
                {text('until', 'Until (optional)', 'flyer-until', false, 'Till 30 November')}
                {text('untilUr', 'Until in Urdu (optional)', 'flyer-until-ur', true)}
                {text('phone', 'Phone or WhatsApp', 'flyer-phone')}
                {text('address', 'Address or area', 'flyer-address')}
              </div>
              <Field label={`Points, one per line: English | Urdu. ${FLYER_MAX_POINTS} at most.`}>
                <Textarea rows={6} dir="auto" className="font-mono text-[13px]" value={lines} onChange={(e) => (setLines(e.target.value), setDirty(true))} placeholder={PLACEHOLDER} data-testid="flyer-points" />
              </Field>
              {pointCount > FLYER_MAX_POINTS ? (
                <p className="text-[13px] text-warning" data-testid="flyer-too-many">
                  Only the first {FLYER_MAX_POINTS} points go on the flyer.
                </p>
              ) : null}
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void save()} loading={busy === 'save'} disabled={!dirty} data-testid="flyer-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" variant="outline" onClick={() => void showPreview()} loading={busy === 'preview'} data-testid="flyer-preview-btn">
                  Show flyer
                </Button>
                <Button size="sm" onClick={() => void make()} loading={busy === 'make'} disabled={!dirty && !!view?.blockers.length} data-testid="flyer-make">
                  <FileText /> Make PDF and PNG
                </Button>
              </div>
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="flyer-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view && (view.blockers.length || view.checks.length) ? (
                <ul className="space-y-1 text-[13px]" data-testid="flyer-checks">
                  {view.blockers.map((b) => (
                    <li key={b} className="text-danger" data-testid="flyer-blocker">
                      {b}
                    </li>
                  ))}
                  {view.checks.map((c) => (
                    <li key={c} className="text-warning" data-testid="flyer-check">
                      {c}
                    </li>
                  ))}
                </ul>
              ) : null}
              {view?.files.length ? (
                <div className="space-y-1 text-[13px]" data-testid="flyer-files">
                  <div className="text-muted-foreground">Files in the order's folder</div>
                  {view.files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
                      onClick={() => order && call(flyerChannels.open, { orderId: order.id, name: f.name }).catch((e) => toast.error(errorText(e)))}
                      data-testid="flyer-file"
                    >
                      {f.kind === 'pdf' ? <FileText className="size-3.5" /> : <FileImage className="size-3.5" />} <span className="flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground">{bytes(f.bytes)}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {preview ? <img src={`data:image/png;base64,${preview}`} alt="Flyer" className="w-full rounded-md border shadow-sm" data-testid="flyer-preview" /> : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
