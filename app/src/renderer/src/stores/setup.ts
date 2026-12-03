import { create } from "zustand";
import { setupChannels, type SetupInput, type SetupState } from "@shared/ipc/setup";
import { call } from "@renderer/lib/ipc";

interface SetupStore {
	state: SetupState | null;
	error: string | null;
	load: () => Promise<void>;
	save: (input: SetupInput) => Promise<SetupState>;
}

/** Setup choices, saved in the database by the main process. Shell shows the wizard until completedAt is set. */
export const useSetup = create<SetupStore>((set) => ({
	state: null,
	error: null,
	load: async () => {
		try {
			set({ state: await call(setupChannels.get), error: null });
		} catch (err) {
			set({ error: (err as Error).message });
		}
	},
	save: async (input) => {
		const state = await call(setupChannels.save, input);
		set({ state });
		return state;
	},
}));
