import { FileImage, FileSpreadsheet, FileText } from 'lucide-react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { bytes } from '@renderer/lib/format';
import { errorText } from '@renderer/lib/ipc';

/** Small parts shared by the work dialogs of Epic 3A (worksheets, subtitles, personal statements). */

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[12px] text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

/** A label above buttons. Not a <label>: that would give its name to the first button. */
export function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[12px] text-muted-foreground">{label}</div>
      <div>{children}</div>
    </div>
  );
}

/** Blockers (red) and checks (yellow) from main. */
export function Problems({ blockers, checks, prefix }: { blockers: string[]; checks: string[]; prefix: string }) {
  if (!blockers.length && !checks.length) return null;
  return (
    <ul className="max-h-64 space-y-1 overflow-y-auto text-[13px]" data-testid={`${prefix}-checks`}>
      {blockers.map((b, i) => (
        <li key={`b${i}`} className="text-danger" data-testid={`${prefix}-blocker`}>
          {b}
        </li>
      ))}
      {checks.map((c, i) => (
        <li key={`c${i}`} className="text-warning" data-testid={`${prefix}-check`}>
          {c}
        </li>
      ))}
    </ul>
  );
}

/** The files Rozi made. A click opens one (main checks that Rozi made it). */
export function Files({ files, prefix, onOpen }: { files: { name: string; kind: string; bytes: number }[]; prefix: string; onOpen: (name: string) => Promise<unknown> }) {
  if (!files.length) return null;
  return (
    <div className="space-y-1 text-[13px]" data-testid={`${prefix}-files`}>
      <div className="text-muted-foreground">Files in the order's folder</div>
      {files.map((f) => (
        <button
          key={f.name}
          type="button"
          className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent"
          onClick={() => onOpen(f.name).catch((e) => toast.error(errorText(e)))}
          data-testid={`${prefix}-file`}
        >
          {f.kind === 'png' ? <FileImage className="size-3.5" /> : f.kind === 'xlsx' ? <FileSpreadsheet className="size-3.5" /> : <FileText className="size-3.5" />}
          <span className="flex-1 truncate">{f.name}</span>
          <span className="text-muted-foreground">{bytes(f.bytes)}</span>
        </button>
      ))}
    </div>
  );
}
