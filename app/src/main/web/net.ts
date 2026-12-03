import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/**
 * Public web only (TASK-120). Agents read public pages; a page must never reach this PC or the owner's home
 * network (a router page, a local app). Every address is checked when the connection opens (so a DNS answer
 * that changes between check and connect is still caught), and again at each redirect.
 */
const PRIVATE = new BlockList();
for (const [net, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const)
	PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
	["::", 128],
	["::1", 128],
	["fc00::", 7],
	["fe80::", 10],
	["ff00::", 8],
	["64:ff9b::", 96],
	["2001:db8::", 32],
] as const)
	PRIVATE.addSubnet(net, bits, "ipv6");

/** A private, local, or special address (also an IPv4 address written as IPv6). */
export function isPrivateAddress(ip: string): boolean {
	const v = isIP(ip);
	if (v === 4) return PRIVATE.check(ip, "ipv4");
	if (v === 6) {
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
		if (mapped) return PRIVATE.check(mapped[1]!, "ipv4");
		return PRIVATE.check(ip, "ipv6");
	}
	return true; // not an address: refuse
}

export class WebError extends Error {}

export interface FetchOptions {
	/** Local origins a dev check may read ("http://127.0.0.1:5000"). Never set in a release build. */
	allowLocal?: ReadonlySet<string>;
	timeoutMs?: number;
	maxBytes?: number;
	maxRedirects?: number;
	/** For tests: the DNS lookup. */
	lookup?: typeof dnsLookup;
	/** Extra request headers (an API's Accept header, for example). */
	headers?: Record<string, string>;
}

export interface FetchResult {
	url: string;
	status: number;
	contentType: string;
	body: Buffer;
	truncated: boolean;
}

/** Checks the address itself: http or https, no user name or password, a normal port. */
export function checkWebUrl(raw: string, o: Pick<FetchOptions, "allowLocal"> = {}): URL {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		throw new WebError("That is not a web address.");
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") throw new WebError("Only http and https pages can be read.");
	if (u.username || u.password) throw new WebError("An address with a user name or password is not allowed.");
	if (o.allowLocal?.has(u.origin)) return u;
	const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) throw new WebError("Rozi reads only public web pages, not pages on this PC or your home network.");
	if (isIP(host) && isPrivateAddress(host)) throw new WebError("Rozi reads only public web pages, not pages on this PC or your home network.");
	if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) throw new WebError(`Port ${u.port} is not allowed. Rozi reads normal web pages only.`);
	return u;
}

/** A DNS lookup that refuses private answers: used for the connection itself. */
function publicLookup(base: typeof dnsLookup): LookupFunction {
	return ((hostname: string, options: object, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
		base(hostname, { ...options, all: true }, (err, addresses) => {
			if (err) return cb(err, "", 0);
			const list = addresses as LookupAddress[];
			const bad = list.find((a) => isPrivateAddress(a.address));
			if (bad || !list.length) return cb(Object.assign(new Error("private address"), { code: "EROZI_PRIVATE" }), "", 0);
			if ((options as { all?: boolean }).all) return cb(null, list);
			cb(null, list[0]!.address, list[0]!.family);
		});
	}) as LookupFunction;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

function once(u: URL, o: FetchOptions): Promise<IncomingMessage> {
	const local = o.allowLocal?.has(u.origin) ?? false;
	const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, {
		method: "GET",
		headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5", "accept-language": "en", "accept-encoding": "gzip, deflate, br", ...o.headers },
		...(local ? {} : { lookup: publicLookup(o.lookup ?? dnsLookup) }),
		timeout: o.timeoutMs ?? 20_000,
	});
	return new Promise((resolve, reject) => {
		req.on("response", resolve);
		req.on("timeout", () => req.destroy(new WebError("The page took too long to answer.")));
		req.on("error", (e: NodeJS.ErrnoException) =>
			reject(e.code === "EROZI_PRIVATE" ? new WebError("Rozi reads only public web pages, not pages on this PC or your home network.") : e instanceof WebError ? e : new WebError(`The page could not be reached (${e.code ?? e.message}).`)),
		);
		req.end();
	});
}

/** GET a public page: redirects followed (each one checked), size and time limited, gzip and brotli opened. */
export async function fetchPublic(raw: string, o: FetchOptions = {}): Promise<FetchResult> {
	const maxBytes = o.maxBytes ?? 3_000_000;
	let u = checkWebUrl(raw, o);
	for (let hop = 0; ; hop++) {
		const res = await once(u, o);
		const status = res.statusCode ?? 0;
		const loc = res.headers.location;
		if (status >= 300 && status < 400 && loc) {
			res.resume();
			if (hop >= (o.maxRedirects ?? 5)) throw new WebError("The page sent Rozi through too many redirects.");
			u = checkWebUrl(new URL(loc, u).href, o);
			continue;
		}
		const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
		const stream = enc === "gzip" ? res.pipe(createGunzip()) : enc === "br" ? res.pipe(createBrotliDecompress()) : enc === "deflate" ? res.pipe(createInflate()) : res;
		const chunks: Buffer[] = [];
		let size = 0;
		let truncated = false;
		await new Promise<void>((resolve, reject) => {
			stream.on("data", (c: Buffer) => {
				if (truncated) return;
				size += c.length;
				if (size > maxBytes) {
					truncated = true;
					chunks.push(c.subarray(0, c.length - (size - maxBytes)));
					res.destroy();
					return resolve();
				}
				chunks.push(c);
			});
			stream.on("end", resolve);
			stream.on("error", (e) => (truncated ? resolve() : reject(new WebError(`The page could not be read (${e.message}).`))));
			// The end of the (opened) stream, not of the raw answer: an unzip step still sends data after that.
			stream.on("close", resolve);
		});
		return { url: u.href, status, contentType: String(res.headers["content-type"] ?? ""), body: Buffer.concat(chunks), truncated };
	}
}
