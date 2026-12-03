import { Eye, FileImage, FileText, Images, Sparkles } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input, Textarea } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { bytes } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import type { OrderView } from '@shared/ipc/orders';
import { parseTopics, POST_ICONS, POST_SIZES, socialChannels, topicsText, type PostIcon, type PostLook, type PostSize, type SocialPost, type SocialView, type SocialWork } from '@shared/ipc/social';

/**
 * Shop social posts for one order (TASK-081). The owner types the shop's details and one idea per post
 * with the shop's price. The AI writes the words and the English and Urdu captions; the owner can edit
 * every word. Rozi makes one PNG per post and a captions file. The owner sends them to the shop.
 */

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[12px] text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
/** A label above buttons. Not a <label>: that would give its name to the first button. */
function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[12px] text-muted-foreground">{label}</div>
      <div>{children}</div>
    </div>
  );
}

const PLACEHOLDER = `Eid sale on lawn suits, 20% off | 2,500
New stock of kids' shoes | 1,800
Free home delivery in Gulberg`;

const EMPTY: Omit<SocialPost, 'topic' | 'price'> = { icon: 'tag', headline: '', headlineUr: '', line: '', lineUr: '', captionEn: '', captionUr: '', hashtags: [] };
const TAG = /^[\p{L}\p{N}_]{1,40}$/u;

/** The idea lines become posts. A post whose idea and price did not change keeps its words. */
function mergeTopics(lines: string, posts: SocialPost[]): SocialPost[] {
  const pool = [...posts];
  return parseTopics(lines).map((t, i) => {
    const same = (p: SocialPost) => p.topic === t.topic && p.price === t.price;
    const at = posts[i] && same(posts[i]) ? pool.indexOf(posts[i]) : pool.findIndex(same);
    const old = at >= 0 ? pool.splice(at, 1)[0] : undefined;
    return old ?? { ...EMPTY, topic: t.topic, price: t.price };
  });
}

