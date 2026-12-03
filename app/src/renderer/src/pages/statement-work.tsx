import { FileText, PenLine } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { call, errorText } from '@renderer/lib/ipc';
import type { OrderView } from '@shared/ipc/orders';
import { PS_MIN_WORDS, statementChannels, wordCount, type PsView, type PsWork } from '@shared/ipc/statements';
import { Field, Files, Problems } from './work-parts';

/**
 * Personal statement editing for one order (TASK-088). The owner pastes the student's own draft. The AI
 * edits language, order and length; code checks that it added no number, name or claim. The owner reads
 * the edit with the student (ethics check), then Rozi makes a Word file and a PDF.
 */

export function StatementWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<PsView | null>(null);
  const [work, setWork] = useState<PsWork | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const show = (v: PsView) => {
    setView(v);
    setWork(v.work);
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setError(null);
    call(statementChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: PsWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<PsView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(statementChannels.save, { orderId: order.id, work }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const draftWords = work ? wordCount(work.source) : 0;
  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[92vh] w-[min(96vw,1180px)] flex-col"
        title={`Personal statement: ${order?.customerName ?? ''}`}
        description="Rozi edits the student's own draft. It never adds facts. Read the edit with the student before you send it."
      >
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_340px] gap-4" data-testid="ps-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="grid grid-cols-[1fr_160px] gap-2">
                <Field label="What it is for">
                  <Input value={work.purpose} maxLength={160} placeholder="MSc Data Science, University of Leeds" onChange={(e) => edit({ ...work, purpose: e.target.value })} data-testid="ps-purpose" />
                </Field>
                <Field label="Word limit (optional)">
                  <Input
                    type="number"
                    min={100}
                    max={3000}
                    value={work.wordLimit ?? ''}
                    onChange={(e) => edit({ ...work, wordLimit: e.target.value ? Math.max(100, Math.min(3000, Math.round(Number(e.target.value)))) : null })}
                    data-testid="ps-limit"
                  />
                </Field>
              </div>
              <Field label={`The student's own draft (${draftWords} words${draftWords < PS_MIN_WORDS ? `, ${PS_MIN_WORDS} at least` : ''})`}>
                <Textarea rows={10} value={work.source} onChange={(e) => edit({ ...work, source: e.target.value })} data-testid="ps-source" />
              </Field>
              <Field label={`The edit (${wordCount(work.edited)} words). You can change it.`}>
                <Textarea rows={14} value={work.edited} onChange={(e) => edit({ ...work, edited: e.target.value })} placeholder="Click Edit draft." data-testid="ps-edited" />
              </Field>
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void step('save', async () => void toast.success('Saved'))} loading={busy === 'save'} disabled={!dirty} data-testid="ps-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" onClick={() => void step('edit', (orderId) => call(statementChannels.edit, { orderId }))} loading={busy === 'edit'} disabled={draftWords < PS_MIN_WORDS} data-testid="ps-edit">
                  <PenLine /> {work.edited ? 'Edit draft again' : 'Edit draft'}
                </Button>
                <Button
                  size="sm"
                  onClick={() =>
                    void step('make', async (orderId) => {
                      const v = await call(statementChannels.make, { orderId });
                      toast.success('Word file and PDF made');
                      return v;
                    })
                  }
                  loading={busy === 'make'}
                  disabled={!dirty && !!view?.blockers.length}
                  data-testid="ps-make"
                >
                  <FileText /> Make Word and PDF
                </Button>
              </div>
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="ps-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view ? <Problems blockers={view.blockers} checks={view.checks} prefix="ps" /> : null}
              {view?.work.changes.length ? (
                <div className="space-y-1 text-[13px]" data-testid="ps-changes">
                  <div className="text-muted-foreground">What the AI changed{view.model ? ` (${view.model})` : ''}</div>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {view.work.changes.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {view ? <Files files={view.files} prefix="ps" onOpen={(name) => call(statementChannels.open, { orderId: view.orderId, name })} /> : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
