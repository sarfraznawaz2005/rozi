import { Check, ClipboardPaste, Copy, FileText, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Badge, Card, CardContent, Input, PageHeader, Textarea } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { call, errorText, on } from '@renderer/lib/ipc';
import { JOB_SITE_LABEL, type JobSite } from '@shared/ideas/jobs';
import { ideasChannels, ideasEvents, type JobLeadView } from '@shared/ipc/ideas';
import { scamCheck } from '@shared/scam/guard';

/**
 * Job Leads (TASK-137). The owner pastes one Upwork or Freelancer.com job. Rozi reads the text only: no feed, no API,
 * no scraping, and it never opens the link. Each lead gets a gate result. TASK-139: a proposal draft from the owner's
 * own facts; the owner copies it and sends it by hand (Rozi has no send code).
 */
export function JobsPage() {
  const [list, setList] = useState<JobLeadView[]>([]);
  const load = useCallback(() => call(ideasChannels.jobs).then(setList, (e) => toast.error(errorText(e))), []);
  useEffect(() => void load(), [load]);
  useEffect(() => on(ideasEvents.changed, z.unknown(), () => void load()), [load]);
  return (
    <div className="space-y-4">
      <PageHeader title="Job Leads" description="Paste one Upwork or Freelancer.com job. Rozi checks if it is a quick fix that passes the gate. You send each proposal yourself." />
      <OwnerFacts />
      <JobBox />
      <section className="space-y-2" data-testid="job-list">
        {list.length === 0 ? <p className="text-[13px] text-muted-foreground">No job leads yet.</p> : list.map((j) => <JobCard key={j.id} j={j} />)}
      </section>
    </div>
  );
}

