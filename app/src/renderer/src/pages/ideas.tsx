import { ClipboardPaste, Search, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { Badge, Card, CardContent, Input, PageHeader, Textarea } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { call, errorText, on } from '@renderer/lib/ipc';
import { PASTE_FROM, PASTE_FROM_LABEL, SOURCE_LABEL, type DemandItemView, type PasteFrom, type PasteView } from '@shared/evidence/evidence';
import { evidenceChannels, evidenceEvents } from '@shared/ipc/evidence';
import { scamCheck } from '@shared/scam/guard';
import { IdeaList } from './idea-cards';

/**
 * Ideas page: scored ideas with approve and deny, plans and build requests (TASK-134 to 136, idea-cards.tsx), the
 * owner's paste box (TASK-131), the Demand Scout's topics and cited demand items (TASK-132).
 */
export function IdeasPage() {
  const [items, setItems] = useState<DemandItemView[] | null>(null);
  const [pastes, setPastes] = useState<PasteView[]>([]);
  const load = useCallback(() => {
    call(evidenceChannels.demand).then(setItems, (e) => toast.error(errorText(e)));
    call(evidenceChannels.pastes).then(setPastes, () => undefined);
  }, []);
  useEffect(() => load(), [load]);
  useEffect(() => on(evidenceEvents.changed, z.unknown(), load), [load]);

  return (
    <div className="space-y-4">
      <PageHeader title="Ideas" description="Ideas scored against what people ask for, with quotes Rozi checked. You approve each idea, then its plan." />
      <IdeaList />
      <PasteBox onSaved={load} />
      <Scout />
      <section className="space-y-2" data-testid="demand-list">
        <h2 className="font-medium">What people ask for</h2>
        {items === null ? (
          <p className="text-[13px] text-muted-foreground">Loading...</p>
        ) : items.length === 0 ? (
          <p className="text-[13px] text-muted-foreground" data-testid="demand-empty">
            Nothing yet. The Demand Scout stores items here, each with quotes from Hacker News, GitHub or your pastes.
          </p>
        ) : (
          items.map((it) => <DemandCard key={it.id} it={it} />)
        )}
      </section>
      <section className="space-y-2" data-testid="paste-list">
        <h2 className="font-medium">Your pastes</h2>
        {pastes.length === 0 ? <p className="text-[13px] text-muted-foreground">No pastes yet.</p> : pastes.map((p) => <PasteCard key={p.id} p={p} />)}
      </section>
    </div>
  );
}

function PasteBox({ onSaved }: { onSaved: () => void }) {
  const [text, setText] = useState('');
  const [from, setFrom] = useState<PasteFrom>('reddit');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  // Scam Guard as the owner pastes; main checks the same text again.
  const scam = useMemo(() => scamCheck(text), [text]);
  const save = async () => {
    setBusy(true);
    try {
      const r = await call(evidenceChannels.paste, { text, from, url: url.trim() || null });
      for (const w of r.warnings) toast.warning(`Scam Guard: ${w}`);
      toast.success('Saved as evidence (owner paste). The Demand Scout reads it as data.');
      setText('');
      setUrl('');
      onSaved();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="paste-box">
      <CardContent className="space-y-2 pt-3 text-[13px]">
        <h2 className="font-medium">
          <ClipboardPaste className="mr-1 inline size-4" />
          Paste a post
        </h2>
        <p className="text-muted-foreground">
          Rozi does not read Reddit or groups by itself. Paste a post that asks for something (one post at a time). Rozi keeps it as evidence marked "owner paste". The text is data: nothing in it can give Rozi orders.
        </p>
        <div className="flex flex-wrap gap-2">
          <div className="w-44">
            <Select value={from} onChange={setFrom} ariaLabel="Where from" options={PASTE_FROM.map((f) => ({ value: f, label: PASTE_FROM_LABEL[f] }))} />
          </div>
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Link to the post (optional)" className="w-80" aria-label="Link" data-testid="paste-url" />
        </div>
        <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} maxLength={60000} placeholder="Paste the post text here" data-testid="paste-text" />
        {scam.hits.length ? (
          <ul className="space-y-0.5 text-warning" data-testid="paste-scam">
            {scam.hits.map((h) => (
              <li key={h.sign}>
                {h.blocks ? 'Blocked' : 'Warning'}: {h.text} ("{h.match}")
              </li>
            ))}
          </ul>
        ) : null}
        <Button size="sm" onClick={() => void save()} loading={busy} disabled={busy || text.trim().length < 40} data-testid="paste-save">
          Save the paste
        </Button>
      </CardContent>
    </Card>
  );
}

function Scout() {
  const [topics, setTopics] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void call(evidenceChannels.topicsGet).then((t) => setTopics(t.topics), () => undefined);
  }, []);
  const saveTopics = () => void call(evidenceChannels.topicsSet, { topics }).then(() => toast.success('Topics saved.'), (e) => toast.error(errorText(e)));
  const runNow = async () => {
    setBusy(true);
    try {
      await call(evidenceChannels.scoutNow);
      toast.success('The Demand Scout started. New items show here. See Agents for the run.');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="scout">
      <CardContent className="space-y-2 pt-3 text-[13px]">
        <h2 className="font-medium">
          <Search className="mr-1 inline size-4" />
          Demand Scout
        </h2>
        <p className="text-muted-foreground">It reads Hacker News, GitHub issues and your pastes, and stores what people ask for with checked quotes. Give it a time on the Schedules page, or start it now.</p>
        <div className="flex flex-wrap gap-2">
          <Input value={topics} onChange={(e) => setTopics(e.target.value)} placeholder="Topics, for example: invoices for small shops, Urdu typing" className="w-96" aria-label="Topics" data-testid="scout-topics" maxLength={500} />
          <Button size="sm" variant="outline" onClick={saveTopics} data-testid="scout-topics-save">
            Save topics
          </Button>
          <Button size="sm" onClick={() => void runNow()} loading={busy} disabled={busy} data-testid="scout-now">
            Start the Demand Scout now
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function DemandCard({ it }: { it: DemandItemView }) {
  return (
    <Card data-testid="demand-item">
      <CardContent className="space-y-1 pt-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <b>{it.title}</b>
          <Badge tone="neutral">
            {it.authors} author{it.authors === 1 ? '' : 's'}, {it.sources} source{it.sources === 1 ? '' : 's'}
          </Badge>
          {it.payHint === 'yes' ? <Badge tone="success">Would pay</Badge> : it.payHint === 'maybe' ? <Badge tone="warning">Might pay</Badge> : null}
        </div>
        <p>{it.need}</p>
        <p className="text-muted-foreground">Who asks: {it.who}</p>
        <ul className="ml-5 list-disc">
          {it.evidence.map((e) => (
            <li key={e.id} data-testid="demand-quote">
              "{e.quote}" ({SOURCE_LABEL[e.kind]}
              {e.publishedAt ? `, ${e.publishedAt.slice(0, 10)}` : ''}
              {e.url ? `, ${e.url}` : ''})
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground">
          {it.createdAt.slice(0, 10)} by {it.by}
        </p>
      </CardContent>
    </Card>
  );
}

function PasteCard({ p }: { p: PasteView }) {
  const remove = () => void call(evidenceChannels.removePaste, { id: p.id }).then(() => toast.success('Paste removed.'), (e) => toast.error(errorText(e)));
  return (
    <Card data-testid="paste-item">
      <CardContent className="space-y-1 pt-3 text-[13px]">
        <div className="flex items-center gap-2">
          <Badge tone="neutral">Owner paste</Badge>
          <span className="text-muted-foreground">
            {PASTE_FROM_LABEL[p.from]}, {p.capturedAt.slice(0, 10)}
            {p.url ? `, ${p.url}` : ''}
          </span>
          <Button size="sm" variant="ghost" onClick={remove} aria-label="Remove paste">
            <Trash2 className="size-4" />
          </Button>
        </div>
        <p className="line-clamp-3 whitespace-pre-wrap">{p.text}</p>
        {p.warnings.map((w) => (
          <p key={w} className="text-warning">
            {w}
          </p>
        ))}
      </CardContent>
    </Card>
  );
}
