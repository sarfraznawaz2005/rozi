import { Check, ClipboardList, Hammer, Scale, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Badge, Card, CardContent } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { SOURCE_LABEL } from '@shared/evidence/evidence';
import { PART_KEYS, PART_LABEL, type IdeaResult } from '@shared/ideas/judge';
import { ideasChannels, ideasEvents, type IdeaView } from '@shared/ipc/ideas';
import { ListingBox } from './listing-box';

/**
 * Scored ideas (TASK-134, 135) and plans (TASK-136). The owner approves or denies with the evidence in view. An idea
 * that fails a gate can still be approved, after a confirm that lists the failed checks (owner choice: ask first).
 * Flow: idea -> owner approves -> plan -> owner approves -> build request (start the Builder on the Projects page).
 */
export function IdeaList() {
  const [list, setList] = useState<IdeaView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => call(ideasChannels.list).then(setList, (e) => toast.error(errorText(e))), []);
  useEffect(() => void load(), [load]);
  useEffect(() => on(ideasEvents.changed, z.unknown(), () => void load()), [load]);
  const judge = async () => {
    setBusy(true);
    try {
      toast.success((await call(ideasChannels.judgeNow)).message);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-2" data-testid="idea-list">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">Ideas</h2>
        <Button size="sm" variant="outline" onClick={judge} disabled={busy} data-testid="judge-now">
          <Scale className="size-4" /> {busy ? 'Judging...' : 'Judge new items now'}
        </Button>
      </div>
      {list === null ? (
        <p className="text-[13px] text-muted-foreground">Loading...</p>
      ) : list.length === 0 ? (
        <p className="text-[13px] text-muted-foreground" data-testid="idea-empty">
          No ideas yet. The Idea Judge turns each demand item below into a scored idea.
        </p>
      ) : (
        list.map((v) => <IdeaCard key={v.id} v={v} />)
      )}
    </section>
  );
}

const failList = (r: IdeaResult, ask: string) => (
  <span className="block space-y-2">
    <span className="block">
      {r.failed.map((f) => (
        <span key={f} className="block">
          - {f}
        </span>
      ))}
    </span>
    <span className="block">{ask}</span>
  </span>
);

async function act(fn: () => Promise<unknown>, ok: string) {
  try {
    await fn();
    toast.success(ok);
  } catch (e) {
    toast.error(errorText(e));
  }
}

