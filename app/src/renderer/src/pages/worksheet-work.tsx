import { FileText, PenLine, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { call, errorText } from '@renderer/lib/ipc';
import type { OrderView } from '@shared/ipc/orders';
import { totalMarks, WS_TYPE_INFO, WS_TYPES, worksheetChannels, type WsLang, type WsQuestion, type WsView, type WsWork } from '@shared/ipc/worksheets';
import { Field, Files, Group, Problems } from './work-parts';

/**
 * Worksheets and exam papers for one order (TASK-083). The owner types what the teacher wants. The AI
 * drafts the questions and answers; code checks their form and counts the marks. The teacher checks
 * every answer. Rozi makes the paper and a draft answer key as PDFs.
 */

const num = (v: string, min: number, max: number, step = 1) => Math.max(min, Math.min(max, Math.round(Number(v || 0) / step) * step));

function QuestionCard({ q, n, lang, onChange, onRemove }: { q: WsQuestion; n: number; lang: WsLang; onChange: (q: WsQuestion) => void; onRemove: () => void }) {
  const dir = lang === 'ur' ? 'rtl' : 'ltr';
  return (
    <div className="space-y-1.5 rounded-md border p-2" data-testid="ws-question" data-type={q.type}>
      <div className="flex items-center justify-between text-[12px] text-muted-foreground">
        <span>
          {n}. {WS_TYPE_INFO[q.type].label}
        </span>
        <Button size="sm" variant="ghost" aria-label={`Remove question ${n}`} onClick={onRemove}>
          <Trash2 />
        </Button>
      </div>
      <Textarea rows={2} dir={dir} value={q.text} onChange={(e) => onChange({ ...q, text: e.target.value })} data-testid="ws-q-text" />
      {q.type === 'mcq' ? (
        <div className="grid grid-cols-2 gap-1">
          {[0, 1, 2, 3].map((i) => (
            <Input key={i} dir={dir} value={q.options[i] ?? ''} placeholder={'ABCD'[i]} onChange={(e) => onChange({ ...q, options: [0, 1, 2, 3].map((j) => (j === i ? e.target.value : (q.options[j] ?? ''))) })} data-testid="ws-q-option" />
          ))}
        </div>
      ) : null}
      <Field label={q.type === 'mcq' ? 'Right option (A, B, C or D)' : q.type === 'truefalse' ? 'Answer (True or False)' : 'Answer'}>
        {q.type === 'short' || q.type === 'long' ? (
          <Textarea rows={2} dir={dir} value={q.answer} onChange={(e) => onChange({ ...q, answer: e.target.value })} data-testid="ws-q-answer" />
        ) : (
          <Input dir={q.type === 'blank' ? dir : 'ltr'} value={q.answer} onChange={(e) => onChange({ ...q, answer: e.target.value })} data-testid="ws-q-answer" />
        )}
      </Field>
    </div>
  );
}

export function WorksheetWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<WsView | null>(null);
  const [work, setWork] = useState<WsWork | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const show = (v: WsView) => {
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
    call(worksheetChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: WsWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<WsView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(worksheetChannels.save, { orderId: order.id, work }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const write = (all: boolean) => step(all ? 'all' : 'write', (orderId) => call(worksheetChannels.write, { orderId, all }));

  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1240px)] flex-col" title={`Worksheet: ${order?.customerName ?? ''}`} description="AI draft for a teacher. The teacher checks every question and answer before the paper is used.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_380px] gap-4" data-testid="ws-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="flex flex-wrap items-end gap-3">
                <Group label="Language">
                  <Segmented<WsLang> ariaLabel="Paper language" value={work.lang} onChange={(lang) => edit({ ...work, lang })} options={[{ value: 'en', label: 'English' }, { value: 'ur', label: 'اردو Urdu' }]} />
                </Group>
                <Field label="Time (minutes)">
                  <Input type="number" className="w-24" min={5} max={240} value={work.minutes} onChange={(e) => edit({ ...work, minutes: num(e.target.value, 5, 240) })} data-testid="ws-minutes" />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Field label="School">
                  <Input dir="auto" maxLength={80} value={work.school} onChange={(e) => edit({ ...work, school: e.target.value })} data-testid="ws-school" />
                </Field>
                <Field label="Subject">
                  <Input dir="auto" maxLength={60} value={work.subject} onChange={(e) => edit({ ...work, subject: e.target.value })} data-testid="ws-subject" />
                </Field>
                <Field label="Class">
                  <Input dir="auto" maxLength={30} value={work.grade} placeholder="Class 6" onChange={(e) => edit({ ...work, grade: e.target.value })} data-testid="ws-grade" />
                </Field>
                <Field label="Topic or chapter">
                  <Input dir="auto" maxLength={120} value={work.topic} onChange={(e) => edit({ ...work, topic: e.target.value })} data-testid="ws-topic" />
                </Field>
              </div>
              <div className="grid grid-cols-5 gap-2 text-[12px]" data-testid="ws-counts">
                {WS_TYPES.map((t) => (
                  <div key={t} className="space-y-1 rounded-md border p-2">
                    <div className="font-medium">{WS_TYPE_INFO[t].label}</div>
                    <Field label="How many">
                      <Input type="number" min={0} max={30} value={work.counts[t]} onChange={(e) => edit({ ...work, counts: { ...work.counts, [t]: num(e.target.value, 0, 30) } })} data-testid={`ws-count-${t}`} />
                    </Field>
                    <Field label="Marks each">
                      <Input type="number" min={0.5} max={20} step={0.5} value={work.marks[t]} onChange={(e) => edit({ ...work, marks: { ...work.marks, [t]: num(e.target.value, 0.5, 20, 0.5) } })} />
                    </Field>
                  </div>
                ))}
              </div>
              <Field label="The chapter text or the teacher's notes (optional). Questions use only these facts when given.">
                <Textarea rows={4} dir="auto" value={work.notes} onChange={(e) => edit({ ...work, notes: e.target.value })} data-testid="ws-notes" />
              </Field>
              {work.questions.length ? (
                <div className="space-y-2" data-testid="ws-questions">
                  {work.questions.map((q, i) => (
                    <QuestionCard
                      key={i}
                      q={q}
                      n={i + 1}
                      lang={work.lang}
                      onChange={(nq) => edit({ ...work, questions: work.questions.map((x, j) => (j === i ? nq : x)) })}
                      onRemove={() => edit({ ...work, questions: work.questions.filter((_, j) => j !== i) })}
                    />
                  ))}
                </div>
              ) : null}
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void step('save', async () => void toast.success('Saved'))} loading={busy === 'save'} disabled={!dirty} data-testid="ws-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" onClick={() => void write(false)} loading={busy === 'write'} data-testid="ws-write">
                  <PenLine /> {work.questions.length ? 'Write missing questions' : 'Write questions'}
                </Button>
                <Button size="sm" variant="outline" onClick={() => void write(true)} loading={busy === 'all'} disabled={!work.questions.length} data-testid="ws-write-all">
                  <RotateCcw /> Write all again
                </Button>
                <Button size="sm" variant="outline" onClick={() => void step('preview', async (orderId) => setPreview((await call(worksheetChannels.preview, { orderId })).png))} loading={busy === 'preview'} disabled={!work.questions.length} data-testid="ws-preview-btn">
                  Show page 1
                </Button>
                <Button
                  size="sm"
                  onClick={() =>
                    void step('make', async (orderId) => {
                      const v = await call(worksheetChannels.make, { orderId });
                      toast.success('Paper and answer key made');
                      return v;
                    })
                  }
                  loading={busy === 'make'}
                  disabled={!dirty && !!view?.blockers.length}
                  data-testid="ws-make"
                >
                  <FileText /> Make paper and key
                </Button>
              </div>
              <p className="text-[13px]" data-testid="ws-total">
                {work.questions.length} questions, total marks <b>{totalMarks(work)}</b>
                {view?.model ? <span className="text-muted-foreground"> · written by {view.model}</span> : null}
              </p>
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="ws-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view ? <Problems blockers={view.blockers} checks={view.checks} prefix="ws" /> : null}
              {view ? <Files files={view.files} prefix="ws" onOpen={(name) => call(worksheetChannels.open, { orderId: view.orderId, name })} /> : null}
              {preview ? <img src={`data:image/png;base64,${preview}`} alt="Paper page 1" className="w-full rounded-md border shadow-sm" data-testid="ws-preview" /> : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
