/**
 * Rozi's own Gumroad REST client (TASK-142, PLAN "Gumroad rules (TASK-003)"). Facts from Gumroad's open source code:
 * - POST /v2/products publishes at once unless `draft=true` or `published=false`. Rozi ALWAYS sends both, and the
 *   caller cannot change them. After create Rozi reads the product back; if it is not plainly unpublished, Rozi
 *   disables it at once and reports it.
 * - `price` is in cents. Files: POST /v2/files/presign, PUT each part to its presigned URL, POST /v2/files/complete,
 *   then `files[][url]` on the product.
 * - Create is not repeat-safe: a timeout is reported, never retried.
 * - The owner's token goes only to the Gumroad API host, never to the presigned upload URLs.
 * The browser route is off for Gumroad (terms s14(e), s14(xiii)).
 */
export const GUMROAD_API = "https://api.gumroad.com/v2";
export const PART_SIZE = 100 * 1024 * 1024;
export const MAX_FILE_BYTES = 250 * 1024 * 1024;

export class GumroadError extends Error {}
/** The request may have reached Gumroad (timeout or lost answer). Never retried. */
export class GumroadUnsure extends GumroadError {}

export interface GumroadProduct {
	id: string;
	name: string;
	priceCents: number;
	/** true only when Gumroad says it is live. */
	published: boolean | null;
	url: string | null;
	fileCount: number | null;
}

export interface DraftInput {
	name: string;
	summary: string;
	descriptionHtml: string;
	priceCents: number;
	tags: string[];
	fileUrl: string;
	fileName: string;
}

type Json = Record<string, unknown>;

