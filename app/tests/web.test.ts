import { createServer, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkWebUrl, fetchPublic, isPrivateAddress } from "../src/main/web/net";
import { cut, htmlToMarkdown, needsJavaScript } from "../src/main/web/read";
import { createSearch, NOT_SET } from "../src/main/web/search";
import { WEB_TOOLS } from "../src/main/agents/tools/web";
import { builtInTools } from "../src/main/agents/worker/worker";

describe("public web only (TASK-120)", () => {
	it("private, local and special addresses are refused", () => {
		for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:192.168.1.1", "224.0.0.1"]) expect(isPrivateAddress(ip), ip).toBe(true);
		for (const ip of ["8.8.8.8", "104.16.1.1", "2606:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
	});

	it("only plain public http(s) addresses", () => {
		for (const u of ["file:///C:/x", "ftp://a.example/", "http://localhost/", "http://router.local/", "http://192.168.1.1/", "http://[::1]/", "http://user:pw@a.example/", "https://a.example:22/", "not a url"]) expect(() => checkWebUrl(u), u).toThrow();
		expect(checkWebUrl("https://www.example.com/a?b=1").host).toBe("www.example.com");
		expect(checkWebUrl("http://127.0.0.1:5000/x", { allowLocal: new Set(["http://127.0.0.1:5000"]) }).port).toBe("5000");
	});

	it("a name that answers with a private address is refused at connect time", async () => {
		const lookup = ((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: "127.0.0.1", family: 4 }])) as never;
		await expect(fetchPublic("http://rebind.example/", { lookup })).rejects.toThrow(/only public web pages/);
	});
});

