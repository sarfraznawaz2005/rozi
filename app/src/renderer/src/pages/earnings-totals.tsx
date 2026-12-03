import { Download } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@renderer/components/ui/button';
import { Card, CardContent } from '@renderer/components/ui/primitives';
import { call, errorText, on } from '@renderer/lib/ipc';
import { type EarningsSummary, taxYear } from '@shared/earnings/summary';
import { earningsChannels, earningsEvents } from '@shared/ipc/earnings';

/**
 * Totals per way (TASK-162) and the income export (TASK-163). Plain code from recorded rows and order payments; the
 * export uses the same lines and period, so it matches these numbers. Currencies are never converted or added up.
 * Charts follow the dataviz rules: one headline number per tile, ranked bars in one hue per measure, one axis per chart,
 * no chart for a single way, and a table with every number.
 */
type PeriodKey = 'all' | `ty-${number}`;
const money = (minor: number, currency: string) => `${minor < 0 ? '-' : ''}${(Math.abs(minor) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const num = (n: number) => n.toLocaleString('en-US');

/** The tax year that holds today (Pakistan: 1 July to 30 June), and the two before it. */
function periods(): { key: PeriodKey; label: string; from: string | null; to: string | null }[] {
  const d = new Date();
  const now = d.getMonth() >= 6 ? d.getFullYear() + 1 : d.getFullYear();
  return [
    { key: 'all', label: 'All time', from: null, to: null },
    ...[now, now - 1, now - 2].map((y) => ({ key: `ty-${y}` as PeriodKey, label: `Tax year ${y - 1}-${String(y).slice(2)}`, ...taxYear(y) })),
  ];
}

export function EarningsTotals() {
  const all = periods();
  const [key, setKey] = useState<PeriodKey>('all');
  const p = all.find((x) => x.key === key) ?? all[0]!;
  const [s, setS] = useState<EarningsSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    call(earningsChannels.summary, { from: p.from, to: p.to }).then(setS, (e) => toast.error(errorText(e)));
  }, [p.from, p.to]);
  useEffect(() => load(), [load]);
  useEffect(() => on(earningsEvents.changed, z.unknown(), load), [load]);
  const save = async () => {
    setBusy(true);
    try {
      const r = await call(earningsChannels.export, { from: p.from, to: p.to });
      if (r.path) toast.success('Income export saved', { description: `${r.lines} line(s) in ${r.path}` });
    } catch (e) {
      toast.error('Rozi could not save the export', { description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3" data-testid="earnings-totals">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-medium">Totals</h2>
        <select className="rounded border bg-background px-2 py-1 text-[13px]" value={key} onChange={(e) => setKey(e.target.value as PeriodKey)} data-testid="earnings-period" aria-label="Period">
          {all.map((x) => (
            <option key={x.key} value={x.key}>
              {x.label}
            </option>
          ))}
        </select>
        <Button size="sm" variant="outline" disabled={busy || !s || s.lines === 0} onClick={() => void save()} data-testid="earnings-export">
          <Download className="size-4" /> Export for tax (CSV)
        </Button>
      </div>
      {s === null ? (
        <p className="text-[13px] text-muted-foreground">Loading...</p>
      ) : s.lines === 0 && s.tokens.length === 0 ? (
        <p className="text-[13px] text-muted-foreground" data-testid="earnings-totals-empty">
          Nothing recorded in this period.
        </p>
      ) : (
        <>
          <Tiles s={s} />
          {[...new Set(s.ways.map((w) => w.currency))].map((c) => (
            <RankedBars
              key={c}
              testId={`earnings-chart-${c}`}
              title={`Net earned per way, ${c}`}
              color="var(--color-chart-1)"
              rows={s.ways.filter((w) => w.currency === c).map((w) => ({ name: w.wayName, value: w.netMinor / 100 }))}
              format={(v) => money(Math.round(v * 100), c)}
            />
          ))}
          <RankedBars testId="earnings-chart-tokens" title="AI tokens per way" color="var(--color-chart-3)" rows={s.tokens.map((t) => ({ name: t.wayName, value: t.tokens }))} format={num} />
          <WayTable s={s} />
          <p className="text-[12px] text-muted-foreground">
            Counted: sales and payments, minus fees and refunds. Not counted: refunded or disputed sales, payouts (money sent to your bank; the sale was already counted), pages with no way (they may repeat money counted elsewhere), and payments on cancelled orders. Rozi never converts currencies.
          </p>
        </>
      )}
    </section>
  );
}

function Tiles({ s }: { s: EarningsSummary }) {
  const tokens = s.tokens.reduce((n, t) => n + t.tokens, 0);
  const cost = s.tokens.reduce((n, t) => n + t.apiCostUsd, 0);
  return (
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
      {s.currencies.map((c) => (
        <Card key={c.currency} data-testid="earnings-tile" data-currency={c.currency} data-net={c.netMinor}>
          <CardContent className="space-y-1 pt-3">
            <div className="text-[12px] text-muted-foreground">Net earned, {c.currency}</div>
            <div className="text-2xl font-semibold">{money(c.netMinor, c.currency)}</div>
            <div className="text-[12px] text-muted-foreground">
              Paid out to you: {money(c.payoutsMinor, c.currency)}
              {c.notCountedLines > 0 ? `. Not counted: ${money(c.notCountedMinor, c.currency)} in ${c.notCountedLines} line(s)` : ''}
            </div>
          </CardContent>
        </Card>
      ))}
      <Card data-testid="earnings-tile-tokens">
        <CardContent className="space-y-1 pt-3">
          <div className="text-[12px] text-muted-foreground">AI tokens used</div>
          <div className="text-2xl font-semibold">{num(tokens)}</div>
          <div className="text-[12px] text-muted-foreground">Paid API cost: {cost.toFixed(2)} USD. Subscription tokens have no price here.</div>
        </CardContent>
      </Card>
    </div>
  );
}

/** Ranked horizontal bars, one hue, largest first. Not drawn for fewer than two rows (a one-bar chart says nothing). */
function RankedBars({ title, rows, color, format, testId }: { title: string; rows: { name: string; value: number }[]; color: string; format: (v: number) => string; testId: string }) {
  if (rows.length < 2) return null;
  const data = [...rows].sort((a, b) => b.value - a.value);
  const height = data.length * 32 + 40;
  return (
    <Card data-testid={testId}>
      <CardContent className="pt-3">
        <div className="mb-2 text-[13px] font-medium">{title}</div>
        <div style={{ height }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} layout="vertical" margin={{ top: 0, right: 16, bottom: 0, left: 0 }} barCategoryGap={8}>
              <CartesianGrid horizontal={false} stroke="var(--color-border)" />
              <XAxis type="number" tickFormatter={(v: number) => format(v)} tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }} axisLine={false} tickLine={false} />
              <YAxis type="category" dataKey="name" width={180} tick={{ fontSize: 12, fill: 'var(--color-foreground)' }} axisLine={false} tickLine={false} />
              <Tooltip cursor={{ fill: 'var(--color-muted)' }} formatter={(v) => [format(Number(v)), '']} separator="" contentStyle={{ fontSize: 12, background: 'var(--color-popover)', border: '1px solid var(--color-border)', color: 'var(--color-popover-foreground)' }} />
              <Bar dataKey="value" fill={color} barSize={14} radius={[0, 4, 4, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}

/** The table view: every number the charts show, and more. */
function WayTable({ s }: { s: EarningsSummary }) {
  return (
    <Card>
      <CardContent className="overflow-x-auto p-0">
        <table className="w-full text-sm" data-testid="earnings-way-table">
          <thead>
            <tr className="border-b text-left text-[12px] text-muted-foreground">
              <th className="px-4 py-2 font-medium">Way</th>
              <th className="px-2 py-2 text-right font-medium">Earned</th>
              <th className="px-2 py-2 text-right font-medium">Fees</th>
              <th className="px-2 py-2 text-right font-medium">Refunds</th>
              <th className="px-2 py-2 text-right font-medium">Net</th>
              <th className="px-4 py-2 text-right font-medium">Paid out</th>
            </tr>
          </thead>
          <tbody>
            {s.ways.map((w) => (
              <tr key={`${w.wayId}-${w.currency}`} className="border-b last:border-b-0" data-testid="earnings-way-row" data-way={w.wayId} data-currency={w.currency} data-net={w.netMinor}>
                <td className="px-4 py-2">{w.wayName}</td>
                <td className="px-2 py-2 text-right tabular-nums">{money(w.earnedMinor, w.currency)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{money(w.feesMinor, w.currency)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{money(w.refundsMinor, w.currency)}</td>
                <td className="px-2 py-2 text-right font-medium tabular-nums">{money(w.netMinor, w.currency)}</td>
                <td className="px-4 py-2 text-right tabular-nums">{money(w.payoutsMinor, w.currency)}</td>
              </tr>
            ))}
            {s.ways.length === 0 && (
              <tr>
                <td className="px-4 py-2 text-muted-foreground" colSpan={6}>
                  No counted money in this period.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <table className="w-full border-t text-sm" data-testid="earnings-token-table">
          <thead>
            <tr className="border-b text-left text-[12px] text-muted-foreground">
              <th className="px-4 py-2 font-medium">Way</th>
              <th className="px-2 py-2 text-right font-medium">AI calls</th>
              <th className="px-2 py-2 text-right font-medium">Tokens</th>
              <th className="px-2 py-2 text-right font-medium">On the subscription</th>
              <th className="px-4 py-2 text-right font-medium">Paid API cost</th>
            </tr>
          </thead>
          <tbody>
            {s.tokens.map((t) => (
              <tr key={t.wayId ?? '-'} className="border-b last:border-b-0" data-testid="earnings-token-row" data-way={t.wayId ?? ''} data-tokens={t.tokens}>
                <td className="px-4 py-2">{t.wayName}</td>
                <td className="px-2 py-2 text-right tabular-nums">{num(t.calls)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{num(t.tokens)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{num(t.subscriptionTokens)}</td>
                <td className="px-4 py-2 text-right tabular-nums">{t.apiCostUsd.toFixed(2)} USD</td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  );
}
