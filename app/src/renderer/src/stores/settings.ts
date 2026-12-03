import { create } from 'zustand';
import { settingsChannels, type AppSettings, type SettingsPatch } from '@shared/ipc/settings';
import { call } from '@renderer/lib/ipc';
import { useSetup } from './setup';

interface SettingsStore {
  settings: AppSettings | null;
  error: string | null;
  load: () => Promise<void>;
  save: (patch: SettingsPatch) => Promise<AppSettings>;
}

/** All settings, saved in the database by the main process. Each change saves at once. */
export const useSettings = create<SettingsStore>((set) => ({
  settings: null,
  error: null,
  load: async () => {
    try {
      set({ settings: await call(settingsChannels.get), error: null });
    } catch (err) {
      set({ error: (err as Error).message });
    }
  },
  save: async (patch) => {
    const settings = await call(settingsChannels.save, patch);
    set({ settings });
    // Country, payouts and AI images are also setup values: keep the setup store current.
    if ('country' in patch || 'payout' in patch || 'aiImages' in patch) void useSetup.getState().load();
    return settings;
  },
}));
