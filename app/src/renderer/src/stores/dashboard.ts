import { create } from 'zustand';
import { z } from 'zod';
import { dashboardChannels, dashboardEvents, type DashboardToday } from '@shared/ipc/dashboard';
import { call, on } from '@renderer/lib/ipc';

interface DashboardStore {
  today: DashboardToday | null;
  error: string | null;
  load: () => Promise<void>;
  /** Keeps the data live: main's change event, window focus, and a 1-minute tick for the date. Returns the stop function. */
  watch: () => () => void;
}

export const useDashboard = create<DashboardStore>((set, get) => ({
  today: null,
  error: null,
  load: async () => {
    try {
      set({ today: await call(dashboardChannels.today), error: null });
    } catch (err) {
      set({ error: (err as Error).message });
    }
  },
  watch: () => {
    const reload = () => void get().load();
    const off = on(dashboardEvents.changed, z.unknown(), reload);
    window.addEventListener('focus', reload);
    const tick = window.setInterval(reload, 60_000);
    return () => {
      off();
      window.removeEventListener('focus', reload);
      window.clearInterval(tick);
    };
  },
}));
