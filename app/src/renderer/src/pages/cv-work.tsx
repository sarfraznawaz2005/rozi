import { FilePlus2, FileText, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { bytes } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import { cvChannels, type CoverLetter, type CvLang, type CvView, type CvWork, type Resume } from '@shared/ipc/cv';
import type { OrderView } from '@shared/ipc/orders';

/**
 * CV and cover letter work for one order (TASK-077).
 * 1. Facts: the customer's request, the old CV file, notes. 2. The AI makes a draft. 3. The owner edits it.
 * 4. Rozi makes the PDFs in the order's folder. Code checks the draft against the facts and lists what to check.
 */

const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

const EMPTY_RESUME: Resume = {
  basics: { name: '', label: '', email: '', phone: '', location: { city: '' }, summary: '' },
  work: [],
  education: [],
  skills: [],
  languages: [],
  certificates: [],
};
const EMPTY_LETTER: CoverLetter = { to: '', subject: '', paragraphs: [''], closing: '' };

function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={className ?? 'block space-y-1'}>
      <span className="text-[12px] text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function ResumeEditor({ r, set, rtl }: { r: Resume; set: (r: Resume) => void; rtl: boolean }) {
  const dir = rtl ? 'rtl' : 'ltr';
  const b = r.basics;
  const basics = (patch: Partial<Resume['basics']>) => set({ ...r, basics: { ...b, ...patch } });
  const job = (i: number, patch: Partial<Resume['work'][number]>) => set({ ...r, work: r.work.map((w, j) => (j === i ? { ...w, ...patch } : w)) });
  const edu = (i: number, patch: Partial<Resume['education'][number]>) => set({ ...r, education: r.education.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  const remove = (i: number) => (
    <Button size="sm" variant="ghost" aria-label="Remove" onClick={() => set({ ...r, work: r.work.filter((_, j) => j !== i) })}>
      <Trash2 />
    </Button>
  );
  return (
    <div className="space-y-3" dir={dir}>
      <Section title="Customer">
        <div className="grid grid-cols-2 gap-2">
          <Field label="Name">
            <Input value={b.name} onChange={(e) => basics({ name: e.target.value })} data-testid="cv-name" />
          </Field>
          <Field label="Job title">
            <Input value={b.label} onChange={(e) => basics({ label: e.target.value })} />
          </Field>
          <Field label="Phone">
            <Input dir="ltr" value={b.phone} onChange={(e) => basics({ phone: e.target.value })} data-testid="cv-phone" />
          </Field>
          <Field label="Email">
            <Input dir="ltr" value={b.email} onChange={(e) => basics({ email: e.target.value })} data-testid="cv-email" />
          </Field>
          <Field label="City">
            <Input value={b.location.city} onChange={(e) => basics({ location: { city: e.target.value } })} />
          </Field>
        </div>
        <Field label="Profile">
          <Textarea rows={3} value={b.summary} onChange={(e) => basics({ summary: e.target.value })} />
        </Field>
      </Section>

      <Section
        title="Experience"
        action={
          <Button size="sm" variant="ghost" onClick={() => set({ ...r, work: [...r.work, { name: '', position: '', startDate: '', endDate: '', highlights: [] }] })}>
            <Plus /> Add job
          </Button>
        }
      >
        {r.work.map((w, i) => (
          <div key={i} className="space-y-2 rounded-md bg-muted/40 p-2" data-testid="cv-job">
            <div className="grid grid-cols-[1fr_1fr_6rem_6rem_auto] items-end gap-2">
              <Field label="Job title">
                <Input value={w.position} onChange={(e) => job(i, { position: e.target.value })} />
              </Field>
              <Field label="Company or place">
                <Input value={w.name} onChange={(e) => job(i, { name: e.target.value })} />
              </Field>
              <Field label="From">
                <Input dir="ltr" value={w.startDate} onChange={(e) => job(i, { startDate: e.target.value })} />
              </Field>
              <Field label="To">
                <Input dir="ltr" value={w.endDate} onChange={(e) => job(i, { endDate: e.target.value })} />
              </Field>
              {remove(i)}
            </div>
            <Field label="What they did (one line each)">
              <Textarea rows={3} value={w.highlights.join('\n')} onChange={(e) => job(i, { highlights: e.target.value.split('\n') })} onBlur={(e) => job(i, { highlights: lines(e.target.value) })} />
            </Field>
          </div>
        ))}
      </Section>

      <Section
        title="Education"
        action={
          <Button size="sm" variant="ghost" onClick={() => set({ ...r, education: [...r.education, { institution: '', studyType: '', area: '', startDate: '', endDate: '', score: '' }] })}>
            <Plus /> Add
          </Button>
        }
      >
        {r.education.map((d, i) => (
          <div key={i} className="grid grid-cols-[1fr_1fr_6rem_6rem_auto] items-end gap-2">
            <Field label="Degree or class">
              <Input value={d.studyType} onChange={(e) => edu(i, { studyType: e.target.value })} />
            </Field>
            <Field label="School or university">
              <Input value={d.institution} onChange={(e) => edu(i, { institution: e.target.value })} />
            </Field>
            <Field label="Year">
              <Input dir="ltr" value={d.endDate} onChange={(e) => edu(i, { endDate: e.target.value })} />
            </Field>
            <Field label="Marks">
              <Input dir="ltr" value={d.score} onChange={(e) => edu(i, { score: e.target.value })} />
            </Field>
            <Button size="sm" variant="ghost" aria-label="Remove" onClick={() => set({ ...r, education: r.education.filter((_, j) => j !== i) })}>
              <Trash2 />
            </Button>
          </div>
        ))}
      </Section>

      <Section title="Skills, languages and certificates">
        <Field label="Skills (comma between them)">
          <Input value={r.skills.map((s) => s.name).join(', ')} onChange={(e) => set({ ...r, skills: list(e.target.value).map((name) => ({ name })) })} />
        </Field>
        <Field label="Languages (comma between them)">
          <Input value={r.languages.map((l) => l.language).join(', ')} onChange={(e) => set({ ...r, languages: list(e.target.value).map((language) => ({ language, fluency: '' })) })} />
        </Field>
        <Field label="Certificates (one per line)">
          <Textarea
            rows={2}
            value={r.certificates.map((c) => [c.name, c.issuer, c.date].filter(Boolean).join(', ')).join('\n')}
            onChange={(e) =>
              set({
                ...r,
                certificates: lines(e.target.value).map((l) => {
                  const [name = '', issuer = '', date = ''] = l.split(',').map((x) => x.trim());
                  return { name, issuer, date };
                }),
              })
            }
          />
        </Field>
      </Section>
    </div>
  );
}

function LetterEditor({ l, set, rtl }: { l: CoverLetter; set: (l: CoverLetter) => void; rtl: boolean }) {
  return (
    <Section title="Cover letter">
      <div className="space-y-2" dir={rtl ? 'rtl' : 'ltr'}>
        <div className="grid grid-cols-2 gap-2">
          <Field label="To">
            <Input value={l.to} onChange={(e) => set({ ...l, to: e.target.value })} />
          </Field>
          <Field label="Subject">
            <Input value={l.subject} onChange={(e) => set({ ...l, subject: e.target.value })} />
          </Field>
        </div>
        <Field label="Letter (an empty line between paragraphs)">
          <Textarea rows={8} value={l.paragraphs.join('\n\n')} onChange={(e) => set({ ...l, paragraphs: e.target.value.split(/\n\s*\n/) })} data-testid="cv-letter" />
        </Field>
        <Field label="Closing">
          <Input value={l.closing} onChange={(e) => set({ ...l, closing: e.target.value })} />
        </Field>
      </div>
    </Section>
  );
}

/** Empty lines and empty paragraphs are dropped before a save, so the schema accepts the work. */
function tidy(w: CvWork): CvWork {
  const r = w.resume;
  const l = w.letter;
  return {
    ...w,
    resume: r ? { ...r, work: r.work.filter((x) => x.name.trim()).map((x) => ({ ...x, highlights: x.highlights.map((h) => h.trim()).filter(Boolean) })), education: r.education.filter((x) => x.institution.trim()) } : null,
    letter: l ? { ...l, paragraphs: l.paragraphs.map((p) => p.trim()).filter(Boolean) } : null,
  };
}

export function CvWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<CvView | null>(null);
  const [work, setWork] = useState<CvWork | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ kind: 'cv' | 'letter'; png: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const open = !!order;

  const show = (v: CvView) => {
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
    call(cvChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: CvWork) => {
    setWork(w);
    setDirty(true);
  };

  /** Runs one step. Unsaved edits are saved first, so every step uses what the owner sees. */
  const step = async (name: string, fn: (orderId: string) => Promise<CvView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(cvChannels.save, { orderId: order.id, work: tidy(work) }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    step('save', async () => {
      toast.success('CV saved');
    });
  const draft = () => step('draft', async (orderId) => {
    const v = await call(cvChannels.draft, { orderId });
    setPreview(null);
    toast.success('Draft ready. Check every fact.');
    return v;
  });
  const showPreview = (kind: 'cv' | 'letter') =>
    step(`preview-${kind}`, async (orderId) => {
      const p = await call(cvChannels.preview, { orderId, kind });
      setPreview({ kind, png: p.png });
    });
  const make = () => step('make', async (orderId) => {
    const v = await call(cvChannels.make, { orderId });
    toast.success('PDF files made');
    return v;
  });
  const addFile = async (f: File) => {
    await step('file', async (orderId) => {
      const r = await call(cvChannels.addFile, { orderId, name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
      toast.success(r.note ? `File added. ${r.note}` : 'File added to the facts');
      return r.view;
    });
  };

  const rtl = work?.lang === 'ur';
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,1180px)] flex-col" title={`CV and cover letter: ${order?.customerName ?? ''}`} description="Only the customer's own facts go in the CV. You check every fact before delivery.">
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_380px] gap-4" data-testid="cv-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <Section
                title="1. The customer's facts"
                action={
                  <>
                    <input
                      ref={fileInput}
                      type="file"
                      accept=".docx,.pdf,.txt,.md"
                      className="hidden"
                      data-testid="cv-file-input"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) void addFile(f);
                      }}
                    />
                    <Button size="sm" variant="ghost" loading={busy === 'file'} onClick={() => fileInput.current?.click()}>
                      <FilePlus2 /> Add old CV file
                    </Button>
                  </>
                }
              >
                <Textarea rows={7} value={work.source} onChange={(e) => edit({ ...work, source: e.target.value })} placeholder="Old CV text, jobs with years, education, skills." data-testid="cv-source" />
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Language" className="space-y-1">
                    <div>
                      <Segmented<CvLang> ariaLabel="CV language" value={work.lang} onChange={(lang) => edit({ ...work, lang })} options={[{ value: 'en', label: 'English' }, { value: 'ur', label: 'اردو Urdu' }]} />
                    </div>
                  </Field>
                  <Field label="Job they want (optional)" className="min-w-48 flex-1 space-y-1">
                    <Input value={work.targetJob} onChange={(e) => edit({ ...work, targetJob: e.target.value })} data-testid="cv-target" />
                  </Field>
                  <Button onClick={draft} loading={busy === 'draft'} disabled={!!busy && busy !== 'draft'} data-testid="cv-draft">
                    <Sparkles /> {work.resume ? 'Make a new draft' : 'Make draft with AI'}
                  </Button>
                </div>
              </Section>

              {work.resume ? (
                <>
                  <ResumeEditor r={work.resume} rtl={rtl} set={(resume) => edit({ ...work, resume })} />
                  <LetterEditor l={work.letter ?? EMPTY_LETTER} rtl={rtl} set={(letter) => edit({ ...work, letter })} />
                </>
              ) : (
                <Button variant="outline" size="sm" onClick={() => edit({ ...work, resume: { ...EMPTY_RESUME, basics: { ...EMPTY_RESUME.basics, name: order?.customerName ?? '' } }, letter: EMPTY_LETTER })}>
                  Write it by hand instead
                </Button>
              )}
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              {view?.problems.length ? (
                <div className="rounded-md border border-warning/40 bg-warning-soft p-3 text-[13px]" data-testid="cv-problems">
                  <div className="mb-1 font-medium">Check these ({view.problems.length})</div>
                  <ul className="list-disc space-y-1 pl-4">
                    {view.problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </div>
              ) : view?.work.resume ? (
                <p className="text-[13px] text-muted-foreground" data-testid="cv-no-problems">
                  Rozi found no number or name that is not in the facts. You still check every fact.
                </p>
              ) : null}
              {view?.madeAt ? <p className="text-[12px] text-muted-foreground">Draft by {view.model} · {new Date(view.madeAt).toLocaleString()}</p> : null}

              {work.resume ? (
                <>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => void showPreview('cv')} loading={busy === 'preview-cv'} data-testid="cv-preview-cv">
                      Show CV
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void showPreview('letter')} loading={busy === 'preview-letter'} data-testid="cv-preview-letter">
                      Show letter
                    </Button>
                    <Button size="sm" variant="outline" onClick={save} loading={busy === 'save'} disabled={!dirty} data-testid="cv-save">
                      {dirty ? 'Save' : 'Saved'}
                    </Button>
                    <Button size="sm" onClick={make} loading={busy === 'make'} data-testid="cv-make">
                      <FileText /> Make PDF files
                    </Button>
                  </div>
                  {preview ? (
                    <img src={`data:image/png;base64,${preview.png}`} alt={preview.kind === 'cv' ? 'CV page 1' : 'Cover letter page 1'} className="w-full rounded-md border shadow-sm" data-testid="cv-preview" />
                  ) : (
                    <p className="text-[13px] text-muted-foreground">Click Show CV to see page 1.</p>
                  )}
                </>
              ) : null}

              {view?.files.length ? (
                <div className="space-y-1 text-[13px]" data-testid="cv-files">
                  <div className="text-muted-foreground">Files in the order's folder</div>
                  {view.files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
                      onClick={() => order && call(cvChannels.open, { orderId: order.id, name: f.name }).catch((e) => toast.error(errorText(e)))}
                      data-testid="cv-file"
                    >
                      <FileText className="size-3.5" /> <span className="flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground">{bytes(f.bytes)}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="cv-error">
                  {error}
                </p>
              ) : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
