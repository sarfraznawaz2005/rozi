import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createEarnings } from "../src/main/earnings/store";
import { createGumroad } from "../src/main/listings/gumroad";
import { checkRows, gumroadCurrency, parseDay, parseMoney, sourceUrlProblem } from "../src/shared/earnings/earnings";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

describe("money and dates are read by code (TASK-149)", () => {
	it("reads one clear amount with a currency mark; refuses guesses", () => {
		expect(parseMoney("$1,234.50")).toEqual({ minor: 123450, currency: "USD", negative: false });
		expect(parseMoney("USD 12")).toEqual({ minor: 1200, currency: "USD", negative: false });
		expect(parseMoney("-$4.25")).toEqual({ minor: 425, currency: "USD", negative: true });
		expect(parseMoney("Rs. 5,000")).toEqual({ minor: 500000, currency: "PKR", negative: false });
		expect(parseMoney("12.5 EUR")).toEqual({ minor: 1250, currency: "EUR", negative: false });
		expect(parseMoney("1,234")).toBeNull();
		expect(parseMoney("$12 and $5")).toBeNull();
		expect(parseMoney("¥500")).toBeNull();
		expect(gumroadCurrency("$")).toBe("USD");
		expect(gumroadCurrency("CA$")).toBeNull();
		expect(parseDay("2026-11-30T10:00:00Z")).toBe("2026-11-30");
		expect(parseDay("Nov 28, 2026")).toBe("2026-11-28");
		expect(parseDay("yesterday")).toBeNull();
	});
	it("a row must point at a real line and copy its numbers exactly; an invented or changed row fails", () => {
		const lines = ["Date Description Amount", "Nov 28, 2026 Payment for Fix WordPress menu (Project 4411) $45.00", "Nov 29, 2026 Project fee -$4.50", "Balance $40.50"];
		const ok = checkRows(lines, { rows: [{ line: 2, kind: "payment", amountText: "$45.00", dateText: "Nov 28, 2026", refText: "Project 4411" }, { line: 3, kind: "fee", amountText: "-$4.50", dateText: "Nov 29, 2026", refText: null }] });
		expect(ok.ok && ok.rows.map((r) => [r.minor, r.currency, r.day, r.kind])).toEqual([
			[4500, "USD", "2026-11-28", "payment"],
			[450, "USD", "2026-11-29", "fee"],
		]);
		const bad = checkRows(lines, { rows: [{ line: 2, kind: "payment", amountText: "$54.00", dateText: null, refText: null }, { line: 9, kind: "payment", amountText: "$100.00", dateText: null, refText: null }, { line: 3, kind: "fee", amountText: "-$4.50", dateText: "Dec 1, 2026", refText: null }] });
		expect(bad.ok).toBe(false);
		const p = !bad.ok ? bad.problems.join(" | ") : "";
		expect(p).toMatch(/"\$54.00" is not written on that line/);
		expect(p).toMatch(/Line 9 does not exist/);
		expect(p).toMatch(/date "Dec 1, 2026" is not written/);
	});
	it("a source address is https and holds no key or token", () => {
		expect(sourceUrlProblem("https://www.freelancer.com/payments/transactions")).toBeNull();
		expect(sourceUrlProblem("http://www.freelancer.com/x")).toMatch(/https/);
		expect(sourceUrlProblem("https://x.example/p?access_token=abc")).toMatch(/token/);
		expect(sourceUrlProblem("not a url")).toMatch(/full web address/);
	});
});

