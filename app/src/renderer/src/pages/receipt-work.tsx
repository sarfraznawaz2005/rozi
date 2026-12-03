import { FileImage, FileText, Receipt } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { Dialog, DialogContent } from '@renderer/components/ui/dialog';
import { Segmented } from '@renderer/components/ui/misc';
import { Input } from '@renderer/components/ui/primitives';
import { bytes } from '@renderer/lib/format';
import { call, errorText } from '@renderer/lib/ipc';
import type { OrderView } from '@shared/ipc/orders';
import { receiptChannels, type ReceiptBusiness, type ReceiptLang, type ReceiptView } from '@shared/ipc/receipts';

/**
 * Receipt for one order (TASK-073). The owner types the business name once; Rozi keeps it for every
 * receipt. Make it again after a new payment: the new file replaces the old one.
 */
export function ReceiptDialog({ order, onOpenChange }: { order: OrderView | null; onOpenChange: (o: boolean) => void }) {
  const [view, setView] = useState<ReceiptView | null>(null);
  const [business, setBusiness] = useState<ReceiptBusiness>({ name: '', phone: '' });
  const [lang, setLang] = useState<ReceiptLang>('en');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => {
    if (!order) return;
    setView(null);
    setPreview(null);
    setError(null);
    call(receiptChannels.get, { orderId: order.id }).then(
      (v) => {
        setView(v);
        setBusiness(v.business);
        setLang(v.lang);
      },
      (e) => setError(errorText(e)),
    );
    // A new payment changes the receipt, so it loads again.
  }, [order?.id, order?.paidPkr]);

  const step = async (name: string, fn: (orderId: string) => Promise<void>) => {
    if (!order) return;
    setBusy(name);
    setError(null);
    try {
      await fn(order.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const showPreview = () => step('preview', async (orderId) => setPreview((await call(receiptChannels.preview, { orderId, business, lang })).png));
  const make = () =>
    step('make', async (orderId) => {
      setView(await call(receiptChannels.make, { orderId, business, lang }));
      toast.success('Receipt made');
    });

  return (
    <Dialog open={!!order} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[min(96vw,820px)] flex-col" title={`Receipt: ${order?.customerName ?? ''}`} description="Send the PNG on WhatsApp, or print the PDF. Make it again after a new payment.">
        {!view ? (
          <p className="mt-4 text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
        ) : (
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_300px] gap-4" data-testid="receipt-work">
            <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
              <div className="text-[13px] text-muted-foreground">
                Receipt no. <span className="font-medium text-foreground" data-testid="receipt-number">{view.number}</span>
              </div>
              {view.blocked ? (
                <p className="text-[13px] text-danger" data-testid="receipt-blocked">
                  {view.blocked}
                </p>
              ) : null}
              <label className="block space-y-1">
                <span className="text-[12px] text-muted-foreground">Your business name (on every receipt)</span>
                <Input dir="auto" value={business.name} onChange={(e) => setBusiness({ ...business, name: e.target.value })} data-testid="receipt-business" />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] text-muted-foreground">Your phone (optional)</span>
                <Input value={business.phone} onChange={(e) => setBusiness({ ...business, phone: e.target.value })} data-testid="receipt-phone" />
              </label>
              <div className="space-y-1">
                <div className="text-[12px] text-muted-foreground">Language</div>
                <Segmented<ReceiptLang> ariaLabel="Receipt language" value={lang} onChange={setLang} options={[{ value: 'en', label: 'English' }, { value: 'ur', label: 'اردو Urdu' }]} />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void showPreview()} loading={busy === 'preview'} disabled={!!view.blocked} data-testid="receipt-preview-btn">
                  Show receipt
                </Button>
                <Button size="sm" onClick={() => void make()} loading={busy === 'make'} disabled={!!view.blocked} data-testid="receipt-make">
                  <Receipt /> Make PDF and PNG
                </Button>
              </div>
              {error ? (
                <p className="text-[13px] text-danger" role="alert" data-testid="receipt-error">
                  {error}
                </p>
              ) : null}
              {view.files.length ? (
                <div className="space-y-1 text-[13px]" data-testid="receipt-files">
                  <div className="text-muted-foreground">Files in the order's folder</div>
                  {view.files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
                      onClick={() => order && call(receiptChannels.open, { orderId: order.id, name: f.name }).catch((e) => toast.error(errorText(e)))}
                      data-testid="receipt-file"
                    >
                      {f.kind === 'pdf' ? <FileText className="size-3.5" /> : <FileImage className="size-3.5" />} <span className="flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground">{bytes(f.bytes)}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="min-h-0 overflow-y-auto">{preview ? <img src={`data:image/png;base64,${preview}`} alt="Receipt" className="w-full rounded-md border shadow-sm" data-testid="receipt-preview" /> : <p className="text-[13px] text-muted-foreground">Click Show receipt to see it here.</p>}</div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