describe("fetch and read (TASK-120)", () => {
	let server: Server;
	let origin = "";
	const allow = () => ({ allowLocal: new Set([origin]) });
	const ARTICLE = `<html><head><title>Payout guide</title></head><body><nav><a href="/">Home</a> Menu Login</nav>
		<article><h1>How payouts work</h1><p>Sellers in Pakistan get paid by bank transfer after a 14 day hold. The minimum payout is $10. Fees are 2% for each transfer and the bank may add its own fee.</p>
		<h2>Steps</h2><ul><li>Add a bank account in settings.</li><li>Wait for the first sale to clear.</li></ul><p>Read <a href="/fees">the fee page</a> for more. ${"More text about payouts so Readability keeps the article. ".repeat(6)}</p>
		<script>alert(1)</script><img src="x.png" alt="banner"></article><footer>Copyright footer links</footer></body></html>`;
	beforeAll(async () => {
		server = createServer((req, res) => {
			if (req.url === "/article") {
				res.setHeader("content-type", "text/html; charset=utf-8");
				return res.end(ARTICLE);
			}
			if (req.url === "/gz") {
				res.setHeader("content-type", "text/html");
				res.setHeader("content-encoding", "gzip");
				return res.end(gzipSync(ARTICLE));
			}
			if (req.url === "/to-private") {
				res.statusCode = 302;
				res.setHeader("location", "http://192.168.1.1/admin");
				return res.end();
			}
			if (req.url === "/big") return res.end("x".repeat(50_000));
			res.statusCode = 404;
			res.end();
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});
	afterAll(() => server.close());

	it("an article page becomes clean Markdown: headings and lists kept; menus, scripts and images gone; links absolute", async () => {
		const r = await fetchPublic(`${origin}/article`, allow());
		const page = htmlToMarkdown(r.body.toString(), r.url);
		expect(page.article).toBe(true);
		expect(page.title).toMatch(/Payout guide|How payouts work/);
		expect(page.markdown).toMatch(/## Steps/);
		expect(page.markdown).toMatch(/-\s+Add a bank account in settings\./);
		expect(page.markdown).toContain(`[the fee page](${origin}/fees)`);
		expect(page.markdown).not.toMatch(/alert\(1\)|banner|Copyright footer|Menu Login/);
	});

	it("gzip is opened; a redirect to a private address is refused; size is limited", async () => {
		expect((await fetchPublic(`${origin}/gz`, allow())).body.toString()).toContain("How payouts work");
		await expect(fetchPublic(`${origin}/to-private`, allow())).rejects.toThrow(/only public web pages/);
		const big = await fetchPublic(`${origin}/big`, { ...allow(), maxBytes: 1000 });
		expect(big.body.length).toBe(1000);
		expect(big.truncated).toBe(true);
	});

	it("a JavaScript-only page is detected; long text is cut at a line", () => {
		const shell = '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script><noscript>You need to enable JavaScript to run this app.</noscript></body></html>';
		expect(needsJavaScript(shell, htmlToMarkdown(shell, "https://a.example/"))).toBe(true);
		expect(needsJavaScript(ARTICLE, htmlToMarkdown(ARTICLE, "https://a.example/"))).toBe(false);
		const c = cut(`${"line of text\n".repeat(2000)}`, 1000);
		expect(c.cut).toBe(true);
		expect(c.text.length).toBeLessThanOrEqual(1000);
		expect(c.text.endsWith("text")).toBe(true);
	});
});

describe("web search (TASK-121)", () => {
	const setup = (respond: (url: string, init: RequestInit) => Response) => {
		const store = new Map<string, unknown>();
		const calls: { url: string; init: RequestInit }[] = [];
		const s = createSearch({
			settings: { get: <T>(k: string) => store.get(k) as T | undefined, set: (k, v) => void store.set(k, v), remove: (k) => store.delete(k) },
			keystore: { seal: async (p) => new TextEncoder().encode(`sealed:${p}`), open: async (b) => new TextDecoder().decode(b ?? new Uint8Array()).replace(/^sealed:/, "") },
			fetch: (async (url: string | URL, init?: RequestInit) => {
				calls.push({ url: String(url), init: init ?? {} });
				return respond(String(url), init ?? {});
			}) as typeof fetch,
			now: () => new Date(2026, 11, 2, 10),
		});
		return { s, store, calls };
	};
	const ok = () => Response.json({ results: [{ title: "Payout methods", url: "https://a.example/p", content: "Bank transfer and Payoneer." }, { title: "bad", url: "javascript:x", content: "" }] });

	it("without a key it fails clearly; nothing is sent", async () => {
		const { s, calls } = setup(ok);
		await expect(s.search("payout methods")).rejects.toThrow(NOT_SET);
		await s.save({ provider: "tavily" });
		await expect(s.search("payout methods")).rejects.toThrow(NOT_SET);
		expect(calls).toHaveLength(0);
	});

	it("with a key: the key is sealed, sent only as a Bearer header, and results come back clean", async () => {
		const { s, store, calls } = setup(ok);
		const v = await s.save({ provider: "tavily", apiKey: "tvly-secret-123" });
		expect(v).toMatchObject({ provider: "tavily", hasKey: true, usedToday: 0 });
		expect(JSON.stringify(v)).not.toContain("tvly-secret-123");
		expect(String(store.get("web.search.key"))).not.toContain("tvly-secret-123");
		const r = await s.search("  payout   methods ", 3);
		expect(r).toEqual([{ title: "Payout methods", url: "https://a.example/p", snippet: "Bank transfer and Payoneer." }]);
		expect(calls[0]!.url).toBe("https://api.tavily.com/search");
		expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tvly-secret-123");
		expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ query: "payout methods", max_results: 3 });
		expect(String(calls[0]!.init.body)).not.toContain("tvly-secret");
		expect(s.view().usedToday).toBe(1);
	});

	it("a wrong key, a plan limit and the day's limit say so", async () => {
		let status = 401;
		const { s } = setup(() => new Response("{}", { status }));
		await s.save({ provider: "tavily", apiKey: "tvly-x", dailyLimit: 3 });
		await expect(s.search("a b")).rejects.toThrow(/refused the key \(401\)/);
		status = 432;
		await expect(s.search("a b")).rejects.toThrow(/plan limit/);
		status = 200;
		await s.search("a b"); // the 3rd search of the day
		await expect(s.search("a b")).rejects.toThrow(/did 3 web searches today/);
	});

	it("SearXNG: the owner's own address, JSON format", async () => {
		const { s, calls } = setup(() => Response.json({ results: [{ title: "T", url: "https://b.example/", content: "C" }] }));
		await s.save({ provider: "searxng", url: "http://127.0.0.1:8888" });
		expect(await s.search("hello world")).toEqual([{ title: "T", url: "https://b.example/", snippet: "C" }]);
		expect(calls[0]!.url).toBe("http://127.0.0.1:8888/search?q=hello+world&format=json");
	});
});

describe("web tools (Epic 6C)", () => {
	it("exist only with the web link, need no yes, and their output is untrusted", () => {
		expect(builtInTools({ mode: () => "off", readSkill: async () => "" }).map((d) => d.name)).not.toContain("web_read");
		const tools = builtInTools({ mode: () => "off", readSkill: async () => "", useWeb: async () => [] }).filter((d) => (WEB_TOOLS as readonly string[]).includes(d.name));
		expect(tools.map((d) => d.name)).toEqual([...WEB_TOOLS]);
		for (const d of tools) {
			expect(d.approval).toBe("none");
			expect(d.untrustedOutput).toBeTruthy();
		}
	});
});
