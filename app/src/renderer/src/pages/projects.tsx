import { CheckCircle2, Copy, FileText, FolderOpen, Hammer, PackageCheck } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Badge, Card, CardContent, PageHeader } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { type BuildOutputView, buildsChannels, buildsEvents, type BuildView } from '@shared/ipc/builds';
import { earningsEvents } from '@shared/ipc/earnings';
import { ideasEvents } from '@shared/ipc/ideas';
import { listingsEvents } from '@shared/ipc/listings';
import { type ProjectView, projectsChannels } from '@shared/ipc/projects';

/**
 * Projects (TASK-150, Epic 8D). Each approved idea from plan to publish: its steps, your approvals and its history.
 * Under it, what the Builder made. Rozi never runs these files (PLAN section 8): code is shown as plain text, a web
 * page only as a picture from the locked page. You run things by hand.
 */
export function ProjectsPage() {
  const [items, setItems] = useState<ProjectView[] | null>(null);
  const [builds, setBuilds] = useState<BuildView[]>([]);
  const load = useCallback(() => {
    call(projectsChannels.list).then(setItems, (e) => toast.error(errorText(e)));
    call(buildsChannels.list).then(setBuilds, (e) => toast.error(errorText(e)));
  }, []);
  useEffect(() => load(), [load]);
  useEffect(() => on(buildsEvents.changed, z.unknown(), load), [load]);
  useEffect(() => on(ideasEvents.changed, z.unknown(), load), [load]);
  useEffect(() => on(listingsEvents.changed, z.unknown(), load), [load]);
  useEffect(() => on(earningsEvents.changed, z.unknown(), load), [load]);
  return (
    <div className="space-y-4">
      <PageHeader title="Projects" description="Each approved idea from plan to publish, with your approvals. Rozi never runs the files it writes. You read them and run things yourself." />
      {items === null ? (
        <p className="text-[13px] text-muted-foreground">Loading...</p>
      ) : items.length === 0 ? (
        <p className="text-[13px] text-muted-foreground" data-testid="projects-empty">
          Nothing yet. Approve an idea on the Ideas page. It shows here with each step.
        </p>
      ) : (
        items.map((p) => <ProjectCard key={p.ideaId} p={p} b={builds.find((x) => x.id === p.buildId) ?? null} />)
      )}
    </div>
  );
}

const STATE: Record<ProjectView['steps'][number]['state'], { label: string; tone: 'success' | 'warning' | 'neutral' }> = {
  done: { label: 'Done', tone: 'success' },
  'waiting-owner': { label: 'Waits for you', tone: 'warning' },
  'waiting-rozi': { label: 'Waits for Rozi', tone: 'neutral' },
  'not-yet': { label: 'Not yet', tone: 'neutral' },
  skipped: { label: 'Skipped', tone: 'neutral' },
};