export function createGumroad(deps: {
	token: () => Promise<string>;
	/** Tests only: a loopback fake. */
	base?: string;
	fetchFn?: typeof fetch;
	timeoutMs?: number;
}) {
	const base = deps.base ?? GUMROAD_API;
	const f = deps.fetchFn ?? fetch;
	const timeout = deps.timeoutMs ?? 60_000;
	const loopbackTest = deps.base !== undefined && /^http:\/\/127\.0\.0\.1:\d+\//.test(`${deps.base}/`);

	async function api(path: string, method: "GET" | "POST" | "PUT", form?: URLSearchParams, unsureOnTimeout = false, scope = "edit_products"): Promise<Json> {
		const token = await deps.token();
		if (!token) throw new GumroadError("No Gumroad access token is saved. Add it in Settings, Gumroad.");
		let res: Response;
		try {
			res = await f(`${base}${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
				body: form?.toString(),
				signal: AbortSignal.timeout(timeout),
				redirect: "error",
			});
		} catch (e) {
			if (unsureOnTimeout) throw new GumroadUnsure("Gumroad did not answer in time. A product may have been made: look in your Gumroad products before you try again. Rozi does not try again by itself.");
			throw new GumroadError(`Rozi could not reach Gumroad: ${(e as Error).message}`);
		}
		const j = (await res.json().catch(() => null)) as Json | null;
		// For create, only a clear refusal is a "no": a server error or a cut answer may still have made the product.
		if (unsureOnTimeout && (res.status >= 500 || !j)) throw new GumroadUnsure(`Gumroad answered with an error (${res.status}) after the create call. A product may have been made: look in your Gumroad products. Rozi does not try again by itself.`);
		if (res.status === 401 || res.status === 403) throw new GumroadError(`Gumroad refused the access token (${res.status}). Make a new token with the ${scope} scope and save it in Settings.`);
		if (!res.ok || !j || j.success !== true) throw new GumroadError(`Gumroad said no (${res.status}): ${String(j?.message ?? "no message").slice(0, 300)}`);
		return j;
	}

	const product = (j: Json): GumroadProduct => {
		const p = (j.product ?? {}) as Json;
		const pub = p.published;
		return {
			id: String(p.id ?? ""),
			name: String(p.name ?? ""),
			priceCents: Number(p.price),
			published: typeof pub === "boolean" ? pub : null,
			url: typeof p.short_url === "string" ? p.short_url : null,
			fileCount: Array.isArray(p.files) ? p.files.length : null,
		};
	};

	const uploadUrlOk = (u: string) => {
		try {
			const x = new URL(u);
			return x.protocol === "https:" || (loopbackTest && x.protocol === "http:" && x.hostname === "127.0.0.1");
		} catch {
			return false;
		}
	};

	return {
		/** Uploads the bytes in parts. Returns the file_url for files[][url]. */
		async uploadFile(bytes: Uint8Array, fileName: string): Promise<string> {
			if (bytes.length === 0) throw new GumroadError("The product file is empty.");
			if (bytes.length > MAX_FILE_BYTES) throw new GumroadError("The product file is bigger than 250 MB. Rozi uploads files up to 250 MB.");
			const pre = await api("/files/presign", "POST", new URLSearchParams({ filename: fileName, file_size: String(bytes.length) }));
			const parts = pre.parts as { part_number: number; presigned_url: string }[] | undefined;
			if (!Array.isArray(parts) || parts.length === 0 || typeof pre.upload_id !== "string" || typeof pre.key !== "string") throw new GumroadError("Gumroad gave no upload address.");
			const done: { n: number; etag: string }[] = [];
			try {
				for (const p of parts) {
					if (!uploadUrlOk(p.presigned_url)) throw new GumroadError("Gumroad gave an upload address that is not https. Rozi did not send the file.");
					const chunk = bytes.subarray((p.part_number - 1) * PART_SIZE, p.part_number * PART_SIZE);
					// No token here: a presigned URL carries its own permission.
					const r = await f(p.presigned_url, { method: "PUT", body: chunk as unknown as BodyInit, signal: AbortSignal.timeout(10 * 60_000), redirect: "error" });
					const etag = r.headers.get("etag");
					if (!r.ok || !etag) throw new GumroadError(`The file upload failed (part ${p.part_number}, HTTP ${r.status}).`);
					done.push({ n: p.part_number, etag });
				}
			} catch (e) {
				await api("/files/abort", "POST", new URLSearchParams({ upload_id: pre.upload_id, key: pre.key })).catch(() => undefined);
				throw e;
			}
			const form = new URLSearchParams({ upload_id: pre.upload_id, key: pre.key });
			for (const p of done) {
				form.append("parts[][part_number]", String(p.n));
				form.append("parts[][etag]", p.etag);
			}
			const c = await api("/files/complete", "POST", form);
			if (typeof c.file_url !== "string") throw new GumroadError("Gumroad did not confirm the upload.");
			return c.file_url;
		},
		/** Makes an UNPUBLISHED product. draft=true and published=false are fixed here. */
		async createDraft(i: DraftInput): Promise<GumroadProduct> {
			const form = new URLSearchParams();
			form.set("name", i.name);
			form.set("description", i.descriptionHtml);
			form.set("custom_summary", i.summary);
			form.set("price", String(Math.round(i.priceCents)));
			form.set("price_currency_type", "usd");
			for (const t of i.tags) form.append("tags[]", t);
			form.append("files[][url]", i.fileUrl);
			form.append("files[][display_name]", i.fileName);
			form.set("draft", "true");
			form.set("published", "false");
			return product(await api("/products", "POST", form, true));
		},
		getProduct: async (id: string) => product(await api(`/products/${encodeURIComponent(id)}`, "GET")),
		disable: async (id: string) => product(await api(`/products/${encodeURIComponent(id)}/disable`, "PUT")),
		/** Going live. Only the Publisher's goLive calls this, after the owner's yes (see publisher.ts). */
		enable: async (id: string) => product(await api(`/products/${encodeURIComponent(id)}/enable`, "PUT")),

		/**
		 * One page of the owner's sales (TASK-149). GET /v2/sales, scope view_sales, 10 a page, newest first; the
		 * answer's next_page_key goes back as page_key. Only the fields below are kept: never the buyer's email.
		 */
		async listSales(pageKey?: string): Promise<{ sales: GumroadSale[]; nextPageKey: string | null }> {
			const q = pageKey ? `?page_key=${encodeURIComponent(pageKey)}` : "";
			const j = await api(`/sales${q}`, "GET", undefined, false, "view_sales");
			const raw = Array.isArray(j.sales) ? (j.sales as Json[]) : [];
			const sales = raw.map(sale).filter((x): x is GumroadSale => x !== null);
			const next = typeof j.next_page_key === "string" && j.next_page_key ? j.next_page_key : null;
			return { sales, nextPageKey: next };
		},
	};
}

/** The sale fields Rozi keeps. price and gumroad_fee are cents (Gumroad's Purchase#as_json, version 2). */
export interface GumroadSale {
	id: string;
	createdAt: string | null;
	productId: string | null;
	productName: string | null;
	priceCents: number;
	feeCents: number | null;
	currencySymbol: string | null;
	orderId: string | null;
	refunded: boolean;
	partiallyRefunded: boolean;
	chargedback: boolean;
	disputed: boolean;
}

function sale(s: Json): GumroadSale | null {
	const id = typeof s.id === "string" ? s.id : null;
	const price = Number(s.price);
	if (!id || !Number.isInteger(price) || price < 0) return null;
	const fee = Number(s.gumroad_fee);
	const str = (v: unknown, max = 200) => (typeof v === "string" && v ? v.slice(0, max) : typeof v === "number" ? String(v) : null);
	return {
		id: id.slice(0, 100),
		createdAt: str(s.created_at, 40),
		productId: str(s.product_id, 100),
		productName: str(s.product_name),
		priceCents: price,
		feeCents: Number.isInteger(fee) && fee >= 0 ? fee : null,
		currencySymbol: str(s.currency_symbol, 8),
		orderId: str(s.order_id, 40),
		refunded: s.refunded === true,
		partiallyRefunded: s.partially_refunded === true,
		chargedback: s.chargedback === true,
		disputed: s.disputed === true,
	};
}
export type Gumroad = ReturnType<typeof createGumroad>;
