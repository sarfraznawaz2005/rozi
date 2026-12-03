import { FolderSearch, RefreshCw, ScanSearch } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { Badge, Card, CardContent, PageHeader, Textarea } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { type SellAppView, sellChannels, sellEvents } from '@shared/ipc/sell';
import { FRAMEWORK_LABEL, type Framework } from '@shared/sell/apptype';
import { STORE_CHOICES } from '@shared/sell/store';
import type { Status } from '@shared/sell/checklist';

/**
 * Sell My App (TASK-171..174). You type a request; Rozi opens the folder dialog at the folder you named. Nothing is read
 * before you pick the folder there. Rozi only reads; it never changes your folder. Secret files are never opened.
 */
export function SellPage() {
  const [apps, setApps] = useState<SellAppView[] | null>(null);
  const load = useCallback(() => {
    call(sellChannels.list).then(setApps, (e) => toast.error(errorText(e)));
  }, []);
  useEffect(() => load(), [load]);
  useEffect(() => on(sellEvents.changed, z.unknown(), load), [load]);
  return (
    <div className="space-y-4">
      <PageHeader title="Sell My App" description="Get an app you made ready to sell. Rozi only reads your app folder. It never changes it, never opens secret files, and never runs your app." />
      <AskBox />
      {apps === null ? (
        <p className="text-[13px] text-muted-foreground">Loading...</p>
      ) : apps.length === 0 ? (
        <p className="text-[13px] text-muted-foreground" data-testid="sell-empty">
          No app yet. Type your request above.
        </p>
      ) : (
        apps.map((a) => <AppCard key={a.id} a={a} />)
      )}
    </div>
  );
}

function AskBox() {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    setBusy(true);
    try {
      const r = await call(sellChannels.ask, { text });
      if (!r.app) toast.message('No folder was picked. Rozi read nothing.');
      else setText('');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="sell-ask">
      <CardContent className="space-y-2 pt-3 text-[13px]">
        <p className="font-medium">Ask</p>
        <p className="text-muted-foreground">For example: "In D:\Apps\notes there is an app, let us sell it." Rozi then opens the folder window at that folder. Pick the folder there to confirm it.</p>
        <Textarea rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} placeholder="In D:\Apps\... there is an app, let us sell it." data-testid="sell-text" />
        <Button size="sm" disabled={busy || text.trim().length < 3} onClick={() => void ask()} data-testid="sell-ask-button">
          <FolderSearch className="size-4" /> {busy ? 'Waiting for the folder...' : 'Find the folder'}
        </Button>
      </CardContent>
    </Card>
  );
}

const FRAMEWORKS = Object.keys(FRAMEWORK_LABEL) as Framework[];

