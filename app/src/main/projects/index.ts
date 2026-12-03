import type { ProjectView } from "@shared/ipc/projects";
import { projectsChannels } from "@shared/ipc/projects";
import { builds } from "../builds";
import { db } from "../db/connection";
import { earnings } from "../earnings";
import { ideas } from "../ideas";
import { handle } from "../ipc/register";
import { listings } from "../listings";

/**
 * Projects (TASK-150): one read-only view per approved idea, from plan to publish. It reads the tables that hold
 * each step (ideas, plans, builds, build_outputs, listings, free_items, earnings) and the Activity Log for the history.
 * It stores nothing. Older plan versions and their approvals are in the history (a plan change makes a new version).
 */
type Step = ProjectView["steps"][number];

export function projects(): ProjectView[] {
	return ideas()
		.list(200)
		.filter((v) => v.status === "approved")
		.map((v): ProjectView => {
			const p = v.plan;
			const b = v.build;
			const out = b ? builds().outputOf(b.id) : null;
			const l = listings()
				.list()
				.filter((x) => x.ideaId === v.id)
				.sort((a, c) => c.createdAt.localeCompare(a.createdAt))[0];
			const earned = l ? earnings().countForListing(l.id) : 0;
			const step = (key: string, label: string, state: Step["state"], at: string | null = null, detail: string | null = null): Step => ({ key, label, state, at, detail });
			const steps: Step[] = [step("idea", "Idea approved", "done", v.decidedAt, v.approvedFailing ? "Approved although it failed a gate check." : null)];
			if (!p) steps.push(step("plan", "Plan", "waiting-owner", null, 'Ask the Planner for a plan on the Ideas page.'));
			else steps.push(step("plan", `Plan v${p.version} approved`, p.status === "approved" ? "done" : "waiting-owner", p.decidedAt, p.status === "approved" ? `Path: ${p.path === "builder" ? "Rozi writes it" : "build brief"}.` : "Read the plan and approve it on the Ideas page."));
			steps.push(step("build", "Build asked for", b ? "done" : p?.status === "approved" ? "waiting-owner" : "not-yet", b?.requestedAt ?? null));
			const path = b?.path ?? p?.path ?? null;
			if (path === "brief") {
				steps.push(step("made", "Build brief written", out ? "done" : b ? "waiting-owner" : "not-yet", out?.createdAt ?? null, b && !out ? "Start it on this page." : null));
				steps.push(step("brief-ok", "Brief approved by you", out?.approvedAt ? "done" : out ? "waiting-owner" : "not-yet", out?.approvedAt ?? null));
				steps.push(step("export", "Brief exported", out?.status === "exported" ? "done" : out?.approvedAt ? "waiting-owner" : "not-yet", out?.exportedAt ?? null, out?.status === "exported" ? "Your coding tool builds the app; then use Sell My App." : null));
			} else {
				steps.push(step("made", "Files written by the Builder", out ? "done" : b ? "waiting-owner" : "not-yet", out?.createdAt ?? null, b && !out ? "Start it on this page." : null));
			}
			// A brief is built by the owner's coding tool first: the listing waits until the brief is exported.
			const readyToList = path === "brief" ? out?.status === "exported" : !!out;
			steps.push(step("listing", "Store listing written", l ? "done" : readyToList ? "waiting-owner" : "not-yet", l?.createdAt ?? null, !l && readyToList ? "Ask the Creator for a listing on the Ideas page." : null));
			steps.push(step("draft", "Unpublished Gumroad draft", l?.pushedAt ? "done" : l ? "waiting-owner" : "not-yet", l?.pushedAt ?? null));
			steps.push(step("live-ok", "Going live approved by you", l?.approvedAt ? "done" : l?.pushedAt ? "waiting-owner" : "not-yet", l?.approvedAt ?? null));
			steps.push(step("live", "Live on Gumroad", l?.status === "live" ? "done" : l?.approvedAt ? "waiting-rozi" : "not-yet", l?.liveAt ?? null));
			const f = l?.freeItem;
			steps.push(step("share", "Free item shared by you", f?.status === "shared" ? "done" : f?.status === "waiting" ? "waiting-owner" : f ? "skipped" : "not-yet", f?.answeredAt ?? null));
			steps.push(step("earning", "First earning recorded", earned ? "done" : l?.status === "live" ? "waiting-rozi" : "not-yet", null, earned ? `${earned} recorded.` : null));

			const approvals: ProjectView["approvals"] = [{ what: "Idea", at: v.decidedAt ?? "", note: v.decidedNote }];
			if (p?.status === "approved" && p.decidedAt) approvals.push({ what: `Plan v${p.version}`, at: p.decidedAt, note: null });
			if (out?.approvedAt) approvals.push({ what: "Build brief (exact files)", at: out.approvedAt, note: null });
			if (l?.approvedAt) approvals.push({ what: "Going live on Gumroad", at: l.approvedAt, note: null });

			const refs = [v.id, b?.id, l?.id, out?.id].filter((x): x is string => !!x);
			const history = db()
				.prepare(`SELECT at, actor, summary FROM activity WHERE ref IN (${refs.map(() => "?").join(", ")}) ORDER BY at DESC, rowid DESC LIMIT 60`)
				.all(...refs) as { at: string; actor: string; summary: string }[];
			return { ideaId: v.id, title: v.title, way: v.wayName, path, buildId: b?.id ?? null, steps, approvals: approvals.filter((a) => a.at), history: history.map((h) => ({ at: h.at, actor: h.actor, summary: h.summary })), earnings: { recorded: earned } };
		});
}

export function registerProjectsIpc(): void {
	handle(projectsChannels.list, () => projects());
}
