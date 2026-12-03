import { Copy, FileUp, FolderOpen, Gift, PenLine, RotateCcw, Upload } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { confirm } from '@renderer/components/ui/confirm';
import { Badge } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { listingsChannels, listingsEvents, type ListingView } from '@shared/ipc/listings';

/**
 * Store listing for an approved plan (TASK-141, 142, 143). The Creator writes it; the owner picks the product file
 * in a Windows dialog; the Publisher makes an UNPUBLISHED Gumroad draft; going live is a yes on the Approvals page.
 */
export function ListingBox({ ideaId }: { ideaId: string }) {
  const [list, setList] = useState<ListingView[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    call(listingsChannels.list).then((all) => setList(all.filter((l) => l.ideaId === ideaId)), () => undefined);
  }, [ideaId]);
  useEffect(() => {
    load();
    return on(listingsEvents.changed, z.unknown(), load);
  }, [load]);
  const l = list[0];

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
      load();
    }
  };

  const push = async (id: string) => {
    setBusy(true);
    try {
      await call(listingsChannels.push, { id, confirm: false });
      toast.success('Unpublished Gumroad draft made. Going live waits for your yes on Approvals.');
    } catch (e) {
      const msg = errorText(e);
      if (/Ask again to confirm/.test(msg)) {
        const ok = await confirm({ title: 'The Gumroad way fails the gate', description: `${msg.replace(/ Ask again to confirm\.?/, '')} Make the unpublished draft anyway?`, confirmLabel: 'Make draft anyway', cancelLabel: 'Not now' });
        if (ok) {
          try {
            await call(listingsChannels.push, { id, confirm: true });
            toast.success('Unpublished Gumroad draft made. Going live waits for your yes on Approvals.');
          } catch (e2) {
            toast.error(errorText(e2));
          }
        }
      } else toast.error(msg);
    } finally {
      setBusy(false);
      load();
    }
  };

  return (
    <div className="space-y-2 rounded border p-2" data-testid="listing-box" data-listing-status={l?.status ?? 'none'}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Store listing (Gumroad)</span>
        {l && (
          <Badge tone={l.status === 'live' ? 'success' : l.status === 'pushed' ? 'warning' : 'neutral'} data-testid="listing-status">
            {l.status === 'draft' ? 'Text ready' : l.status === 'pushed' ? 'Unpublished draft on Gumroad' : 'Live on Gumroad'}
          </Badge>
        )}
      </div>
      {(!l || l.status === 'draft') && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => call(listingsChannels.make, { ideaId }), 'Listing written. Pick the product file next.')} data-testid="listing-make">
          <PenLine className="size-4" /> {busy ? 'Working...' : l ? 'Write it again' : 'Ask the Creator for a listing'}
        </Button>
      )}
      {l && (
        <>
          <p className="font-medium" data-testid="listing-name">
            {l.body.name} <span className="text-muted-foreground">${(l.priceCents / 100).toFixed(2)} (price from the plan)</span>
          </p>
          <p>{l.body.summary}</p>
          <div className="space-y-1 whitespace-pre-wrap text-muted-foreground" data-testid="listing-description">
            {l.body.description}
          </div>
          <ul className="list-disc pl-5">
            {l.body.whatYouGet.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
          <p className="text-muted-foreground">Tags: {l.body.tags.join(', ')}. Written by {l.createdBy}. Add a cover image on Gumroad yourself.</p>
          <p data-testid="listing-file">{l.file ? `File: ${l.file.name} (${Math.ceil(l.file.size / 1024)} KB)` : 'No product file yet.'}</p>
          {l.lastError && (
            <p className="text-danger" data-testid="listing-error">
              {l.lastError}
            </p>
          )}
          {l.status === 'draft' && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => call(listingsChannels.pickFile, { id: l.id }), 'File checked.')} data-testid="listing-file-pick">
                <FileUp className="size-4" /> {l.file ? 'Pick another file' : 'Pick the product file'}
              </Button>
              <Button size="sm" disabled={busy || !l.file} onClick={() => void push(l.id)} data-testid="listing-push">
                <Upload className="size-4" /> Make the Gumroad draft (unpublished)
              </Button>
            </div>
          )}
          {l.status === 'pushed' && !l.declinedAt && <p data-testid="listing-waits">Going live waits for your yes on the Approvals page. Rozi checks the draft again before it publishes.</p>}
          {l.status === 'pushed' && l.declinedAt && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => call(listingsChannels.askAgain, { id: l.id }), 'It is on the Approvals page again.')} data-testid="listing-ask-again">
              <RotateCcw className="size-4" /> You said no to going live. Ask again
            </Button>
          )}
          {l.status === 'live' && <p className="text-success">Live since {l.liveAt?.slice(0, 10)}.{l.storeUrl ? ` ${l.storeUrl}` : ''}</p>}
          <FreeItem l={l} />
        </>
      )}
    </div>
  );
}

