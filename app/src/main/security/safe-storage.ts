import { safeStorage } from "electron";
import { createKeystore } from "./keystore";

/** The app keystore, backed by Electron safeStorage (async API only; the sync one is deprecated). */
export const keystore = createKeystore({
	available: () => safeStorage.isAsyncEncryptionAvailable(),
	seal: async (plain) => new Uint8Array(await safeStorage.encryptStringAsync(plain)),
	open: async (sealed) => (await safeStorage.decryptStringAsync(Buffer.from(sealed))).result,
});

/**
 * TASK-188: Chromium makes the key that seals API keys on the first seal and writes it to "Local State"
 * about 10 s later. A hard kill in that gap loses it. Sealing a throwaway text at start makes the key
 * early, long before the owner can type and save an API key. The sealed text is not kept.
 */
export async function warmKeystore(): Promise<void> {
	if (await safeStorage.isAsyncEncryptionAvailable()) await safeStorage.encryptStringAsync("rozi");
}
