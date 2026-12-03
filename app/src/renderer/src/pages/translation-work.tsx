import { BookA, FilePlus2, FileText, Languages, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { bytes } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import { translationChannels, type Glossary, type TrDirection, type TrView, type TrWork } from '@shared/ipc/translation';
import type { OrderView } from '@shared/ipc/orders';

/**
 * English-Urdu translation work for one order (TASK-078).
 * 1. The original (pasted or from a file), cut into lines. 2. The AI translates; code checks numbers,
 * names and glossary terms, and the AI translates it back. 3. The owner reads and edits every line.
 * 4. Rozi makes a PDF and a Word file in the order's folder.
 */

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function GlossaryEditor() {
  const [rows, setRows] = useState<Glossary | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    call(translationChannels.glossary, undefined).then(setRows, (e) => toast.error(errorText(e)));
  }, []);
  if (!rows) return null;
  const set = (r: Glossary) => {
    setRows(r);
    setDirty(true);
  };
  const save = async () => {
    setBusy(true);
    try {
      setRows(await call(translationChannels.saveGlossary, { glossary: rows.filter((r) => r.en.trim() && r.ur.trim()) }));
      setDirty(false);
      toast.success('Glossary saved');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={`Glossary (${rows.length})`}
      action={
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" onClick={() => set([...rows, { en: '', ur: '' }])} data-testid="tr-gl-add">
            <Plus /> Add
          </Button>
          <Button size="sm" variant="outline" onClick={save} loading={busy} disabled={!dirty} data-testid="tr-gl-save">
            {dirty ? 'Save' : 'Saved'}
          </Button>
        </div>
      }
    >
      <p className="text-[12px] text-muted-foreground">The same words for every customer. Rozi checks that each translation uses them.</p>
      <div className="max-h-56 space-y-1 overflow-y-auto" data-testid="tr-glossary">
        {rows.map((r, i) => (
          <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-1">
            <Input value={r.en} placeholder="English" onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, en: e.target.value } : x)))} data-testid="tr-gl-en" />
            <Input dir="rtl" value={r.ur} placeholder="اردو" onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, ur: e.target.value } : x)))} data-testid="tr-gl-ur" />
            <Button size="sm" variant="ghost" aria-label="Remove" onClick={() => set(rows.filter((_, j) => j !== i))}>
              <Trash2 />
            </Button>
          </div>
        ))}
      </div>
    </Section>
  );
}

function List({ items, tone, title, testid }: { items: string[]; tone: 'danger' | 'warning'; title: string; testid: string }) {
  if (!items.length) return null;
  return (
    <div className={tone === 'danger' ? 'rounded-md border border-danger/40 bg-danger/5 p-3 text-[13px]' : 'rounded-md border border-warning/40 bg-warning-soft p-3 text-[13px]'} data-testid={testid}>
      <div className="mb-1 font-medium">
        {title} ({items.length})
      </div>
      <ul className="max-h-60 list-disc space-y-1 overflow-y-auto pl-4">
        {items.map((p, i) => (
          <li key={i}>{p}</li>
        ))}
      </ul>
    </div>
  );
}