/** TASK-148: one useful free item to share by hand. Rozi never posts or sends it. */
function FreeItem({ l }: { l: ListingView }) {
  const f = l.freeItem;
  const [busy, setBusy] = useState(false);
  const [img, setImg] = useState<string | null>(null);
  useEffect(() => {
    if (!f) return setImg(null);
    call(listingsChannels.freeImage, { id: l.id }).then((r) => setImg(r.dataUrl), () => setImg(null));
  }, [f?.id, l.id]);
  const make = async () => {
    setBusy(true);
    try {
      await call(listingsChannels.freeMake, { id: l.id });
      toast.success('Free item ready. Read it, then share it yourself. A card waits on Needs You.');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const copy = (t: string) => void navigator.clipboard.writeText(t).then(() => toast.success('Copied.'));
  const STATUS = { waiting: 'Waits for you to share it', shared: 'You shared it', cannot: 'Not shared', cancelled: 'Closed' } as const;
  return (
    <div className="space-y-2 rounded border p-2" data-testid="free-item" data-free-status={f?.status ?? 'none'}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Free item to share</span>
        {f && <Badge tone={f.status === 'shared' ? 'success' : f.status === 'waiting' ? 'warning' : 'neutral'}>{STATUS[f.status]}</Badge>}
      </div>
      <p className="text-muted-foreground">One useful free picture with tips, for your WhatsApp Status, people who want it, and groups that allow it. You share it by hand, once. No spam.</p>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void make()} data-testid="free-make">
        <Gift className="size-4" /> {busy ? 'Working...' : f ? 'Make a new free item' : 'Make a free item to share'}
      </Button>
      {f && (
        <>
          {img && <img src={img} alt={f.body.title} className="max-h-80 rounded border" data-testid="free-image" />}
          <p className="font-medium" data-testid="free-title">
            {f.body.title}
          </p>
          <ol className="list-decimal pl-5">
            {f.body.tips.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ol>
          <p className="text-muted-foreground" data-testid="free-product-line">
            {f.productLine}
            {f.link ? '' : ' No buy link yet: the listing is not live on Gumroad.'}
          </p>
          {(
            [
              ['Status text', f.body.statusText],
              ['Message to one person', f.body.contactMessage],
              ['Group post', f.body.groupPost],
            ] as const
          ).map(([label, text]) => (
            <div key={label} className="flex items-start gap-2">
              <p className="flex-1">
                <span className="text-muted-foreground">{label}: </span>
                {text}
              </p>
              <Button size="sm" variant="ghost" onClick={() => copy(`${text}${f.link ? `\n${f.link}` : ''}`)} aria-label={`Copy ${label}`}>
                <Copy className="size-4" />
              </Button>
            </div>
          ))}
          <Button size="sm" variant="outline" onClick={() => call(listingsChannels.freeShow, { id: l.id }).catch((e) => toast.error(errorText(e)))} data-testid="free-show">
            <FolderOpen className="size-4" /> Show the picture in its folder
          </Button>
        </>
      )}
    </div>
  );
}
