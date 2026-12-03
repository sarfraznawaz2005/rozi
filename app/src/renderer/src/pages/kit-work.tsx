import { Copy, FileText, Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { call, errorText } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { appChannels } from '@shared/ipc/app';
import { isKit, KIT_INFO, kitChannels, type KitView, type KitWork } from '@shared/ipc/kits';
import type { OrderView } from '@shared/ipc/orders';
import { Field, Files, Problems } from './work-parts';

/**
 * Text kits for one order (Epic 3B): Google Business Profile, WhatsApp Business app, property listing.
 * The owner types the facts. Rozi writes the pieces and checks them against the facts. The owner copies
 * each piece, or makes a text file and a PDF for the shop.
 */

async function copy(text: string, what: string) {
  try {
    await call(appChannels.copyText, { text });
    toast.success(`${what} copied`);
  } catch (err) {
    toast.error('Could not copy', { description: errorText(err) });
  }
}

export function KitWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<KitView | null>(null);
  const [work, setWork] = useState<KitWork | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const show = (v: KitView) => {
    setView(v);
    setWork(v.work);
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setError(null);
    call(kitChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: KitWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<KitView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(kitChannels.save, { orderId: order.id, work }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const kit = order && isKit(order.service) ? order.service : null;
  const info = kit ? KIT_INFO[kit] : null;
  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1240px)] flex-col" title={`${info?.title ?? 'Kit'}: ${order?.customerName ?? ''}`} description={info?.intro ?? ''}>
        {!work || !info ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[360px_minmax(0,1fr)_300px] gap-4" data-testid="kit-work">
            <div className="min-h-0 space-y-2.5 overflow-y-auto pr-1" data-testid="kit-facts">
              <div className="text-[13px] font-medium">Facts from the owner</div>
              {info.fields.map((f) => {
                const value = work.facts[f.key] ?? '';
                const set = (v: string) => edit({ ...work, facts: { ...work.facts, [f.key]: v } });
                return (
                  <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`}>
                    {f.kind === 'line' ? (
                      <Input value={value} maxLength={f.max} placeholder={f.placeholder} onChange={(e) => set(e.target.value)} data-testid={`kit-fact-${f.key}`} />
                    ) : (
                      <Textarea rows={f.kind === 'lines' ? 4 : 3} value={value} maxLength={f.max} placeholder={f.placeholder} onChange={(e) => set(e.target.value)} data-testid={`kit-fact-${f.key}`} />
                    )}
                  </Field>
                );
              })}
            </div>

            <div className="min-h-0 space-y-3 overflow-y-auto pr-1" data-testid="kit-pieces">
              {view?.fixed.length ? (
                <div className="space-y-1.5 rounded-md border p-2.5 text-[13px]" data-testid="kit-fixed">
                  <div className="text-muted-foreground">Rozi writes these from the facts</div>
                  {view.fixed.map((x) => (
                    <div key={x.label} className="flex gap-2">
                      <span className="w-32 shrink-0 text-muted-foreground">{x.label}</span>
                      <span className="flex-1 whitespace-pre-wrap">{x.text}</span>
                      <Button size="sm" variant="ghost" onClick={() => void copy(x.text, x.label)} aria-label={`Copy ${x.label}`}>
                        <Copy />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
              {!work.pieces.length ? <p className="text-[13px] text-muted-foreground">Type the facts, then click Write kit.</p> : null}
              {work.pieces.map((p) => (
                <div key={p.key} className="space-y-1" data-testid="kit-piece">
                  <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
                    <span className="flex-1">{p.label}</span>
                    <span className={cn(p.text.length > p.max && 'text-danger')}>
                      {p.text.length}/{p.max}
                    </span>
                    <Button size="sm" variant="ghost" onClick={() => void copy(p.text, p.label)} data-testid="kit-piece-copy" aria-label={`Copy ${p.label}`}>
                      <Copy /> Copy
                    </Button>
                  </div>
                  <Textarea
                    rows={Math.min(8, Math.max(2, Math.ceil(p.max / 120)))}
                    value={p.text}
                    dir={p.lang === 'ur' ? 'rtl' : undefined}
                    lang={p.lang}
                    className={cn(p.lang === 'ur' && 'leading-loose')}
                    onChange={(e) => edit({ ...work, pieces: work.pieces.map((x) => (x.key === p.key ? { ...x, text: e.target.value } : x)) })}
                    data-testid={`kit-piece-${p.key}`}
                  />
                </div>
              ))}
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void step('save', async () => void toast.success('Saved'))} loading={busy === 'save'} disabled={!dirty} data-testid="kit-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" onClick={() => void step('write', (orderId) => call(kitChannels.write, { orderId }))} loading={busy === 'write'} data-testid="kit-write">
                  <Sparkles /> {work.pieces.length ? 'Write kit again' : 'Write kit'}
                </Button>
                <Button
                  size="sm"
                  onClick={() =>
                    void step('make', async (orderId) => {
                      const v = await call(kitChannels.make, { orderId });
                      toast.success('Text file and PDF made');
                      return v;
                    })
                  }
                  loading={busy === 'make'}
                  disabled={!dirty && !!view?.blockers.length}
                  data-testid="kit-make"
                >
                  <FileText /> Make text and PDF
                </Button>
              </div>
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="kit-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view ? <Problems blockers={view.blockers} checks={view.checks} prefix="kit" /> : null}
              {view?.model ? <p className="text-[12px] text-muted-foreground">Written by {view.model}</p> : null}
              {view ? <Files files={view.files} prefix="kit" onOpen={(name) => call(kitChannels.open, { orderId: view.orderId, name })} /> : null}
              {view ? (
                <div className="space-y-1 text-[12px]" data-testid="kit-steps">
                  <div className="text-muted-foreground">Steps and rules</div>
                  <ol className="list-decimal space-y-1 pl-4">
                    {view.steps.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