describe("Gumroad sales read (TASK-149)", () => {
	it("pages with page_key, keeps only the named fields (never the email), and names the missing scope", async () => {
		const calls: string[] = [];
		const sale = (id: string, extra = {}) => ({ id, email: "buyer@example.org", purchase_email: "buyer@example.org", full_name: "Ali Buyer", created_at: "2026-11-30T10:00:00Z", product_id: "p1", product_name: "Planner", price: 500, gumroad_fee: 65, currency_symbol: "$", refunded: false, partially_refunded: false, chargedback: false, disputed: false, order_id: 77, ...extra });
		const fetchFn = (async (url: string) => {
			calls.push(url);
			const page2 = url.includes("page_key=k2");
			return new Response(JSON.stringify({ success: true, sales: page2 ? [sale("s3", { refunded: true })] : [sale("s1"), sale("s2")], ...(page2 ? {} : { next_page_key: "k2" }) }), { status: 200 });
		}) as unknown as typeof fetch;
		const g = createGumroad({ token: async () => "t", base: "https://api.gumroad.example/v2", fetchFn });
		const p1 = await g.listSales();
		const p2 = await g.listSales(p1.nextPageKey!);
		expect(calls).toEqual(["https://api.gumroad.example/v2/sales", "https://api.gumroad.example/v2/sales?page_key=k2"]);
		expect(p1.sales.map((s) => s.id)).toEqual(["s1", "s2"]);
		expect(p2).toMatchObject({ nextPageKey: null, sales: [{ id: "s3", priceCents: 500, feeCents: 65, refunded: true, orderId: "77" }] });
		expect(JSON.stringify([p1, p2])).not.toMatch(/buyer@|Ali Buyer/);
		const denied = createGumroad({ token: async () => "t", base: "https://api.gumroad.example/v2", fetchFn: (async () => new Response(JSON.stringify({ success: false }), { status: 403 })) as unknown as typeof fetch });
		await expect(denied.listSales()).rejects.toThrow(/view_sales/);
	});
});

describe("earnings table rules (migration 26)", () => {
	it("one row per source; amounts never change; pasted rows wait for the owner once", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		open.push(d);
		await runMigrations(d, MIGRATIONS);
		const E = createEarnings({ getDb: () => d });
		const base = { sourceUrl: "https://api.gumroad.com/v2/sales/s1", platform: "gumroad", wayId: "gumroad", listingId: null, kind: "sale" as const, amountMinor: 500, currency: "USD", feeMinor: 65, occurredOn: "2026-11-30", label: "Planner", evidence: "{}", readBy: "Gumroad API" };
		const a = E.add({ ...base, sourceKind: "gumroad_api", sourceRef: "s1" });
		expect(a).toMatchObject({ status: "recorded", amountMinor: 500 });
		expect(E.add({ ...base, sourceKind: "gumroad_api", sourceRef: "s1", amountMinor: 900 })).toBeNull();
		expect(() => d.prepare("UPDATE earnings SET amount_minor = 1 WHERE id = ?").run(a!.id)).toThrow(/does not change/);
		expect(E.setFlags(a!.id, true, false)).toBe(true);
		expect(E.get(a!.id)).toMatchObject({ refunded: true, amountMinor: 500 });
		expect(() => d.prepare("INSERT INTO earnings (id, source_kind, source_ref, source_url, platform, kind, amount_minor, currency, evidence, status, read_by, created_at) VALUES ('x', 'paste', 'r', 'https://a.example', 'bank', 'payout', 1, 'USD', 'line', 'recorded', 't', 't')").run()).toThrow(/wait for the owner/);
		expect(() => d.prepare("INSERT INTO earnings (id, source_kind, source_ref, source_url, platform, kind, amount_minor, currency, evidence, status, read_by, created_at) VALUES ('y', 'paste', 'r2', 'https://a.example/?token=1', 'bank', 'payout', 1, 'USD', 'line', 'proposed', 't', 't')").run()).toThrow(/CHECK/);
		const p = E.add({ ...base, sourceKind: "paste", sourceRef: "h1", sourceUrl: "https://www.freelancer.com/payments", platform: "freelancer", kind: "payment", evidence: "Nov 28 Payment $45.00" });
		expect(p!.status).toBe("proposed");
		expect(E.records().map((r) => r.id)).toEqual([a!.id]);
		E.decide(p!.id, true);
		expect(() => E.decide(p!.id, false)).toThrow(/answered already/);
		expect(E.records()).toHaveLength(2);
	});
});
