import { CircleAlert, CircleCheck, CircleX, ExternalLink, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@renderer/components/ui/button';
import { call, errorText } from '@renderer/lib/ipc';
import { appChannels, type PcCheck } from '@shared/ipc/app';

/**
 * First-run checks (TASK-165): Chrome or Edge, free disk space, the data folder. Each row has an icon and words, never
 * color alone. A failed check does not block setup: the owner can fix it later and select Check again.
 */
const ICON = { ok: CircleCheck, warn: CircleAlert, fail: CircleX } as const;
const TONE = { ok: 'text-success', warn: 'text-warning', fail: 'text-danger' } as const;
const WORD = { ok: 'OK', warn: 'Warning', fail: 'Problem' } as const;

export function PcChecks() {
  const [checks, setChecks] = useState<PcCheck[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async () => {
    setBusy(true);
    try {
      setChecks(await call(appChannels.pcChecks, undefined));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => void run(), [run]);

  return (
    <div className="space-y-2" data-testid="pc-checks">
      {error ? <p className="text-[13px] text-danger">{error}</p> : null}
      {checks === null && !error ? <p className="text-[13px] text-muted-foreground">Checking this PC…</p> : null}
      {checks?.map((c) => {
        const Icon = ICON[c.level];
        return (
          <div key={c.id} className="flex items-start gap-3 rounded-md border px-3 py-2.5" data-testid="pc-check" data-id={c.id} data-level={c.level}>
            <Icon className={`mt-0.5 size-4 shrink-0 ${TONE[c.level]}`} aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium">
                <span className="sr-only">{WORD[c.level]}: </span>
                {c.title}
              </div>
              <div className="text-[12px] text-muted-foreground">{c.detail}</div>
              {c.link ? (
                <a className="mt-1 inline-flex items-center gap-1 text-[12px] text-primary underline-offset-2 hover:underline" href={c.link} target="_blank" rel="noreferrer" data-testid="pc-check-link">
                  Get Google Chrome <ExternalLink className="size-3" aria-hidden />
                </a>
              ) : null}
            </div>
          </div>
        );
      })}
      <Button size="sm" variant="outline" onClick={() => void run()} disabled={busy} data-testid="pc-checks-again">
        <RefreshCw className="size-4" /> Check again
      </Button>
    </div>
  );
}