export function TranslationWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<TrView | null>(null);
  const [work, setWork] = useState<TrWork | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const show = (v: TrView) => {
    setView(v);
    setWork(v.work);
    setDirty(false);
  };

  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setPreview(null);
    setError(null);
    call(translationChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: TrWork) => {
    setWork(w);
    setDirty(true);
  };

  /** Runs one step. Unsaved edits are saved first, so every step uses what the owner sees. */
  const step = async (name: string, fn: (orderId: string) => Promise<TrView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(translationChannels.save, { orderId: order.id, work }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const translate = (all: boolean) =>
    step(all ? 'again' : 'translate', async (orderId) => {
      const v = await call(translationChannels.translate, { orderId, all });
      setPreview(null);
      toast.success('Translation ready. Read every line.');
      return v;
    });
  const back = () => step('back', (orderId) => call(translationChannels.back, { orderId }));
  const save = () => step('save', async () => void toast.success('Translation saved'));
  const showPreview = () => step('preview', async (orderId) => setPreview((await call(translationChannels.preview, { orderId })).png));
  const make = () =>
    step('make', async (orderId) => {
      const v = await call(translationChannels.make, { orderId });
      toast.success('PDF and Word files made');
      return v;
    });
  const addFile = (f: File) =>
    step('file', async (orderId) => {
      const r = await call(translationChannels.addFile, { orderId, name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
      toast.success(r.note ? `File added. ${r.note}` : 'File added');
      return r.view;
    });

  const fromDir = work?.direction === 'ur-en' ? 'rtl' : 'ltr';
  const toDir = work?.direction === 'en-ur' ? 'rtl' : 'ltr';
  const translated = !!work?.parts.some((p) => p.target.trim());
  const sourceChanged = !!work && !!view && work.source !== view.work.source;
  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1220px)] flex-col" title={`Translation: ${order?.customerName ?? ''}`} description="Rozi checks numbers, names and glossary words. You read every line before delivery. No legal or certified translation.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_360px] gap-4" data-testid="tr-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <Section
                title="1. The original"
                action={
                  <>
                    <input
                      ref={fileInput}
                      type="file"
                      accept=".docx,.pdf,.txt,.md"
                      className="hidden"
                      data-testid="tr-file-input"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) void addFile(f);
                      }}
                    />
                    <Button size="sm" variant="ghost" loading={busy === 'file'} onClick={() => fileInput.current?.click()}>
                      <FilePlus2 /> Add file
                    </Button>
                  </>
                }
              >
                <Textarea rows={6} dir={fromDir} value={work.source} onChange={(e) => edit({ ...work, source: e.target.value })} placeholder="Paste the text. Each line is translated as one part." data-testid="tr-source" />
                <div className="flex flex-wrap items-end gap-3">
                  <div className="space-y-1">
                    <div className="text-[12px] text-muted-foreground">Direction</div>
                    <Segmented<TrDirection> ariaLabel="Direction" value={work.direction} onChange={(direction) => edit({ ...work, direction })} options={[{ value: 'en-ur', label: 'English → اردو' }, { value: 'ur-en', label: 'اردو → English' }]} />
                  </div>
                  <label className="min-w-40 flex-1 space-y-1">
                    <span className="text-[12px] text-muted-foreground">Title for the files (optional)</span>
                    <Input value={work.title} onChange={(e) => edit({ ...work, title: e.target.value })} data-testid="tr-title" />
                  </label>
                  <Button onClick={() => void translate(false)} loading={busy === 'translate'} disabled={!!busy && busy !== 'translate'} data-testid="tr-translate">
                    <Languages /> {translated ? 'Translate new lines' : 'Translate with AI'}
                  </Button>
                  {translated ? (
                    <Button variant="outline" onClick={() => void translate(true)} loading={busy === 'again'} disabled={!!busy && busy !== 'again'} data-testid="tr-again">
                      <RotateCcw /> Translate all again
                    </Button>
                  ) : null}
                </div>
                {sourceChanged ? <p className="text-[12px] text-muted-foreground">The lines below follow the original after you save.</p> : null}
              </Section>

              {work.parts.length ? (
                <Section title={`2. Lines (${work.parts.length})`}>
                  <div className="space-y-2">
                    {work.parts.map((p, i) => (
                      <div key={i} className="grid grid-cols-2 gap-2 rounded-md bg-muted/40 p-2" data-testid="tr-part">
                        <div className="text-[13px]" dir={fromDir}>
                          <span className="me-1 text-[11px] text-muted-foreground">{i + 1}</span>
                          {p.source}
                        </div>
                        <div className="space-y-1">
                          <Textarea
                            rows={Math.min(6, Math.max(2, Math.ceil(p.target.length / 60)))}
                            dir={toDir}
                            value={p.target}
                            onChange={(e) => edit({ ...work, parts: work.parts.map((x, j) => (j === i ? { ...x, target: e.target.value } : x)) })}
                            data-testid="tr-target"
                          />
                          {p.back ? (
                            <div className="text-[12px] text-muted-foreground" dir={fromDir} data-testid="tr-back">
                              <span className="font-medium">Back: </span>
                              {p.back}
                              {p.backOf !== p.target ? <span className="ms-1 text-warning">(old)</span> : null}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </Section>
              ) : null}
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <List items={view?.blockers ?? []} tone="danger" title="Fix these before the files" testid="tr-blockers" />
              <List items={view?.checks ?? []} tone="warning" title="Check these" testid="tr-checks" />
              {view && translated && !view.blockers.length && !view.checks.length ? (
                <p className="text-[13px] text-muted-foreground" data-testid="tr-ok">
                  Rozi found no number, name or glossary problem. You still read every line.
                </p>
              ) : null}
              {view?.madeAt ? <p className="text-[12px] text-muted-foreground">Translated by {view.model} · {new Date(view.madeAt).toLocaleString()}</p> : null}

              {translated ? (
                <>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => void back()} loading={busy === 'back'} data-testid="tr-back-btn">
                      Translate back again
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void showPreview()} loading={busy === 'preview'} data-testid="tr-preview-btn">
                      Show page
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void save()} loading={busy === 'save'} disabled={!dirty} data-testid="tr-save">
                      {dirty ? 'Save' : 'Saved'}
                    </Button>
                    <Button size="sm" onClick={() => void make()} loading={busy === 'make'} data-testid="tr-make">
                      <FileText /> Make PDF and Word
                    </Button>
                  </div>
                  {preview ? <img src={`data:image/png;base64,${preview}`} alt="Translation page 1" className="w-full rounded-md border shadow-sm" data-testid="tr-preview" /> : null}
                </>
              ) : null}

              {view?.files.length ? (
                <div className="space-y-1 text-[13px]" data-testid="tr-files">
                  <div className="text-muted-foreground">Files in the order's folder</div>
                  {view.files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
                      onClick={() => order && call(translationChannels.open, { orderId: order.id, name: f.name }).catch((e) => toast.error(errorText(e)))}
                      data-testid="tr-file"
                    >
                      <FileText className="size-3.5" /> <span className="flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground">{bytes(f.bytes)}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="tr-error">
                  {error}
                </p>
              ) : null}

              <details className="rounded-lg">
                <summary className="flex cursor-pointer items-center gap-1 text-[13px] text-muted-foreground">
                  <BookA className="size-3.5" /> App glossary
                </summary>
                <div className="mt-2">
                  <GlossaryEditor />
                </div>
              </details>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