function PostCard({ p, n, onChange, onShow, busy }: { p: SocialPost; n: number; onChange: (p: SocialPost) => void; onShow: () => void; busy: boolean }) {
  const set = (k: keyof SocialPost) => (e: { target: { value: string } }) => onChange({ ...p, [k]: e.target.value });
  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="social-post">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 text-[13px]">
          <span className="font-medium">Post {n}.</span> <span className="text-muted-foreground">{p.topic}</span>
          {p.price ? <span className="ml-1 font-medium">· Rs {p.price.toLocaleString('en')}</span> : null}
        </div>
        <div className="w-44">
          <Select<PostIcon> ariaLabel={`Post ${n} icon`} value={p.icon} onChange={(icon) => onChange({ ...p, icon })} options={POST_ICONS.map((i) => ({ value: i, label: i }))} />
        </div>
        <Button size="sm" variant="outline" onClick={onShow} loading={busy} data-testid="social-show">
          <Eye /> Show
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Headline">
          <Input value={p.headline} maxLength={60} onChange={set('headline')} data-testid="social-headline" />
        </Field>
        <Field label="Urdu headline">
          <Input dir="rtl" value={p.headlineUr} maxLength={60} onChange={set('headlineUr')} data-testid="social-headline-ur" />
        </Field>
        <Field label="Line">
          <Input value={p.line} maxLength={140} onChange={set('line')} />
        </Field>
        <Field label="Urdu line">
          <Input dir="rtl" value={p.lineUr} maxLength={140} onChange={set('lineUr')} />
        </Field>
        <Field label="English caption">
          <Textarea rows={4} value={p.captionEn} maxLength={1200} onChange={set('captionEn')} data-testid="social-caption-en" />
        </Field>
        <Field label="Urdu caption">
          <Textarea rows={4} dir="rtl" value={p.captionUr} maxLength={1200} onChange={set('captionUr')} data-testid="social-caption-ur" />
        </Field>
      </div>
      <Field label="Hashtags (space between them)">
        <Input
          key={p.hashtags.join(' ')}
          defaultValue={p.hashtags.map((t) => `#${t}`).join(' ')}
          onBlur={(e) => {
            const tags = e.target.value
              .split(/[\s,]+/)
              .map((t) => t.replace(/^#+/, ''))
              .filter((t) => TAG.test(t))
              .slice(0, 8);
            if (tags.join(' ') !== p.hashtags.join(' ')) onChange({ ...p, hashtags: tags });
          }}
          data-testid="social-tags"
        />
      </Field>
    </div>
  );
}

export function SocialWorkDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<SocialView | null>(null);
  const [work, setWork] = useState<SocialWork | null>(null);
  const [lines, setLines] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ png: string; n: number } | null>(null);

  const show = (v: SocialView) => {
    setView(v);
    setWork(v.work);
    setLines(topicsText(v.work.posts));
    setDirty(false);
  };
  useEffect(() => {
    if (!order) return;
    setView(null);
    setWork(null);
    setPreview(null);
    setError(null);
    call(socialChannels.get, { orderId: order.id }).then(show, (e) => setError(errorText(e)));
  }, [order?.id]);

  const edit = (w: SocialWork) => {
    setWork(w);
    setDirty(true);
  };
  const step = async (name: string, fn: (orderId: string) => Promise<SocialView | void>) => {
    if (!order || !work) return;
    setBusy(name);
    setError(null);
    try {
      if (dirty) show(await call(socialChannels.save, { orderId: order.id, work: { ...work, posts: mergeTopics(lines, work.posts) } }));
      const v = await fn(order.id);
      if (v) show(v);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const save = () => step('save', async () => void toast.success('Saved'));
  const write = () =>
    step('write', async (orderId) => {
      const v = await call(socialChannels.write, { orderId });
      toast.success('Posts written. Read every word.');
      return v;
    });
  const showPost = (index: number) =>
    step(`show-${index}`, async (orderId) => {
      const r = await call(socialChannels.preview, { orderId, index });
      setPreview({ png: r.png, n: index + 1 });
    });
  const make = () =>
    step('make', async (orderId) => {
      const v = await call(socialChannels.make, { orderId });
      toast.success('Pack made');
      return v;
    });

  const ideasChanged = !!work && topicsText(work.posts) !== lines;
  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[92vh] w-[min(96vw,1280px)] flex-col"
        title={`Social posts: ${order?.customerName ?? ''}`}
        description="You get each offer and price from the shop. The AI writes the words. You read them, then send the pack to the shop."
      >
        {!work ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_400px] gap-4" data-testid="social-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="flex flex-wrap items-end gap-3">
                <Group label="Size">
                  <Segmented<PostSize>
                    ariaLabel="Post size"
                    value={work.size}
                    onChange={(size) => edit({ ...work, size })}
                    options={(Object.keys(POST_SIZES) as PostSize[]).map((k) => ({ value: k, label: POST_SIZES[k].label.split(' (')[0]! }))}
                  />
                </Group>
                <Group label="Look">
                  <Segmented<PostLook> ariaLabel="Post look" value={work.look} onChange={(look) => edit({ ...work, look })} options={[{ value: 'fresh', label: 'Fresh' }, { value: 'warm', label: 'Warm' }, { value: 'night', label: 'Night' }]} />
                </Group>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Shop name in English">
                  <Input value={work.shopName} maxLength={80} onChange={(e) => edit({ ...work, shopName: e.target.value })} data-testid="social-shop" />
                </Field>
                <Field label="Shop name in Urdu">
                  <Input dir="rtl" value={work.shopNameUr} maxLength={80} onChange={(e) => edit({ ...work, shopNameUr: e.target.value })} data-testid="social-shop-ur" />
                </Field>
                <Field label="Phone on the posts (not sent to the AI)">
                  <Input value={work.phone} maxLength={40} onChange={(e) => edit({ ...work, phone: e.target.value })} data-testid="social-phone" />
                </Field>
                <Field label="Area or city">
                  <Input dir="auto" value={work.area} maxLength={80} onChange={(e) => edit({ ...work, area: e.target.value })} data-testid="social-area" />
                </Field>
              </div>
              <Field label="What the shop sells">
                <Input dir="auto" value={work.sells} maxLength={300} onChange={(e) => edit({ ...work, sells: e.target.value })} placeholder="Ladies' lawn suits and kids' clothes" data-testid="social-sells" />
              </Field>
              <Field label="Post ideas, one per line: idea | price from the shop (optional). Up to 12.">
                <Textarea rows={5} dir="auto" className="font-mono text-[13px]" value={lines} onChange={(e) => (setLines(e.target.value), setDirty(true))} placeholder={PLACEHOLDER} data-testid="social-ideas" />
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={() => void write()} loading={busy === 'write'} disabled={!lines.trim()} data-testid="social-write">
                  <Sparkles /> {work.posts.some((p) => p.headline) ? 'Write posts again' : 'Write posts'}
                </Button>
                <span className="text-[12px] text-muted-foreground">The AI writes the words and captions. Your edits to the words are replaced.</span>
              </div>
              {ideasChanged ? <p className="text-[12px] text-muted-foreground">Save to see the posts for the new ideas.</p> : null}
              {work.posts.map((p, i) => (
                <PostCard
                  key={i}
                  p={p}
                  n={i + 1}
                  busy={busy === `show-${i}`}
                  onShow={() => void showPost(i)}
                  onChange={(np) => edit({ ...work, posts: work.posts.map((x, j) => (j === i ? np : x)) })}
                />
              ))}
            </div>

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void save()} loading={busy === 'save'} disabled={!dirty} data-testid="social-save">
                  {dirty ? 'Save' : 'Saved'}
                </Button>
                <Button size="sm" onClick={() => void make()} loading={busy === 'make'} disabled={!dirty && !!view?.blockers.length} data-testid="social-make">
                  <Images /> Make pack
                </Button>
              </div>
              {view?.model ? <p className="text-[12px] text-muted-foreground">Words by {view.model}.</p> : null}
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="social-error">
                  {error}
                </p>
              ) : null}
              {!dirty && view && (view.blockers.length || view.checks.length) ? (
                <ul className="space-y-1 text-[13px]" data-testid="social-checks">
                  {view.blockers.map((b) => (
                    <li key={b} className="text-danger" data-testid="social-blocker">
                      {b}
                    </li>
                  ))}
                  {view.checks.map((c) => (
                    <li key={c} className="text-warning" data-testid="social-check">
                      {c}
                    </li>
                  ))}
                </ul>
              ) : null}
              {view?.files.length ? (
                <div className="space-y-1 text-[13px]" data-testid="social-files">
                  <div className="text-muted-foreground">Files in the order's folder</div>
                  {view.files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
                      onClick={() => order && call(socialChannels.open, { orderId: order.id, name: f.name }).catch((e) => toast.error(errorText(e)))}
                      data-testid="social-file"
                    >
                      {f.kind === 'txt' ? <FileText className="size-3.5" /> : <FileImage className="size-3.5" />} <span className="flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground">{bytes(f.bytes)}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {preview ? (
                <div className="space-y-1">
                  <div className="text-[12px] text-muted-foreground">Post {preview.n}</div>
                  <img src={`data:image/png;base64,${preview.png}`} alt={`Post ${preview.n}`} className="w-full rounded-md border shadow-sm" data-testid="social-preview" />
                </div>
              ) : (
                <p className="text-[13px] text-muted-foreground">Click Show on a post to see it here.</p>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