function AppCard({ a }: { a: SellAppView }) {
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState<Framework | ''>('');
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const r = a.report;
  return (
    <Card data-testid="sell-app" data-id={a.id} data-framework={a.framework ?? ''}>
      <CardContent className="space-y-2 pt-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{r?.name ?? a.folder}</span>
          {a.framework ? <Badge tone="neutral">{FRAMEWORK_LABEL[a.framework]}</Badge> : <Badge tone="warning">Type not known</Badge>}
          {a.typeBy === 'owner' && <span className="text-muted-foreground">(type picked by you)</span>}
        </div>
        <p className="text-muted-foreground">
          Folder: <span className="font-mono">{a.folder}</span>. {a.listing.files} files listed{a.listing.truncated ? ' (cut at the limit)' : ''}.
        </p>
        {a.detection.evidence.length > 0 && <p className="text-muted-foreground">Found by: {a.detection.evidence.join(', ')}</p>}
        {a.listing.secretNames.length > 0 && (
          <p data-testid="sell-secret-names">
            Secret files Rozi did not open: <span className="font-mono">{a.listing.secretNames.join(', ')}</span>. Make sure they are not in the app you ship.
          </p>
        )}
        {!a.framework && (
          <div className="flex flex-wrap items-center gap-2" data-testid="sell-type-question">
            <span>{a.detection.question}</span>
            <select className="rounded border bg-background px-2 py-1" value={pick} onChange={(e) => setPick(e.target.value as Framework)} data-testid="sell-type-select">
              <option value="">Pick the type</option>
              {FRAMEWORKS.map((f) => (
                <option key={f} value={f}>
                  {FRAMEWORK_LABEL[f]}
                </option>
              ))}
            </select>
            <Button size="sm" variant="outline" disabled={busy || !pick} onClick={() => void run(() => call(sellChannels.setType, { id: a.id, framework: pick as Framework }))} data-testid="sell-type-save">
              Save the type
            </Button>
          </div>
        )}
        {a.framework && (
          <Button size="sm" variant={r ? 'outline' : 'default'} disabled={busy} onClick={() => void run(() => call(sellChannels.inspect, { id: a.id }))} data-testid="sell-inspect">
            <ScanSearch className="size-4" /> {busy ? 'Reading...' : r ? 'Inspect again' : 'Ask the App Inspector'}
          </Button>
        )}
        {r && (
          <div className="space-y-1" data-testid="sell-report">
            <p>{r.summary}</p>
            {r.audience && <p className="text-muted-foreground">For: {r.audience}</p>}
            <p className="font-medium">Features (each with the files that show it)</p>
            <ul className="ml-5 list-disc">
              {r.features.map((f) => (
                <li key={f.what}>
                  {f.what} <span className="font-mono text-[12px] text-muted-foreground">{f.files.join(', ')}</span>
                </li>
              ))}
            </ul>
            {r.gaps.length > 0 && (
              <>
                <p className="font-medium">Gaps for selling (AI opinion)</p>
                <ul className="ml-5 list-disc" data-testid="sell-gaps">
                  {r.gaps.map((g) => (
                    <li key={g.what}>
                      {g.what}
                      {g.file ? <span className="font-mono text-[12px] text-muted-foreground"> {g.file}</span> : null}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <p className="text-muted-foreground">
              Version: {r.facts.version ?? 'not found'}. Docs: {r.facts.docs.length ? r.facts.docs.join(', ') : 'none found'}. Read by {a.inspectedBy}.
            </p>
            {r.facts.secretsRemoved.length > 0 && (
              <p data-testid="sell-secrets-removed">Secret values removed before the AI read them: {r.facts.secretsRemoved.join(' ')}</p>
            )}
          </div>
        )}
        {a.framework && <Checklist a={a} />}
      </CardContent>
    </Card>
  );
}

const TONE: Record<Status, 'success' | 'warning' | 'danger' | 'neutral'> = { pass: 'success', fail: 'danger', 'needs-owner': 'warning', unknown: 'neutral' };
const STATUS_LABEL: Record<Status, string> = { pass: 'Pass', fail: 'Fail', 'needs-owner': 'Needs you', unknown: 'Unknown' };
const VERDICT: Record<string, string> = { ready: 'Ready to sell', almost: 'Almost: only your answers are left', 'not-ready': 'Not ready' };

/** The readiness checklist (TASK-175..179). Code computes it at each Re-check; only you answer your parts. */
function Checklist({ a }: { a: SellAppView }) {
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState('');
  const [testLog, setTestLog] = useState('');
  const [demand, setDemand] = useState<{ id: string; url: string; title: string | null }[] | null>(null);
  const [picked, setPicked] = useState<string[]>(a.demandLinked);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const c = a.check;
  return (
    <div className="space-y-2 border-t pt-2" data-testid="sell-checklist" data-verdict={c?.verdict ?? ''}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Readiness checklist</span>
        {c && <Badge tone={c.verdict === 'ready' ? 'success' : c.verdict === 'almost' ? 'warning' : 'danger'} data-testid="sell-verdict">{VERDICT[c.verdict]}</Badge>}
        {c && <span className="text-muted-foreground">checked {c.checkedAt.slice(0, 16).replace('T', ' ')}</span>}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.check, { id: a.id }))} data-testid="sell-recheck">
          <RefreshCw className="size-4" /> {c ? 'Re-check' : 'Check readiness'}
        </Button>
      </div>
      {(c?.verdict === 'ready' || a.marketing) && (
        <div className="space-y-1 rounded border px-2 py-1" data-testid="sell-marketing" data-status={a.marketing?.status ?? ''}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">Marketing kit</span>
            {a.marketing && <Badge tone={a.marketing.status === 'approved' ? 'success' : 'neutral'}>{a.marketing.status === 'approved' ? 'approved' : 'waits for your approval'}</Badge>}
            {c?.verdict === 'ready' && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.marketingMake, { id: a.id }))} data-testid="sell-marketing-make">
                {a.marketing ? 'Make the marketing kit again' : 'Make the marketing kit'}
              </Button>
            )}
            {a.marketing?.status === 'draft' && (
              <Button size="sm" disabled={busy} onClick={() => void run(() => call(sellChannels.marketingApprove, { id: a.id }))} data-testid="sell-marketing-approve">
                Approve these files
              </Button>
            )}
          </div>
          <p className="text-muted-foreground">Rozi writes the words from the features the App Inspector found; code checks every claim. You post everything by hand.</p>
          {a.marketing && (
            <>
              <p className="font-mono text-[12px]" data-testid="sell-marketing-dir">{a.marketing.dir}</p>
              <p>Files: {a.marketing.files.join(', ')}. Written by {a.marketing.writtenBy}.</p>
              <p data-testid="sell-marketing-prices">Price ideas: {a.marketing.priceIdeas.map((p) => `$${p.amountUsd} (${p.why})`).join('; ')}</p>
            </>
          )}
        </div>
      )}
      <StoreBlock a={a} busy={busy} run={run} />
      {c && c.verdict !== 'ready' && (
        <div className="space-y-1 rounded border px-2 py-1" data-testid="sell-kit">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">Fix kit</span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.fixKit, { id: a.id }))} data-testid="sell-kit-make">
              {a.kit ? 'Make the fix kit again' : 'Make the fix kit'}
            </Button>
          </div>
          <p className="text-muted-foreground">Rozi writes drafts and small patches to its own Projects folder. It does not change your app folder. You fill them in, copy them in, and test.</p>
          {a.kit && (
            <div data-testid="sell-kit-result">
              <p className="font-mono text-[12px]" data-testid="sell-kit-dir">{a.kit.dir}</p>
              <ul className="ml-4 list-disc">
                {a.kit.files.map((f) => (
                  <li key={f.path} data-testid="sell-kit-file" data-kind={f.kind}>
                    <span className="font-mono">{f.path}</span> <span className="text-muted-foreground">({f.kind}{f.parts.length ? `: ${f.parts.join(', ')}` : ''})</span>
                    {a.kit!.kept.includes(f.path) && <Badge tone="warning">changed by you, kept</Badge>}
                  </li>
                ))}
              </ul>
              {a.kit.code.route === 'brief' && <p data-testid="sell-kit-brief">Code changes for {a.kit.code.parts.join(', ')} are too big for a patch (about {a.kit.code.hours} hours). They need a fix brief.</p>}
              <p className="text-muted-foreground">Your other steps are in FIX-LIST.md.</p>
            </div>
          )}
          {(a.kit?.code.route === 'brief' || a.brief) && (
            <div className="space-y-1 border-t pt-1" data-testid="sell-brief" data-status={a.brief?.status ?? ''}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">Fix brief</span>
                {a.brief && <Badge tone={a.brief.status === 'exported' ? 'success' : a.brief.status === 'approved' ? 'warning' : 'neutral'}>{a.brief.status}</Badge>}
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.briefMake, { id: a.id }))} data-testid="sell-brief-make">
                  {a.brief ? 'Make the fix brief again' : 'Make the fix brief'}
                </Button>
                {a.brief?.status === 'draft' && (
                  <Button size="sm" disabled={busy} onClick={() => void run(() => call(sellChannels.briefApprove, { id: a.id }))} data-testid="sell-brief-approve">
                    Approve these files
                  </Button>
                )}
                {a.brief?.status === 'approved' && (
                  <Button size="sm" disabled={busy} onClick={() => void run(() => call(sellChannels.briefExport, { id: a.id }))} data-testid="sell-brief-export">
                    Export as zip
                  </Button>
                )}
                {a.brief && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.handBack, { id: a.id }))} data-testid="sell-brief-handback">
                    I applied the fix brief: Re-check
                  </Button>
                )}
              </div>
              <p className="text-muted-foreground">Give the brief to your own coding tool, opened in the app folder. Rozi never starts that tool.</p>
              {a.brief && (
                <>
                  <p className="font-mono text-[12px]" data-testid="sell-brief-dir">{a.brief.dir}</p>
                  <p>Gaps: {a.brief.gaps.join(', ')}. Files: {a.brief.files.join(', ')}.</p>
                  {a.brief.zipName && <p data-testid="sell-brief-zip">Exported: {a.brief.zipName}</p>}
                </>
              )}
            </div>
          )}
        </div>
      )}
      {c &&
        c.areas.map((ar) => (
          <div key={ar.id} className="rounded border px-2 py-1" data-testid="sell-area" data-area={ar.id} data-status={ar.status}>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={TONE[ar.status]}>{STATUS_LABEL[ar.status]}</Badge>
              <span className="font-medium">{ar.label}</span>
            </div>
            <ul className="ml-4 space-y-1">
              {ar.parts.map((p) => (
                <li key={p.id} data-testid="sell-part" data-part={p.id} data-status={p.status} data-by={p.by}>
                  <span className="text-muted-foreground">{p.by === 'owner' ? 'You' : 'Code'}:</span> {p.label} <Badge tone={TONE[p.status]}>{STATUS_LABEL[p.status]}</Badge>
                  {p.evidence.length > 0 && <div className="font-mono text-[12px] text-muted-foreground">{p.evidence.join(' · ')}</div>}
                  {p.fix && <div className="text-[12px]">Fix: {p.fix}</div>}
                  {p.ask && p.status !== 'pass' && (
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <span>{p.ask.question}</span>
                      {(p.ask.options ?? []).map((o) => (
                        <Button key={o.value} size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.answer, { id: a.id, partId: p.id, value: o.value, hash: p.ask!.hash }))} data-testid="sell-answer" data-value={o.value}>
                          {o.label}
                        </Button>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {ar.aiNote && <p className="ml-4 text-[12px] text-muted-foreground">AI opinion (does not change the status): {ar.aiNote}</p>}
            {ar.id === 'builds' && a.build && (
              <div className="ml-4 space-y-1" data-testid="sell-build">
                <p>Rozi never builds or runs your app. Run these in the app folder yourself:</p>
                <pre className="rounded bg-muted px-2 py-1 text-[12px]" data-testid="sell-build-steps">{a.build.steps.join('\n')}</pre>
                <p className="text-muted-foreground">Output: {a.build.output}</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.buildFolder, { id: a.id }))} data-testid="sell-build-folder">
                    <FolderSearch className="size-4" /> Pick the output folder
                  </Button>
                </div>
                <Textarea rows={3} value={log} onChange={(e) => setLog(e.target.value)} placeholder="Or paste the end of the build log here." data-testid="sell-build-log" />
                <Button size="sm" variant="outline" disabled={busy || log.trim().length < 10} onClick={() => void run(() => call(sellChannels.buildLog, { id: a.id, text: log }).then(() => setLog('')))} data-testid="sell-build-log-save">
                  Read the log
                </Button>
              </div>
            )}
            {ar.id === 'quality' && ar.parts.some((p) => p.id === 'tests' && p.status !== 'pass') && (
              <div className="ml-4 space-y-1">
                <Textarea rows={3} value={testLog} onChange={(e) => setTestLog(e.target.value)} placeholder="Paste the test output here." data-testid="sell-test-log" />
                <Button size="sm" variant="outline" disabled={busy || testLog.trim().length < 5} onClick={() => void run(() => call(sellChannels.testLog, { id: a.id, text: testLog }).then(() => setTestLog('')))} data-testid="sell-test-log-save">
                  Read the test output
                </Button>
              </div>
            )}
            {ar.id === 'demand' && (
              <div className="ml-4 space-y-1">
                {demand === null ? (
                  <Button size="sm" variant="ghost" onClick={() => void call(sellChannels.demandOptions).then(setDemand, (e) => toast.error(errorText(e)))} data-testid="sell-demand-open">
                    Link evidence
                  </Button>
                ) : demand.length === 0 ? (
                  <p className="text-muted-foreground">No saved pages with a link yet. Add them on the Demand page.</p>
                ) : (
                  <>
                    {demand.map((d) => (
                      <label key={d.id} className="flex items-center gap-2 text-[12px]">
                        <input type="checkbox" checked={picked.includes(d.id)} onChange={(e) => setPicked((x) => (e.target.checked ? [...x, d.id] : x.filter((y) => y !== d.id)))} data-testid="sell-demand-item" />
                        <span className="font-mono">{d.url}</span>
                      </label>
                    ))}
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.demandLink, { id: a.id, sourceIds: picked }))} data-testid="sell-demand-save">
                      Save the links
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
        ))}
    </div>
  );
}

/** Where the app is sold, and the Gumroad draft (TASK-181). Web and mobile apps show the owner's choice first. */
function StoreBlock({ a, busy, run }: { a: SellAppView; busy: boolean; run: (f: () => Promise<unknown>) => Promise<void> }) {
  const s = a.store;
  const kitOk = a.marketing?.status === 'approved';
  const [price, setPrice] = useState<number>(a.marketing?.priceIdeas[0]?.amountUsd ?? 9);
  if (!s.options.length && !kitOk && !s.draft) return null;
  const d = s.draft;
  return (
    <div className="space-y-1 rounded border px-2 py-1" data-testid="sell-store" data-choice={s.choice ?? ''} data-status={d?.status ?? ''}>
      <span className="font-medium">Where to sell</span>
      {s.options.length > 0 && (
        <div className="space-y-1" data-testid="sell-store-decision">
          <p>You decide. {a.kind === 'mobile' ? 'Google Play costs $25 once and Apple $99 a year: both fail the $0 rule.' : 'A hosted app needs hosting and billing.'}</p>
          {s.options.map((o) => (
            <label key={o} className="flex items-start gap-2">
              <input type="radio" name={`store-${a.id}`} checked={s.choice === o} disabled={busy} onChange={() => void run(() => call(sellChannels.storeChoose, { id: a.id, choice: o as 'gumroad-template' }))} data-testid="sell-store-option" data-option={o} />
              <span>
                {STORE_CHOICES[o].label}. <span className="text-muted-foreground">{STORE_CHOICES[o].note}</span>
              </span>
            </label>
          ))}
        </div>
      )}
      {s.choice && !STORE_CHOICES[s.choice].gumroad && <p data-testid="sell-store-own">You do this part yourself. Rozi makes no store draft for it.</p>}
      {s.choice && STORE_CHOICES[s.choice].gumroad && !kitOk && !d && <p>Approve the marketing kit first. The Gumroad draft uses its checked words.</p>}
      {s.choice && STORE_CHOICES[s.choice].gumroad && kitOk && (!d || (d.status === 'failed' && !d.onGumroad)) && (
        <div className="flex flex-wrap items-center gap-2">
          <span>Price in US dollars</span>
          <input type="number" min={1} max={500} value={price} onChange={(e) => setPrice(Number(e.target.value))} className="w-20 rounded border px-1" data-testid="sell-store-price" />
          <Button size="sm" variant="outline" disabled={busy || !(price >= 1 && price <= 500)} onClick={() => void run(() => call(sellChannels.storePrepare, { id: a.id, priceUsd: price }))} data-testid="sell-store-file">
            Pick the file buyers get
          </Button>
        </div>
      )}
      {d && (
        <div className="space-y-1">
          <p data-testid="sell-store-draft">
            {d.name}: ${(d.priceCents / 100).toFixed(2)}, file {d.fileName} ({Math.ceil(d.fileSize / 1024)} KB).{' '}
            {d.status === 'ready' ? 'Not on Gumroad yet.' : d.status === 'pushed' ? 'Unpublished Gumroad draft. Going live waits for your yes on Approvals.' : d.status === 'live' ? 'Live on Gumroad.' : d.status === 'declined' ? 'You said no to going live. It stays unpublished.' : 'Failed.'}
          </p>
          {d.error && <p className="text-destructive" data-testid="sell-store-error">{d.error}</p>}
          {d.status === 'declined' && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.storeAskAgain, { id: a.id }))} data-testid="sell-store-ask-again">
              Ask me again about going live
            </Button>
          )}
          {(d.status === 'failed' || d.status === 'declined') && d.onGumroad && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => call(sellChannels.storeForget, { id: a.id }))} data-testid="sell-store-forget">
              I deleted it on Gumroad
            </Button>
          )}
          {d.status === 'ready' && (
            <Button size="sm" disabled={busy} onClick={() => void run(() => call(sellChannels.storePush, { id: a.id }))} data-testid="sell-store-push">
              Make the unpublished Gumroad draft
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
