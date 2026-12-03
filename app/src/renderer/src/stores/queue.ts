import { create } from 'zustand';
import { z } from 'zod';
import { agentsChannels, agentsEvents, type QueueStatus } from '@shared/ipc/agents';
import { call, errorText, on } from '@renderer/lib/ipc';

interface QueueStore {
  status: QueueStatus | null;
  error: string | null;
  load: () => Promise<void>;
  consent: (id: string, yes: boolean) => Promise<void>;
  /** Live: main's change event, window focus, and a 1-minute tick (limits end by time). Returns the stop function. */
  watch: () => () => void;
}

export const useQueue = create<QueueStore>((set, get) => ({
  status: null,
  error: null,
  load: async () => {
    try {
      set({ status: await call(agentsChannels.queue), error: null });
    } catch (err) {
      set({ error: errorText(err) });
    }
  },
  consent: async (id, yes) => {
    try {
      await call(agentsChannels.consent, { id, yes });
    } catch (err) {
      set({ error: errorText(err) });
    }
    await get().load();
  },
  watch: () => {
    const reload = () => void get().load();
    const off = on(agentsEvents.changed, z.unknown(), reload);
    window.addEventListener('focus', reload);
    const tick = window.setInterval(reload, 60_000);
    return () => {
      off();
      window.removeEventListener('focus', reload);
      window.clearInterval(tick);
    };
  },
}));