function OwnerFacts() {
  const [facts, setFacts] = useState('');
  const [saved, setSaved] = useState('');
  useEffect(() => {
    call(ideasChannels.factsGet).then((r) => {
      setFacts(r.facts);
      setSaved(r.facts);
    }, () => undefined);
  }, []);
  const save = async () => {
    try {
      const r = await call(ideasChannels.factsSet, { facts });
      setSaved(r.facts);
      toast.success('Your facts are saved.');
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <Card data-testid="owner-facts">
      <CardContent className="space-y-2 p-3 text-[13px]">
        <p className="font-medium">Your true freelance facts</p>
        <p className="text-muted-foreground">Skills, real past work, tools and links. Proposals say only what is written here. Anything else becomes a gap like [ADD: portfolio link] for you to fill.</p>
        <Textarea rows={4} maxLength={4000} value={facts} onChange={(e) => setFacts(e.target.value)} placeholder="Example: I know HTML and CSS. I fixed the menu on my cousin's shop website (link: https://...)." data-testid="owner-facts-text" />
        <Button size="sm" variant="outline" disabled={facts.trim() === saved} onClick={() => void save()} data-testid="owner-facts-save">
          Save facts
        </Button>
      </CardContent>
    </Card>
  );
}

function JobBox() {
  const [site, setSite] = useState<JobSite>('upwork');
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const scam = useMemo(() => scamCheck(text), [text]);
  const save = async () => {
    setBusy(true);
    try {
      const j = await call(ideasChannels.jobAdd, { site, url: url.trim() || null, text });
      toast.success(j.passed ? 'The job passed the gate.' : 'The job did not pass the gate. See why below.');
      setText('');
      setUrl('');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="job-box">
      <CardContent className="space-y-2 p-3 text-[13px]">
        <div className="flex flex-wrap gap-2">
          <Select value={site} onChange={(v) => setSite(v as JobSite)} ariaLabel="Job site" options={(['upwork', 'freelancer'] as const).map((s) => ({ value: s, label: JOB_SITE_LABEL[s] }))} />
          <Input className="min-w-64 flex-1" placeholder="Link to the job (optional; Rozi does not open it)" value={url} onChange={(e) => setUrl(e.target.value)} data-testid="job-url" />
        </div>
        <Textarea rows={6} placeholder="Paste the whole job post: title, details and budget." value={text} onChange={(e) => setText(e.target.value)} data-testid="job-text" />
        {scam.hits.length > 0 && (
          <ul className="text-warning" data-testid="job-scam">
            {scam.hits.map((h) => (
              <li key={h.text}>{h.text}</li>
            ))}
          </ul>
        )}
        <Button size="sm" onClick={save} disabled={busy || text.trim().length < 40} data-testid="job-check">
          <ClipboardPaste className="size-4" /> {busy ? 'Reading...' : 'Check this job'}
        </Button>
      </CardContent>
    </Card>
  );
}

function JobCard({ j }: { j: JobLeadView }) {
  const f = j.facts;
  const [busy, setBusy] = useState(false);
  const p = j.proposal;
  const draft = async () => {
    const blocked = !!j.gate.refusal || j.gate.scamBlocked;
    if (blocked) return;
    let ok = j.passed;
    if (!ok) {
      ok = await confirm({ title: 'This job failed the gate', description: `It failed ${j.gate.failed.length} check(s), listed on the card. Draft a proposal anyway? You still send it yourself.`, confirmLabel: 'Draft anyway', cancelLabel: 'Not now' });
      if (!ok) return;
    }
    setBusy(true);
    try {
      await call(ideasChannels.draft, { id: j.id, confirm: !j.passed });
      toast.success('Draft ready. Fill the gaps, then send it yourself.');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="job-card" data-passed={String(j.passed)}>
      <CardContent className="space-y-1 p-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{f.title}</span>
          <Badge>{JOB_SITE_LABEL[j.site]}</Badge>
          <Badge tone={j.passed ? 'success' : 'danger'} data-testid="job-gate">
            {j.passed ? 'Passed the gate' : `Failed ${j.gate.failed.length} check(s)`}
          </Badge>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => call(ideasChannels.jobDismiss, { id: j.id }).catch((e) => toast.error(errorText(e)))} data-testid="job-dismiss">
            <X className="size-4" /> Hide
          </Button>
        </div>
        <p className="text-muted-foreground">
          {f.pay === 'unknown' ? 'Pay type unknown' : f.pay === 'fixed' ? 'Fixed price' : 'Hourly'}, budget {f.budgetUsd === null ? 'not given' : `$${f.budgetUsd}${j.gate.budgetChecked ? '' : ' (not in the post)'}`}, about {f.agentHours ?? '?'} agent hours and {f.humanMinutes ?? '?'} of your minutes. {f.quickFixWhy}
        </p>
        {j.gate.failed.length > 0 && (
          <ul className="list-disc pl-5 text-danger" data-testid="job-failed">
            {j.gate.failed.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
        {j.gate.warnings.map((w) => (
          <p key={w} className="text-warning">
            {w}
          </p>
        ))}
        <p className="text-muted-foreground">
          Read by {j.readBy} on {j.createdAt.slice(0, 10)}.{j.url ? ` Link: ${j.url}` : ''}
        </p>
        {!j.gate.refusal && !j.gate.scamBlocked && (
          <Button size="sm" variant="outline" onClick={() => void draft()} disabled={busy} data-testid="job-draft">
            <FileText className="size-4" /> {busy ? 'Drafting...' : p ? 'New draft' : 'Draft a proposal'}
          </Button>
        )}
        {p && (
          <div className="space-y-2 rounded border p-2" data-testid="proposal" data-status={p.status}>
            <p className="whitespace-pre-wrap" data-testid="proposal-text">
              {p.text}
            </p>
            {p.gaps.length > 0 && (
              <p className="text-warning" data-testid="proposal-gaps">
                Fill before you send: {p.gaps.join(', ')}
              </p>
            )}
            <p className="text-muted-foreground">
              Drafted by {p.draftedBy}. Rozi checked that every claim about you comes from your facts. Rozi does not send it.
            </p>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(p.text).then(() => toast.success('Copied.'))} data-testid="proposal-copy">
                <Copy className="size-4" /> Copy
              </Button>
              {p.status === 'draft' ? (
                <Button size="sm" variant="outline" onClick={() => call(ideasChannels.sent, { id: j.id }).catch((e) => toast.error(errorText(e)))} data-testid="proposal-sent">
                  <Check className="size-4" /> I sent it
                </Button>
              ) : (
                <span className="text-success">Sent by you on {p.sentAt?.slice(0, 10)}.</span>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