function ProjectCard({ p, b }: { p: ProjectView; b: BuildView | null }) {
  const [showHistory, setShowHistory] = useState(false);
  return (
    <section className="space-y-2" data-testid="project-card" data-idea={p.ideaId}>
      <Card>
        <CardContent className="space-y-2 pt-3 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{p.title}</span>
            {p.way && <Badge tone="neutral">{p.way}</Badge>}
            {p.earnings.recorded > 0 && <Badge tone="success">{p.earnings.recorded} earning(s) recorded</Badge>}
          </div>
          <ol className="space-y-1" data-testid="project-steps">
            {p.steps.map((s) => (
              <li key={s.key} className="flex flex-wrap items-center gap-2" data-testid="project-step" data-step={s.key} data-state={s.state}>
                <Badge tone={STATE[s.state].tone}>{STATE[s.state].label}</Badge>
                <span className={s.state === 'not-yet' || s.state === 'skipped' ? 'text-muted-foreground' : ''}>{s.label}</span>
                {s.at && <span className="text-muted-foreground">{s.at.slice(0, 16).replace('T', ' ')}</span>}
                {s.detail && <span className="text-muted-foreground">{s.detail}</span>}
              </li>
            ))}
          </ol>
          <div data-testid="project-approvals">
            <p className="font-medium">Your approvals</p>
            <ul className="ml-5 list-disc">
              {p.approvals.map((a) => (
                <li key={a.what}>
                  {a.what}: {a.at.slice(0, 16).replace('T', ' ')}
                  {a.note ? ` ("${a.note}")` : ''}
                </li>
              ))}
            </ul>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setShowHistory((x) => !x)} data-testid="project-history-toggle">
            {showHistory ? 'Hide' : 'Show'} the history ({p.history.length})
          </Button>
          {showHistory && (
            <ul className="space-y-1" data-testid="project-history">
              {p.history.map((h, i) => (
                <li key={`${h.at}-${i}`}>
                  <span className="text-muted-foreground">
                    {h.at.slice(0, 16).replace('T', ' ')} {h.actor}:
                  </span>{' '}
                  {h.summary}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      {b && <BuildCard b={b} />}
    </section>
  );
}

function BuildCard({ b }: { b: BuildView }) {
  const [busy, setBusy] = useState(false);
  const make = async () => {
    if (b.output && !(await confirm({ title: 'Make it again?', description: 'Rozi writes a new folder. The old files stay on disk.', confirmLabel: 'Make again' }))) return;
    setBusy(true);
    try {
      await call(buildsChannels.make, { id: b.id });
      toast.success(b.path === 'builder' ? 'The Builder wrote the files. Read them before you use them.' : 'The build brief is ready. Read it, then approve it.');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const o = b.output;
  return (
    <Card data-testid="build-card" data-build={b.id} data-output-status={o?.status ?? 'none'}>
      <CardContent className="space-y-2 pt-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{b.title}</span>
          <Badge tone="neutral">{b.path === 'builder' ? 'Rozi writes it' : 'Build brief'}</Badge>
          <span className="text-muted-foreground">plan v{b.planVersion}</span>
          {o && <Badge tone={o.status === 'exported' ? 'success' : o.status === 'approved' ? 'success' : 'warning'}>{o.status === 'draft' ? (o.kind === 'brief' ? 'Waits for your approval' : 'Read it') : o.status === 'approved' ? 'Approved' : 'Exported'}</Badge>}
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void make()} data-testid="build-make">
          <Hammer className="size-4" /> {busy ? 'Working...' : o ? 'Make again' : b.path === 'builder' ? 'Let the Builder write it' : 'Write the build brief'}
        </Button>
        {o && <Output o={o} />}
      </CardContent>
    </Card>
  );
}

function Output({ o }: { o: BuildOutputView }) {
  const [open, setOpen] = useState<string | null>(null);
  const [text, setText] = useState<string>('');
  const [shot, setShot] = useState<{ dataUrl: string; cut: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const show = async (path: string) => {
    setOpen(path);
    setShot(null);
    try {
      const r = await call(buildsChannels.file, { id: o.id, path });
      setText(r.text + (r.cut ? '\n\n(cut here; open the folder to read the rest)' : ''));
      if (/\.html$/i.test(path)) setShot(await call(buildsChannels.preview, { id: o.id, path }));
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const act = async (what: 'approve' | 'export') => {
    if (what === 'approve' && !(await confirm({ title: 'Approve this brief?', description: 'You read all 9 files. Rozi checks them again and saves exactly these files as approved. Only then can you export the zip.', confirmLabel: 'Approve' }))) return;
    setBusy(true);
    try {
      await call(what === 'approve' ? buildsChannels.approve : buildsChannels.export, { id: o.id });
      toast.success(what === 'approve' ? 'Approved. You can export the zip now.' : 'The zip is in the project folder.');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const problems = [...o.scan, ...o.verify];
  return (
    <div className="space-y-2" data-testid="build-output" data-kind={o.kind}>
      <p>
        <span className="font-medium">{o.name}</span> <span className="text-muted-foreground">projects/{o.slug}</span>
      </p>
      <p className="text-muted-foreground">{o.summary}</p>
      {o.changedOnDisk && <p className="text-warning" data-testid="build-changed">The files on disk changed since Rozi wrote them{o.status === 'approved' ? ' or since you approved them. Export will ask you to approve again.' : '.'}</p>}
      {problems.length > 0 ? (
        <ul className="ml-5 list-disc text-danger" data-testid="build-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : (
        <p className="text-success" data-testid="build-clean">
          <CheckCircle2 className="inline size-4" /> {o.kind === 'brief' ? 'Safety scan and Verifier check pass.' : 'Safety scan passes.'}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        {o.files.map((f) => (
          <Button key={f.path} size="sm" variant={open === f.path ? 'default' : 'ghost'} onClick={() => void show(f.path)} data-testid="build-file" data-path={f.path}>
            <FileText className="size-4" /> {f.path}
          </Button>
        ))}
      </div>
      {open && (
        <div className="space-y-2">
          {shot && (
            <div>
              <p className="text-muted-foreground">A picture of the page from Rozi's locked page (scripts off, internet blocked){shot.cut ? ', top part only' : ''}:</p>
              <img src={shot.dataUrl} alt={open} className="max-h-96 rounded border" data-testid="build-preview" />
            </div>
          )}
          {/* Plain text only: never HTML in the app window. */}
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded border bg-muted p-2 text-[12px]" data-testid="build-text">
            {text}
          </pre>
        </div>
      )}
      {o.ownerSteps.length > 0 && (
        <div data-testid="build-steps">
          <p className="font-medium">Steps for you (Rozi runs none of them)</p>
          <ol className="ml-5 list-decimal">
            {o.ownerSteps.map((s) => (
              <li key={s.what}>
                {s.what}
                {s.command && (
                  <span className="ml-1 inline-flex items-center gap-1">
                    <code className="rounded bg-muted px-1">{s.command}</code>
                    <Button size="sm" variant="ghost" aria-label="Copy command" onClick={() => void navigator.clipboard.writeText(s.command!).then(() => toast.success('Copied.'))}>
                      <Copy className="size-4" />
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {o.kind === 'brief' && o.status === 'draft' && (
          <Button size="sm" disabled={busy || problems.length > 0} onClick={() => void act('approve')} data-testid="build-approve">
            <CheckCircle2 className="size-4" /> Approve the brief
          </Button>
        )}
        {o.kind === 'brief' && o.status === 'approved' && (
          <Button size="sm" disabled={busy} onClick={() => void act('export')} data-testid="build-export">
            <PackageCheck className="size-4" /> Export the zip
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={() => call(buildsChannels.show, { id: o.id }).catch((e) => toast.error(errorText(e)))} data-testid="build-show">
          <FolderOpen className="size-4" /> Show the folder
        </Button>
      </div>
      {o.zipName && <p className="text-muted-foreground">Zip: projects/{o.slug}/{o.zipName}. Give it to your coding tool with the start prompt in 09-start-prompt.md.</p>}
    </div>
  );
}
