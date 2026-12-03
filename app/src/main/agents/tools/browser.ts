import { writeFile } from "node:fs/promises";
import { relative } from "node:path";
import { z } from "zod";
import { SITE_ID_RE } from "@shared/browser/sites";
import { defineTool, type ToolDef } from "./registry";
import { newFileInWorkdir } from "./write-document";

/**
 * Page tools (TASK-119). The agent works on one site's page in the owner's Chrome, through main:
 * - browser_open: a page on the site (other sites are refused);
 * - browser_snapshot: the page as an accessibility tree, with refs like [ref=e12] (small: cut at 12,000 characters);
 * - browser_click / browser_type: one element by its ref and its name. Each one waits for the owner's yes;
 * - browser_screenshot: a PNG in the work folder.
 * Page text is outside content: it taints the run (shell commands then ask first).
 *
 * Phase 6B: a run gets these tools only when its task names websites (its domain list, TASK-122). Code stops the
 * agent at sign-in, captcha, 2FA, ID, tax, bank, card and purchase pages and hands the page to the owner (TASK-123,
 * TASK-124).
 */
export const BROWSER_TOOLS = ["browser_open", "browser_snapshot", "browser_click", "browser_type", "browser_screenshot"] as const;

export type BrowserCall = (op: "goto" | "snapshot" | "click" | "type" | "screenshot", site: string, args: Record<string, unknown>) => Promise<unknown>;

const Site = z.string().regex(SITE_ID_RE).describe("The website's id, as the task names it.");
const Ref = z.string().regex(/^(?:f\d+)?e\d+$/).describe("The element's ref from the last snapshot, like e12.");
const Name = z.string().trim().min(1).max(120).describe("The element's name as the snapshot shows it, like the button text.");
const source = (i: { site: string }) => `browser:${i.site}`;

const OpenInput = z.object({ site: Site, url: z.string().max(2000).describe("A full address on the same site.") });
const SnapInput = z.object({ site: Site, depth: z.number().int().min(1).max(40).optional().describe("Only this many levels of the page tree.") });
const ClickInput = z.object({ site: Site, ref: Ref, name: Name });
const TypeInput = z.object({ site: Site, ref: Ref, name: Name, text: z.string().max(5_000).describe("The text to put in the field. It replaces what is there.") });
const ShotInput = z.object({ site: Site, path: z.string().min(1).max(200).describe("A .png file name in the work folder.") });

/** A page action can wait for the owner (hand-off, TASK-124): up to 30 minutes, plus the action itself. */
const WAIT_MS = 32 * 60_000;

export function browserTools(call: BrowserCall): ToolDef[] {
	return [
		defineTool({
			name: "browser_open",
			description: "Opens a page of a website in the owner's browser. Only the site's own pages open. Then use browser_snapshot to read it.",
			input: OpenInput,
			approval: "none",
			timeoutMs: WAIT_MS,
			untrustedOutput: { source },
			handler: async (i) => call("goto", i.site, { url: i.url }),
		}),
		defineTool({
			name: "browser_snapshot",
			description: "Reads the open page as a tree of elements with refs like [ref=e12]. Use the refs with browser_click and browser_type. Take a new snapshot after the page changes.",
			input: SnapInput,
			approval: "none",
			timeoutMs: WAIT_MS,
			untrustedOutput: { source },
			handler: async (i) => {
				const r = (await call("snapshot", i.site, i.depth ? { depth: i.depth } : {})) as { url: string; title: string; text?: string; cut?: boolean; handedOver?: string };
				// The page was a stop and the owner took over (TASK-124): no snapshot of that page; the agent takes a new one.
				if (r.handedOver) return { url: r.url, title: r.title, handedOver: r.handedOver };
				return { url: r.url, title: r.title, snapshot: r.text, ...(r.cut ? { note: "The page is long: the snapshot was cut. Use depth for a smaller one." } : {}) };
			},
		}),
		defineTool({
			name: "browser_click",
			description: "Clicks one element of the open page, by its ref and its name. The owner approves each click.",
			input: ClickInput,
			approval: "owner",
			timeoutMs: WAIT_MS,
			untrustedOutput: { source },
			handler: async (i) => call("click", i.site, { ref: i.ref, name: i.name }),
		}),
		defineTool({
			name: "browser_type",
			description: "Puts text in one field of the open page, by its ref and its name. Never a password: the owner signs in. The owner approves each one.",
			input: TypeInput,
			approval: "owner",
			timeoutMs: WAIT_MS,
			untrustedOutput: { source },
			handler: async (i) => call("type", i.site, { ref: i.ref, name: i.name, text: i.text }),
		}),
		defineTool({
			name: "browser_screenshot",
			description: "Saves a picture of the open page as a .png file in the work folder.",
			input: ShotInput,
			approval: "none",
			timeoutMs: WAIT_MS,
			artifact: true,
			handler: async (i, ctx) => {
				if (!ctx.workdir) throw new Error("This run has no work folder.");
				const shot = (await call("screenshot", i.site, {})) as { base64?: string; handedOver?: string };
				if (shot.handedOver || !shot.base64) return { saved: null, handedOver: shot.handedOver ?? "No picture was taken.", note: "Take the screenshot again if you still need it." };
				const file = await newFileInWorkdir(ctx.workdir, i.path, ".png");
				const base64 = shot.base64;
				const bytes = Buffer.from(base64, "base64");
				await writeFile(file, bytes);
				return { saved: relative(ctx.workdir, file).replaceAll("\\", "/"), bytes: bytes.length };
			},
		}),
	] as ToolDef[];
}
