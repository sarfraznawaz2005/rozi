import { FileText, FileUp, Languages, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { call, errorText } from '@renderer/lib/ipc';
import type { OrderView } from '@shared/ipc/orders';
import { srtTime, subtitleChannels, SUB_SRT_MAX, type SubView, type SubWork } from '@shared/ipc/subtitles';
import type { TrDirection } from '@shared/ipc/translation';
import { Field, Files, Group, Problems } from './work-parts';

/**
 * Subtitles and Urdu copy for one order (TASK-086). The owner pastes or picks the SRT. The AI translates
 * the cue text only; times stay. The owner reads and edits each cue, then Rozi makes the SRT and a Word
 * copy, both labelled "draft, not certified".
 */

export function SubtitleWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<SubView | null>(null);
  const [work, setWork] = useState<SubWork | null>(null);
  const [srt, setSrt] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const show = (v: SubView) => {
    setView(v);
    setWork(v.work);
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setSrt('');
    setError(null);
    call(subtitleChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: SubWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<SubView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(subtitleChannels.save, { orderId: order.id, work }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const loadSrt = (text: string) =>
    step('load', async (orderId) => {
      const v = await call(subtitleChannels.load, { orderId, srt: text });
      setSrt('');
      toast.success(`${v.work.cues.length} subtitles loaded`);
      return v;
    });
  const pickFile = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > SUB_SRT_MAX) return setError('The file is too big for one order.');
    await loadSrt(await f.text());
  };
  const translate = (all: boolean) => step(all ? 'all' : 'translate', (orderId) => call(subtitleChannels.translate, { orderId, all }));
  const make = () =>
    step('make', async (orderId) => {
      const v = await call(subtitleChannels.make, { orderId });
      toast.success('SRT and Word copy made');
      return v;
    });

  const cues = work?.cues ?? [];
  const translated = cues.filter((c) => c.target.trim()).length;
  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1180px)] flex-col" title={`Subtitles: ${order?.customerName ?? ''}`} description="AI draft. You read every line. The files say “draft, not certified”.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_360px] gap-4" data-testid="sub-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="flex flex-wrap items-end gap-3">
                <Group label="Direction">
                  <Segmented<TrDirection> ariaLabel="Direction" value={work.direction} onChange={(direction) => edit({ ...work, direction })} options={[{ value: 'en-ur', label: 'English → Urdu' }, { value: 'ur-en', label: 'Urdu → English' }]} />
                </Group>
                <div className="min-w-56 flex-1">
                  <Field label="Title (for the file names)">
                    <Input value={work.title} maxLength={120} onChange={(e) => edit({ ...work, title: e.target.value })} data-testid="sub-title" />
                  </Field>
                </div>
              </div>
              <Field label={cues.length ? 'Paste a new SRT to replace it (cues that did not change keep their translation)' : 'Paste the SRT file text'}>
                <Textarea rows={cues.length ? 3 : 8} className="font-mono text-[12px]" value={srt} onChange={(e) => setSrt(e.target.value)} placeholder={'1\n00:00:01,000 --> 00:00:03,500\nWelcome to my kitchen.'} data-testid="sub-srt" />
              </Field>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => void loadSrt(srt)} disabled={!srt.trim()} loading={busy === 'load'} data-testid="sub-load">
                  Load pasted text
                </Button>
                <Button size="sm" variant="outline" onClick={() => fileInput.current?.click()}>
                  <FileUp /> Pick an SRT file
                </Button>
                <input ref={fileInput} type="file" accept=".srt,.vtt,text/plain" className="hidden" onChange={(e) => void pickFile(e.target.files?.[0]).finally(() => (e.target.value = ''))} data-testid="sub-file-input" />
              </div>
              {cues.length ? (
                <div className="space-y-2" data-testid="sub-cues">
                  {cues.map((c, i) => (
                    <div key={i} className="grid grid-cols-[110px_1fr_1fr] gap-2 rounded-md border p-2 text-[13px]" data-testid="sub-cue">
                      <div className="font-mono text-[11px] text-muted-foreground">
                        {i + 1}
                        <br />
                        {srtTime(c.start)}
                        <br />
                        {srtTime(c.end)}
                      </div>
                      <div className="whitespace-pre-wrap" dir="auto">
                        {c.source}
                      </div>
                      <Textarea
                        rows={2}
                        dir={work.direction === 'en-ur' ? 'rtl' : 'ltr'}
                        value={c.target}
                        onChange={(e) => edit({ ...work, cues: cues.map((x, j) => (j === i ? { ...x, target: e.target.value } : x)) })}
                        data-testid="sub-target"
                      />
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void step('save', async () => void toast.success('Saved'))} loading={busy === 'save'} disabled={!dirty} data-testid="sub-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" onClick={() => void translate(false)} loading={busy === 'translate'} disabled={!cues.length || translated === cues.length} data-testid="sub-translate">
                  <Languages /> Translate
                </Button>
                <Button size="sm" variant="outline" onClick={() => void translate(true)} loading={busy === 'all'} disabled={!translated} data-testid="sub-translate-all">
                  <RotateCcw /> Translate all again
                </Button>
                <Button size="sm" onClick={() => void make()} loading={busy === 'make'} disabled={!dirty && !!view?.blockers.length} data-testid="sub-make">
                  <FileText /> Make SRT and copy
                </Button>
              </div>
              {cues.length ? (
                <p className="text-[12px] text-muted-foreground" data-testid="sub-count">
                  {translated} of {cues.length} subtitles translated{view?.model ? ` by ${view.model}` : ''}.
                </p>
              ) : null}
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="sub-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view ? <Problems blockers={view.blockers} checks={view.checks} prefix="sub" /> : null}
              {view ? <Files files={view.files} prefix="sub" onOpen={(name) => call(subtitleChannels.open, { orderId: view.orderId, name })} /> : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
