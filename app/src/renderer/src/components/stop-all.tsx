import { OctagonX } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@renderer/components/ui/button';
import { call, errorText } from '@renderer/lib/ipc';
import { agentsChannels } from '@shared/ipc/agents';

/**
 * "Stop all" (TASK-100). Always on screen, one click, no question first: in a hurry, a stop must not wait.
 * It stops every running agent run and takes every waiting run out of the queue. Items that wait for your
 * answer stay; they cannot run without a yes. The tray menu has the same command.
 */
export function StopAllButton() {
  const [busy, setBusy] = useState(false);
  const stop = async () => {
    setBusy(true);
    try {
      const r = await call(agentsChannels.stopAll);
      const n = r.runs + r.queued;
      toast.success(n ? `Stopped ${n} run${n === 1 ? '' : 's'}` : 'Nothing was running', {
        description: n ? `${r.runs} running, ${r.queued} waiting in the queue. Questions that wait for you stay.` : 'No agent run was working or waiting in the queue.',
      });
    } catch (e) {
      toast.error('Stop all did not work', { description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button variant="danger" className="w-full" loading={busy} onClick={() => void stop()} data-testid="stop-all" title="Stop every agent run now">
      <OctagonX />
      Stop all
    </Button>
  );
}
