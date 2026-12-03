/** No connection to the provider at all (no internet, DNS, reset). A provider answer with an error is not this. */
const OFFLINE_TEXT = /cannot connect to api|unable to connect to api|api error: connection error|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|socket hang up|network (error|is unreachable)|ERR_INTERNET_DISCONNECTED/i;
export function isOffline(err: unknown): boolean {
	const seen = new Set<unknown>();
	let e: unknown = err;
	for (let i = 0; i < 6 && e && !seen.has(e); i++) {
		seen.add(e);
		const o = e as { statusCode?: number; message?: string; code?: string; lastError?: unknown; cause?: unknown };
		if (typeof o.statusCode === "number") return false;
		if (OFFLINE_TEXT.test(`${o.code ?? ""} ${o.message ?? ""}`)) return true;
		e = o.lastError ?? o.cause;
	}
	return false;
}
