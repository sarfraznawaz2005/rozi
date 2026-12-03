import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ALL_NAV, NAV } from "../src/renderer/src/components/layout/nav";

const PLAN_PAGES = [
	"Dashboard", "Approvals", "Needs You", "Email Inbox", "Earning Ways", "Local Services", "Job Leads", "Ideas", "Projects",
	"Sell My App", "Schedules", "Activity Log", "Earnings", "Credentials", "Agents and Budget", "AI Providers", "Settings",
];

describe("pages", () => {
	it("every page in PLAN section 9 is in the sidebar", () => {
		expect(ALL_NAV.map((i) => i.label).sort()).toEqual([...PLAN_PAGES].sort());
	});

	it("every sidebar page has a route, and every route except /setup is in the sidebar", () => {
		const src = readFileSync(new URL("../src/renderer/src/router.tsx", import.meta.url), "utf8");
		const routes = [...src.matchAll(/page\('([^']+)'/g)].map((m) => m[1]);
		expect(routes.filter((r) => r !== "/setup").sort()).toEqual(ALL_NAV.map((i) => i.to).sort());
		expect(routes).toContain("/setup");
	});

	it("paths and labels are unique, and each page names its build phase", () => {
		expect(new Set(ALL_NAV.map((i) => i.to)).size).toBe(ALL_NAV.length);
		expect(new Set(ALL_NAV.map((i) => i.label)).size).toBe(ALL_NAV.length);
		for (const i of ALL_NAV) expect(i.phase).toBeGreaterThanOrEqual(1);
		expect(NAV.length).toBeGreaterThan(1);
	});
});