function IdeaCard({ v }: { v: IdeaView }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    await act(fn, ok);
    setBusy(false);
  };
  const approve = async () => {
    let confirmFail = false;
    if (!v.passed) {
      if (!(await confirm({ title: 'This idea failed a gate', description: failList(v.result, 'Approve it anyway? Nothing is built until you also approve its plan.'), confirmLabel: 'Approve anyway', cancelLabel: 'Not now' }))) return;
      confirmFail = true;
    }
    await run(() => call(ideasChannels.decide, { id: v.id, yes: true, note: null, confirm: confirmFail }), 'Idea approved. Ask the Planner for a plan next.');
  };
  const approvePlan = async () => {
    const p = v.plan!;
    let c = false;
    if (!p.gate.passed) {
      if (!(await confirm({ title: 'With this plan the idea fails a gate', description: failList(p.gate, 'Approve the plan anyway?'), confirmLabel: 'Approve anyway', cancelLabel: 'Not now' }))) return;
      c = true;
    }
    await run(() => call(ideasChannels.planDecide, { id: v.id, yes: true, note: null, confirm: c }), 'Plan approved.');
  };
  const build = async () => {
    const p = v.plan!;
    let c = false;
    if (!p.gate.passed) {
      if (!(await confirm({ title: 'The gate fails now', description: failList(p.gate, 'Ask for the build anyway?'), confirmLabel: 'Ask anyway', cancelLabel: 'Not now' }))) return;
      c = true;
    }
    await run(() => call(ideasChannels.build, { id: v.id, confirm: c }), 'Build asked for. Start it on the Projects page.');
  };
  const p = v.plan;
  return (
    <Card data-testid="idea-card" data-idea={v.id} data-status={v.status} data-passed={String(v.passed)}>
      <CardContent className="space-y-2 p-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{v.title}</span>
          <Badge tone={v.passed ? 'success' : 'warning'} data-testid="idea-score">
            Score {v.score}
          </Badge>
          <Badge tone={v.passed ? 'success' : 'danger'}>{v.passed ? 'Passed the gates' : `Failed ${v.result.failed.length} check(s)`}</Badge>
          <Badge tone={v.status === 'approved' ? 'primary' : v.status === 'denied' ? 'neutral' : 'warning'} data-testid="idea-status">
            {v.status === 'new' ? 'Waits for you' : v.status === 'approved' ? (v.approvedFailing ? 'Approved (gate failed)' : 'Approved') : 'Denied'}
          </Badge>
        </div>
        <p>{v.summary}</p>
        <p>
          <span className="text-muted-foreground">Rozi's agents can: </span>
          {v.agentCan}
        </p>
        <p>
          <span className="text-muted-foreground">You do: </span>
          {v.ownerDoes}
        </p>
        <p className="text-muted-foreground">
          {`${v.result.authors} author(s), ${v.result.sources} kind(s) of source. Way: ${v.wayName ?? 'none'}. Judged by ${v.judgedBy}.`}
        </p>
        {v.wayId && !v.wayConfirmed && !v.build && (
          <div className="flex flex-wrap items-center gap-2 rounded border border-warning/40 p-2" data-testid="way-pick">
            <span>
              The Judge picked the way "{v.wayName}". Its payout facts count only after you say it fits.
            </span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => call(ideasChannels.way, { id: v.id, fits: true }), 'Way confirmed. The gate uses its facts now.')} data-testid="way-fits">
              It fits
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => call(ideasChannels.way, { id: v.id, fits: false }), 'Way dropped.')} data-testid="way-drop">
              Drop it
            </Button>
          </div>
        )}
        <ul className="grid gap-1 sm:grid-cols-5" data-testid="idea-parts">
          {PART_KEYS.map((k) => (
            <li key={k} title={v.result.parts[k]?.why} className="rounded border px-2 py-1">
              {PART_LABEL[k]}: {v.result.parts[k]?.score ?? 0}/3
            </li>
          ))}
        </ul>
        {v.result.failed.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-5 text-danger" data-testid="idea-failed">
            {v.result.failed.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        )}
        {v.result.warnings.map((w) => (
          <p key={w} className="text-warning">
            {w}
          </p>
        ))}
        <ul className="space-y-1" data-testid="idea-evidence">
          {v.evidence.map((e) => (
            <li key={e.id} className="border-l-2 pl-2" data-testid="idea-quote">
              "{e.quote}"
              <span className="ml-1 text-muted-foreground">
                ({SOURCE_LABEL[e.kind]}
                {e.date ? `, ${e.date.slice(0, 10)}` : ''}
                {e.url ? (
                  <>
                    ,{' '}
                    <a href={e.url} target="_blank" rel="noreferrer" className="underline">
                      link
                    </a>
                  </>
                ) : null}
                ){e.blocked ? ' Scam Guard: Blocked' : ''}
              </span>
            </li>
          ))}
        </ul>
        {v.status !== 'approved' && (
          <div className="flex gap-2">
            <Button size="sm" onClick={approve} disabled={busy} data-testid="idea-approve">
              <Check className="size-4" /> Approve
            </Button>
            {v.status === 'new' && (
              <Button size="sm" variant="outline" onClick={() => run(() => call(ideasChannels.decide, { id: v.id, yes: false, note: null, confirm: false }), 'Idea denied.')} disabled={busy} data-testid="idea-deny">
                <X className="size-4" /> Deny
              </Button>
            )}
          </div>
        )}
        {v.status === 'approved' && (
          <div className="space-y-2 rounded border p-2" data-testid="plan-box" data-plan-status={p?.status ?? 'none'} data-plan-version={p?.version ?? 0}>
            {!p ? (
              <Button size="sm" variant="outline" onClick={() => run(() => call(ideasChannels.plan, { id: v.id }), 'Plan written. It waits for your approval.')} disabled={busy} data-testid="plan-make">
                <ClipboardList className="size-4" /> {busy ? 'Planning...' : 'Ask the Planner for a plan'}
              </Button>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">Plan v{p.version}</span>
                  <Badge tone={p.status === 'approved' ? 'success' : p.status === 'denied' ? 'neutral' : 'warning'} data-testid="plan-status">
                    {p.status === 'draft' ? 'Waits for you' : p.status === 'approved' ? 'Approved' : 'Denied'}
                  </Badge>
                  <Badge tone={p.gate.passed ? 'success' : 'danger'}>{p.gate.passed ? 'Gate passes' : `Gate fails ${p.gate.failed.length} check(s)`}</Badge>
                </div>
                <p>{p.body.summary}</p>
                <p>
                  Price: ${p.body.price.amountUsd} {p.body.price.model}. {p.body.price.why}
                </p>
                <p>Offer: {p.body.offer}</p>
                <ol className="list-decimal space-y-0.5 pl-5">
                  {p.body.steps.map((s) => (
                    <li key={s.title}>
                      {s.title} <span className="text-muted-foreground">(done when: {s.done})</span>
                    </li>
                  ))}
                </ol>
                <p className="text-muted-foreground">
                  About {p.body.sizeHours} agent hours. Stop after {p.body.killDays} days or {p.body.killConversations} talks with no sale. By {p.plannedBy}.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <span>Build path:</span>
                  {(['builder', 'brief'] as const).map((path) => (
                    <Button key={path} size="sm" variant={p.path === path ? 'default' : 'outline'} disabled={busy || !!v.build || p.path === path} onClick={() => run(() => call(ideasChannels.planPath, { id: v.id, path }), 'Path changed. The plan needs your approval again.')} data-testid={`plan-path-${path}`}>
                      {path === 'builder' ? 'Rozi writes it (small)' : 'Build brief (big)'}
                      {p.proposedPath === path ? ' - proposed' : ''}
                    </Button>
                  ))}
                </div>
                {!v.build && (
                  <div className="flex flex-wrap gap-2">
                    {p.status !== 'approved' && (
                      <Button size="sm" onClick={approvePlan} disabled={busy} data-testid="plan-approve">
                        <Check className="size-4" /> Approve plan
                      </Button>
                    )}
                    {p.status === 'draft' && (
                      <Button size="sm" variant="outline" onClick={() => run(() => call(ideasChannels.planDecide, { id: v.id, yes: false, note: null, confirm: false }), 'Plan denied.')} disabled={busy} data-testid="plan-deny">
                        <X className="size-4" /> Deny plan
                      </Button>
                    )}
                    <Button size="sm" variant="outline" onClick={() => run(() => call(ideasChannels.plan, { id: v.id }), 'New plan version written.')} disabled={busy} data-testid="plan-redo">
                      <ClipboardList className="size-4" /> New plan
                    </Button>
                    <Button size="sm" variant="outline" onClick={build} disabled={busy || p.status !== 'approved'} data-testid="build-ask">
                      <Hammer className="size-4" /> Ask for the build
                    </Button>
                  </div>
                )}
                {p.status === 'approved' && <ListingBox ideaId={v.id} />}
                {v.build && (
                  <p data-testid="build-state">
                    Build asked for on {v.build.requestedAt.slice(0, 10)} (plan v{v.build.planVersion}, {v.build.path === 'builder' ? 'Rozi writes it' : 'build brief'}). Start it on the Projects page.
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
