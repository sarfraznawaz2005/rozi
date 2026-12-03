import { Activity, BookOpenText, Captions, Check, ClipboardList, PenLine, ChevronDown, Images, FileSpreadsheet, FileText, Globe, UtensilsCrossed, Languages, ListChecks, FileX, Megaphone, MoreHorizontal, Pencil, Plus, Receipt, Store, Trash2, Wallet, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { confirm } from '@renderer/components/ui/confirm';
import { Dialog, DialogContent, DialogFooter } from '@renderer/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, EmptyState, Segmented } from '@renderer/components/ui/misc';
import { Badge, Card, CardContent, Input, Label, PageHeader, Textarea } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { Switch } from '@renderer/components/ui/switch';
import { bytes, timeAgo } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { useOrders } from '@renderer/stores/orders';
import { CvWorkDialog } from './cv-work';
import { TranslationWorkDialog } from './translation-work';
import { SheetWorkDialog } from './sheet-work';
import { MenuWorkDialog } from './menu-work';
import { FlyerWorkDialog } from './flyer-work';
import { SubtitleWorkDialog } from './subtitle-work';
import { StatementWorkDialog } from './statement-work';
import { KitWorkDialog } from './kit-work';
import { WebsiteWorkDialog } from './website-work';
import { WorksheetWorkDialog } from './worksheet-work';
import { SocialWorkDialog } from './social-work';
import { ReceiptDialog } from './receipt-work';
import { SalesKitPanel } from './sales-kit';
import { KillRuleBanner, ServicesPanel, stoppedServices, useServiceStatus } from './services-panel';
import { refusalText } from '@shared/orders/rules';
import { isKit } from '@shared/ipc/kits';
import { ordersChannels, SERVICES, serviceLabel, type DueFiles, type OrderFilter, type OrderStage, type OrderView, type PayMethod, type ServiceId } from '@shared/ipc/orders';

const rs = (n: number) => `Rs ${n.toLocaleString('en')}`;

const STAGE: Record<OrderStage, { label: string; tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' }> = {
  new: { label: 'New', tone: 'primary' },
  part_paid: { label: 'Part paid', tone: 'warning' },
  paid: { label: 'Paid', tone: 'success' },
  delivered: { label: 'Delivered, money due', tone: 'warning' },
  done: { label: 'Paid and delivered', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** Turns "1,500" or "Rs 1500" into 1500. Not a whole positive number: null. */
function rupees(text: string): number | null {
  const n = Number(text.replace(/rs\.?/i, '').replaceAll(',', '').trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

/* ---------- new and edit ---------- */

function OrderDialog({ open, onOpenChange, order, stopped }: { open: boolean; onOpenChange: (o: boolean) => void; order?: OrderView; stopped: Set<string> }) {
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  const [service, setService] = useState<ServiceId | undefined>();
  const [price, setPrice] = useState('');
  const [request, setRequest] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(order?.customerName ?? '');
    setContact(order?.customerContact ?? '');
    setService(order?.service as ServiceId | undefined);
    setPrice(order ? String(order.pricePkr) : '');
    setRequest(order?.request ?? '');
    setError(null);
  }, [open, order]);
  // An old error goes away when the owner changes a field.
  useEffect(() => setError(null), [name, contact, service, price, request]);

  // Refusal rules (TASK-075): shown as the owner types. Main checks again on save.
  const refused = refusalText(request);

  const save = async () => {
    if (refused) return;
    const pricePkr = rupees(price);
    if (!name.trim()) return setError("Enter the customer's name.");
    if (!service) return setError('Choose a service.');
    if (pricePkr === null) return setError('Enter the price in whole rupees, for example 1500.');
    setBusy(true);
    try {
      const fields = { customerName: name, customerContact: contact.trim() || null, service, pricePkr, request };
      if (order) await call(ordersChannels.update, { id: order.id, ...fields });
      else await call(ordersChannels.create, fields);
      toast.success(order ? 'Order saved' : 'Order added');
      onOpenChange(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(92vw,560px)]" title={order ? 'Edit order' : 'New order'} description="Customer details stay on this PC.">
        <div className="mt-5 space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="o-name">Customer name</Label>
              <Input id="o-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus data-testid="order-name" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="o-contact">Phone or WhatsApp (optional)</Label>
              <Input id="o-contact" value={contact} onChange={(e) => setContact(e.target.value)} maxLength={60} data-testid="order-contact" />
            </div>
          </div>
          <div className="grid grid-cols-[1fr_9rem] gap-3">
            <div className="space-y-1.5">
              <Label>Service</Label>
              <Select ariaLabel="Service" value={service} onChange={setService} placeholder="Choose a service" options={SERVICES.filter((s) => !stopped.has(s.id) || s.id === order?.service).map((s) => ({ value: s.id, label: s.label, hint: s.hint }))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="o-price">Price (Rs)</Label>
              <Input id="o-price" inputMode="numeric" className="text-right tabular-nums" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="1500" data-testid="order-price" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="o-request">What the customer asked for</Label>
            <Textarea id="o-request" rows={6} value={request} onChange={(e) => setRequest(e.target.value)} maxLength={20_000} placeholder="Paste the customer's message, or type it." data-testid="order-request" />
          </div>
          {refused ? (
            <p className="rounded-md border border-danger/40 bg-danger-soft p-3 text-[13px] text-danger" data-testid="order-refused">
              {refused} Tell the customer no. If this is a mistake, write the request in your own words.
            </p>
          ) : null}
          {error ? (
            <p className="text-[13px] text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={save} loading={busy} disabled={!!refused} data-testid="order-save">
            {order ? 'Save' : 'Add order'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- payment ---------- */

function PayDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const due = order ? order.pricePkr - order.paidPkr : 0;
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<PayMethod>('raast');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!order) return;
    setAmount(String(due));
    setError(null);
  }, [order, due]);
  useEffect(() => setError(null), [amount, method]);

  const save = async () => {
    if (!order) return;
    const amountPkr = rupees(amount);
    if (amountPkr === null) return setError('Enter the amount in whole rupees.');
    if (amountPkr > due) return setError(`Only ${rs(due)} is still due.`);
    setBusy(true);
    try {
      await call(ordersChannels.pay, { id: order.id, amountPkr, method });
      toast.success(`${rs(amountPkr)} recorded`);
      onOpenChange(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent
        title="Record a payment"
        description={order ? `${order.customerName}: ${rs(due)} of ${rs(order.pricePkr)} is still due. First check that the money arrived in your bank or wallet app.` : undefined}
      >
        <div className="mt-5 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="p-amount">Amount (Rs)</Label>
            <Input id="p-amount" inputMode="numeric" className="text-right tabular-nums" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="pay-amount" />
          </div>
          <div className="space-y-1.5">
            <Label>Paid by</Label>
            <div>
              <Segmented
                ariaLabel="Paid by"
                value={method}
                onChange={setMethod}
                options={[
                  { value: 'raast', label: 'Raast' },
                  { value: 'wallet', label: 'Wallet' },
                ]}
              />
            </div>
          </div>
          {error ? (
            <p className="text-[13px] text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={save} loading={busy} data-testid="pay-save">
            Record payment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- one order ---------- */

async function act(fn: () => Promise<unknown>, done: string) {
  try {
    await fn();
    toast.success(done);
  } catch (err) {
    toast.error(errorText(err));
  }
}

function OrderCard({ o, onPay, onEdit }: { o: OrderView; onPay: () => void; onEdit: () => void }) {
  const [open, setOpen] = useState(false);
  const [cvOpen, setCvOpen] = useState(false);
  const [trOpen, setTrOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [socialOpen, setSocialOpen] = useState(false);
  const [flyerOpen, setFlyerOpen] = useState(false);
  const [subOpen, setSubOpen] = useState(false);
  const [psOpen, setPsOpen] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const [kitOpen, setKitOpen] = useState(false);
  const [siteOpen, setSiteOpen] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const due = o.pricePkr - o.paidPkr;
  const stage = STAGE[o.stage];
  const isOpen = o.stage !== 'cancelled' && !o.deliveredAt;
  const checks = o.checklist;

  const deliver = async () => {
    const ok = await confirm({
      title: 'Mark as delivered?',
      description: due > 0 ? `${o.customerName} still owes ${rs(due)}. You can record it later.` : `${o.customerName} paid in full.`,
      confirmLabel: 'Mark delivered',
    });
    if (ok) await act(() => call(ordersChannels.deliver, { id: o.id }), 'Marked as delivered');
  };
  const cancel = async () => {
    const ok = await confirm({
      title: 'Cancel this order?',
      description: o.paidPkr > 0 ? `${o.customerName} paid ${rs(o.paidPkr)}. The payments stay on record, so you can see what to give back.` : 'The order stays in the list as cancelled.',
      confirmLabel: 'Cancel order',
      cancelLabel: 'Keep order',
      tone: 'danger',
    });
    if (ok) await act(() => call(ordersChannels.cancel, { id: o.id }), 'Order cancelled');
  };
  const removePayment = async (id: string, amount: number) => {
    const ok = await confirm({ title: `Remove the ${rs(amount)} payment?`, description: 'Only do this if it was recorded by mistake.', confirmLabel: 'Remove', tone: 'danger' });
    if (ok) await act(() => call(ordersChannels.removePayment, { paymentId: id }), 'Payment removed');
  };

  return (
    <Card data-testid="order-card" data-stage={o.stage}>
      <CardContent className="p-4">
        <div className="flex items-start gap-3">
          <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-medium">{o.customerName}</span>
              <Badge tone={stage.tone} data-testid="order-stage">
                {stage.label}
              </Badge>
              <ChevronDown className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-180')} />
            </div>
            <div className="mt-0.5 text-[13px] text-muted-foreground">
              {serviceLabel(o.service)} · added {timeAgo(o.createdAt)}
            </div>
          </button>
          <div className="text-right">
            <div className="text-sm font-medium tabular-nums">{rs(o.pricePkr)}</div>
            <div className={cn('text-[12px] tabular-nums', due > 0 && o.stage !== 'cancelled' ? 'text-warning' : 'text-muted-foreground')}>
              {o.stage === 'cancelled' ? (o.paidPkr ? `${rs(o.paidPkr)} paid` : 'Nothing paid') : due > 0 ? `${rs(due)} due` : 'Paid in full'}
            </div>
          </div>
        </div>

        {o.stage !== 'cancelled' && o.stage !== 'done' ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {isOpen && o.service === 'cv' ? (
              <Button size="sm" variant="outline" onClick={() => setCvOpen(true)} data-testid="order-cv">
                <FileText /> Make CV
              </Button>
            ) : null}
            {isOpen && o.service === 'translation' ? (
              <Button size="sm" variant="outline" onClick={() => setTrOpen(true)} data-testid="order-translate">
                <Languages /> Translate
              </Button>
            ) : null}
            {isOpen && o.service === 'excel' ? (
              <Button size="sm" variant="outline" onClick={() => setSheetOpen(true)} data-testid="order-sheet">
                <FileSpreadsheet /> Make sheet
              </Button>
            ) : null}
            {isOpen && o.service === 'menu' ? (
              <Button size="sm" variant="outline" onClick={() => setMenuOpen(true)} data-testid="order-menu">
                <UtensilsCrossed /> Make menu
              </Button>
            ) : null}
            {isOpen && o.service === 'social-posts' ? (
              <Button size="sm" variant="outline" onClick={() => setSocialOpen(true)} data-testid="order-social">
                <Images /> Make posts
              </Button>
            ) : null}
            {isOpen && o.service === 'flyer' ? (
              <Button size="sm" variant="outline" onClick={() => setFlyerOpen(true)} data-testid="order-flyer">
                <Megaphone /> Make flyer
              </Button>
            ) : null}
            {isOpen && o.service === 'subtitles' ? (
              <Button size="sm" variant="outline" onClick={() => setSubOpen(true)} data-testid="order-subtitles">
                <Captions /> Subtitles
              </Button>
            ) : null}
            {isOpen && o.service === 'personal-statement' ? (
              <Button size="sm" variant="outline" onClick={() => setPsOpen(true)} data-testid="order-statement">
                <PenLine /> Edit statement
              </Button>
            ) : null}
            {isOpen && o.service === 'worksheet' ? (
              <Button size="sm" variant="outline" onClick={() => setWsOpen(true)} data-testid="order-worksheet">
                <ClipboardList /> Make worksheet
              </Button>
            ) : null}
            {isOpen && isKit(o.service) ? (
              <Button size="sm" variant="outline" onClick={() => setKitOpen(true)} data-testid="order-kit">
                <BookOpenText /> {o.service === 'property' ? 'Write listing' : 'Make kit'}
              </Button>
            ) : null}
            {isOpen && o.service === 'website' ? (
              <Button size="sm" variant="outline" onClick={() => setSiteOpen(true)} data-testid="order-website">
                <Globe /> Make site
              </Button>
            ) : null}
            {due > 0 ? (
              <Button size="sm" variant="outline" onClick={onPay} data-testid="order-pay">
                <Wallet /> Record payment
              </Button>
            ) : null}
            {isOpen && checks.complete ? (
              <Button size="sm" variant="outline" onClick={deliver} data-testid="order-deliver">
                <Check /> Mark delivered
              </Button>
            ) : null}
            {isOpen && !checks.complete ? (
              <Button size="sm" variant="outline" onClick={() => setOpen(true)} data-testid="order-check-open" title="Tick every check before you mark the order delivered.">
                <ListChecks /> Check before delivery ({checks.items.length - checks.left} of {checks.items.length})
              </Button>
            ) : null}
            {isOpen ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="ghost" aria-label="More actions">
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem icon={Pencil} onSelect={onEdit}>
                    Edit order
                  </DropdownMenuItem>
                  <DropdownMenuItem icon={X} danger onSelect={() => void cancel()}>
                    Cancel order
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        ) : null}

        {open ? (
          <div className="mt-4 space-y-3 border-t pt-3 text-[13px]">
            {isOpen ? <DeliveryChecks o={o} /> : null}
            {o.customerContact ? <div>Contact: {o.customerContact}</div> : null}
            <div>
              <div className="mb-1 text-muted-foreground">Request</div>
              <p className="whitespace-pre-wrap break-words">{o.request || 'No request text.'}</p>
            </div>
            <div>
              <div className="mb-1 flex items-center gap-2 text-muted-foreground">
                Payments
                {o.paidPkr > 0 && o.stage !== 'cancelled' ? (
                  <Button size="sm" variant="outline" className="ml-auto" onClick={() => setReceiptOpen(true)} data-testid="order-receipt">
                    <Receipt /> Make receipt
                  </Button>
                ) : null}
              </div>
              {o.payments.length ? (
                <ul className="space-y-1">
                  {o.payments.map((p) => (
                    <li key={p.id} className="flex items-center gap-2">
                      <span className="tabular-nums">{rs(p.amountPkr)}</span>
                      <span className="text-muted-foreground">
                        by {p.method === 'raast' ? 'Raast' : 'wallet'}, {new Date(p.paidAt).toLocaleString()}
                      </span>
                      <button type="button" className="ml-auto rounded p-1 text-muted-foreground hover:bg-accent hover:text-danger" aria-label="Remove payment" onClick={() => void removePayment(p.id, p.amountPkr)}>
                        <Trash2 className="size-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>None yet.</p>
              )}
            </div>
            {o.deliveredAt ? <div className="text-muted-foreground">Delivered {new Date(o.deliveredAt).toLocaleString()}</div> : null}
            {o.cancelledAt ? <div className="text-muted-foreground">Cancelled {new Date(o.cancelledAt).toLocaleString()}</div> : null}
            <OrderFiles o={o} />
          </div>
        ) : null}
        {o.service === 'cv' ? <CvWorkDialog order={cvOpen ? o : null} onOpenChange={setCvOpen} /> : null}
        {o.service === 'translation' ? <TranslationWorkDialog order={trOpen ? o : null} onOpenChange={setTrOpen} /> : null}
        {o.service === 'excel' ? <SheetWorkDialog order={sheetOpen ? o : null} onOpenChange={setSheetOpen} /> : null}
        {o.service === 'menu' ? <MenuWorkDialog order={menuOpen ? o : null} onOpenChange={setMenuOpen} /> : null}
        {o.service === 'social-posts' ? <SocialWorkDialog order={socialOpen ? o : null} onOpenChange={setSocialOpen} /> : null}
        {o.service === 'flyer' ? <FlyerWorkDialog order={flyerOpen ? o : null} onOpenChange={setFlyerOpen} /> : null}
        {o.service === 'subtitles' ? <SubtitleWorkDialog order={subOpen ? o : null} onOpenChange={setSubOpen} /> : null}
        {o.service === 'personal-statement' ? <StatementWorkDialog order={psOpen ? o : null} onOpenChange={setPsOpen} /> : null}
        {o.service === 'worksheet' ? <WorksheetWorkDialog order={wsOpen ? o : null} onOpenChange={setWsOpen} /> : null}
        {isKit(o.service) ? <KitWorkDialog order={kitOpen ? o : null} onOpenChange={setKitOpen} /> : null}
        {o.service === 'website' ? <WebsiteWorkDialog order={siteOpen ? o : null} onOpenChange={setSiteOpen} /> : null}
        <ReceiptDialog order={receiptOpen ? o : null} onOpenChange={setReceiptOpen} />
      </CardContent>
    </Card>
  );
}

/* ---------- check before delivery (TASK-072) ---------- */

/** The order's short check list. "Mark delivered" shows only when every item is ticked. */
function DeliveryChecks({ o }: { o: OrderView }) {
  const [busy, setBusy] = useState(false);
  const tick = async (item: string, ticked: boolean) => {
    setBusy(true);
    try {
      await call(ordersChannels.check, { id: o.id, item, ticked });
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const { items, complete, left } = o.checklist;
  return (
    <div className="rounded-md border bg-muted/40 p-3" data-testid="order-checks">
      <div className="mb-2 flex items-center gap-2 font-medium">
        <ListChecks className="size-4 text-muted-foreground" />
        Check before delivery
        <span className={cn('ml-auto text-[12px] font-normal', complete ? 'text-success' : 'text-muted-foreground')} data-testid="order-checks-left">
          {complete ? 'All checked. You can mark it delivered.' : `${left} left`}
        </span>
      </div>
      <ul className="space-y-2">
        {items.map((i) => (
          <li key={i.id}>
            <Checkbox checked={!!i.tickedAt} onChange={(v) => void tick(i.id, v)} disabled={busy} data-testid="order-check">
              {i.text}
            </Checkbox>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------- customer files (TASK-071) ---------- */

const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const filesText = (n: number, b: number) => `${n} ${n === 1 ? 'file' : 'files'}, ${bytes(b)}`;

/** Inside one order: its customer files, when they are due, and the "keep" switch. */
function OrderFiles({ o }: { o: OrderView }) {
  const setKeep = (keep: boolean) => act(() => call(ordersChannels.keepFiles, { id: o.id, keep }), keep ? 'Customer files will be kept' : 'Customer files will be deleted 30 days after the order ends');
  const when = o.keepFiles
    ? 'Kept. They are never due for deletion.'
    : o.filesDueAt
      ? `Due for deletion on ${day(o.filesDueAt)}. Rozi asks you first.`
      : 'Due for deletion 30 days after the order is delivered or cancelled. Rozi asks you first.';
  return (
    <div data-testid="order-files">
      <div className="mb-1 text-muted-foreground">Customer files</div>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div>{o.files.count ? filesText(o.files.count, o.files.bytes) : 'None.'}</div>
          <div className="text-[12px] text-muted-foreground" data-testid="order-files-when">
            {when}
            {o.filesDeletedAt ? ` Last deleted ${day(o.filesDeletedAt)}.` : ''}
          </div>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-[12.5px]">
          Keep files
          <Switch checked={o.keepFiles} onChange={(v) => void setKeep(v)} ariaLabel="Keep this order's customer files" />
        </label>
      </div>
    </div>
  );
}

/** Deletion is shown first: the due files are listed here, and nothing goes until the owner clicks Delete. */
function DueFilesCard({ due, onChanged }: { due: DueFiles[]; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  if (!due.length) return null;
  const total = due.reduce((a, d) => ({ count: a.count + d.count, bytes: a.bytes + d.bytes }), { count: 0, bytes: 0 });

  const keep = async (d: DueFiles) => {
    await act(() => call(ordersChannels.keepFiles, { id: d.orderId, keep: true }), `${d.customerName}'s files will be kept`);
    onChanged();
  };
  const remove = async () => {
    const ok = await confirm({
      title: `Delete customer files of ${due.length} ${due.length === 1 ? 'order' : 'orders'}?`,
      description: `${filesText(total.count, total.bytes)} are deleted from this PC. This cannot be undone. The orders and payments stay.`,
      confirmLabel: 'Delete files',
      tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await call(ordersChannels.deleteFiles, { ids: due.map((d) => d.orderId) });
      const n = r.deleted.reduce((a, d) => a + d.count, 0);
      toast.success(`${n} customer ${n === 1 ? 'file' : 'files'} deleted`, { description: r.skipped.length ? `${r.skipped.length} skipped: ${r.skipped[0]!.reason}` : undefined });
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  return (
    <Card data-testid="files-due" className="border-warning/40">
      <CardContent className="space-y-3 p-4">
        <div className="flex items-start gap-3">
          <FileX className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Customer files ready to delete</div>
            <p className="text-[13px] text-muted-foreground">
              These orders ended more than 30 days ago. Check the list, then delete. Click Keep for an order you still need.
            </p>
          </div>
          <Button size="sm" variant="danger" loading={busy} onClick={() => void remove()} data-testid="files-delete">
            <Trash2 /> Delete {filesText(total.count, total.bytes)}
          </Button>
        </div>
        <ul className="divide-y rounded-lg border text-[13px]">
          {due.map((d) => (
            <li key={d.orderId} className="flex items-center gap-3 px-3 py-2" data-testid="files-due-row">
              <div className="min-w-0 flex-1">
                <span className="font-medium">{d.customerName}</span>
                <span className="text-muted-foreground">
                  {' '}
                  · {serviceLabel(d.service)} · ended {day(d.closedAt)}
                </span>
              </div>
              <span className="tabular-nums text-muted-foreground">{filesText(d.count, d.bytes)}</span>
              <Button size="sm" variant="ghost" onClick={() => void keep(d)} data-testid="files-keep">
                Keep
              </Button>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/* ---------- page ---------- */

/** Local Services (PLAN section "Local Services page"): orders, price, payment, delivery. */
export function LocalServicesPage() {
  const { filter, setFilter, orders, counts, error, load, watch } = useOrders();
  const [newOpen, setNewOpen] = useState(false);
  const [editing, setEditing] = useState<OrderView | undefined>();
  const [paying, setPaying] = useState<OrderView | null>(null);
  const [due, setDue] = useState<DueFiles[]>([]);
  const [view, setView] = useState<'orders' | 'kit' | 'services'>('orders');
  // Kill rule (TASK-076): paused and retired services leave the New order list and the Sales Kit.
  const services = useServiceStatus();
  const stopped = stoppedServices(services.list);
  const loadDue = () =>
    void call(ordersChannels.filesDue).then(setDue, (err: unknown) => toast.error('Could not check customer files', { description: errorText(err) }));

  useEffect(() => {
    void load();
    return watch();
  }, [load, watch]);
  // The order list reloads on every change; check the due files with it.
  useEffect(loadDue, [orders]);

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader
        title="Local Services"
        description="Orders from local customers. You talk to the customer, deliver the work, and record each payment."
        actions={
          view === 'orders' ? (
            <Button onClick={() => setNewOpen(true)} data-testid="order-new">
              <Plus /> New order
            </Button>
          ) : undefined
        }
      />

      <div data-testid="local-view">
        <Segmented<'orders' | 'kit' | 'services'>
          ariaLabel="Page part"
          value={view}
          onChange={setView}
          options={[
            { value: 'orders', label: 'Orders', icon: Store },
            { value: 'kit', label: 'Sales Kit', icon: Megaphone },
            { value: 'services', label: 'Services', icon: Activity },
          ]}
        />
      </div>

      {view === 'kit' ? <SalesKitPanel stopped={stopped} /> : null}
      {view === 'services' ? <ServicesPanel /> : null}

      <div className={cn('flex flex-wrap items-center justify-between gap-3', view !== 'orders' && 'hidden')}>
        <Segmented<OrderFilter>
          ariaLabel="Show"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'active', label: counts ? `Open (${counts.active})` : 'Open' },
            { value: 'done', label: counts ? `Finished (${counts.done})` : 'Finished' },
            { value: 'all', label: 'All' },
          ]}
        />
        {counts && counts.duePkr > 0 ? (
          <div className="text-[13px] text-muted-foreground" data-testid="orders-due">
            {rs(counts.duePkr)} still due on open orders
          </div>
        ) : null}
      </div>

      {view !== 'orders' ? null : error ? <p className="text-sm text-danger">{error}</p> : null}

      {view === 'orders' ? <KillRuleBanner list={services.list} onOpen={() => setView('services')} /> : null}

      {view === 'orders' ? <DueFilesCard due={due} onChanged={() => void load()} /> : null}

      {view !== 'orders' ? null : orders === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : orders.length === 0 ? (
        <EmptyState
          icon={Store}
          title={filter === 'done' ? 'No finished orders yet' : 'No orders yet'}
          description="When a customer asks for work, add it here. Paste their message, set the price, and ask for full or 50% payment first."
          actions={
            <Button size="sm" onClick={() => setNewOpen(true)}>
              <Plus /> New order
            </Button>
          }
        />
      ) : (
        <div className="space-y-3">
          {orders.map((o) => (
            <OrderCard key={o.id} o={o} onPay={() => setPaying(o)} onEdit={() => setEditing(o)} />
          ))}
        </div>
      )}

      <OrderDialog open={newOpen} onOpenChange={setNewOpen} stopped={stopped} />
      <OrderDialog open={!!editing} onOpenChange={(v) => !v && setEditing(undefined)} order={editing} stopped={stopped} />
      <PayDialog order={paying} onOpenChange={(v) => !v && setPaying(null)} />
    </div>
  );
}
