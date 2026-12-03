import { randomUUID } from "node:crypto";
import { countryGate, readinessOf, Way, WayCountry, type GateSettings, type ReadinessItem, type WayGate, type WaySeed } from "@shared/ways/catalog";
import { quickGate, type QuickGateResult } from "@shared/ways/quick-gate";
import { scamCheck, type ScamHit } from "@shared/scam/guard";
import { compareRules, recheckDue, RuleFacts, storedRules, type RuleChange } from "@shared/ways/recheck";
import { checkEvidence, countryName, normalizeText, siteDomain, trustedFacts, PolicyCheckView, type EvidenceChecked, type PolicySubmit, type WaySubmit } from "@shared/ways/policy";
import type { Db } from "../db/connection";

/**
 * Earning ways catalog in the database (TASK-105 to 107). See src/shared/ways/catalog.ts for the rules.
 * - seed(): inserts the seed ways that are missing. An existing way is never changed, so the owner's
 *   switch and test answers survive a restart and a new app version.
 * - A way runs only when it is on AND it passes the country and payout gate now (WayGate.active).
 * - The database also refuses to turn on a way with no verified or reported country, or a hidden way.
 */

export class WayError extends Error {}

export interface WayView {
	way: Way;
	gate: WayGate;
	quick: QuickGateResult;
	readiness: { items: ReadinessItem[]; ready: boolean; left: number };
	recheckDue: boolean;
}

export interface RecheckResult {
	id: string;
	outcome: "same" | "changed";
	found: RuleFacts;
	before: RuleFacts;
	changes: RuleChange[];
	/** Scam Guard signs in the pasted text (TASK-115). Shown to the owner; they do not change the way. */
	warnings: ScamHit[];
}

type Row = Record<string, unknown>;

/** A page the run read with web_read: the address asked, the final address, and the text the agent got. */
export interface ReadPage {
	urls: string[];
	text: string;
}

export interface PolicyResult {
	id: string;
	outcome: "same" | "changed" | "blocked";
	found: RuleFacts;
	changes: RuleChange[];
	evidence: EvidenceChecked[];
	/** Plain words for the agent and the owner. */
	message: string;
}

export interface FoundResult {
	/** added: a new way, off. existing: evidence stored on a way already in the list. refused: nothing stored. */
	outcome: "added" | "existing" | "refused";
	wayId: string | null;
	evidence: EvidenceChecked[];
	message: string;
}

const flatReads = (reads: ReadPage[]) => reads.flatMap((r) => r.urls.map((url) => ({ url, text: r.text })));
const slug = (name: string) =>
	name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 50) || "way";
const sameName = (a: string, b: string) => normalizeText(a).replace(/[^a-z0-9]/g, "") === normalizeText(b).replace(/[^a-z0-9]/g, "");

export function createWays(deps: { getDb: () => Db; now?: () => Date; onChange?: () => void }) {
	const now = () => deps.now?.() ?? new Date();
	const d = () => deps.getDb();

	const countriesOf = (id: string): WayCountry[] =>
		(d().prepare("SELECT * FROM way_countries WHERE way_id = ? ORDER BY country").all(id) as Row[]).map((r) =>
			WayCountry.parse({
				country: r.country,
				status: r.status,
				methods: JSON.parse(String(r.methods)),
				evidenceUrl: r.evidence_url ?? null,
				evidenceNote: r.evidence_note ?? null,
				checkedOn: r.checked_on ?? null,
				reason: r.reason,
			}),
		);

	const toWay = (r: Row): Way =>
		Way.parse({
			id: r.id,
			name: r.name,
			category: r.category,
			summary: r.summary,
			agentDoes: r.agent_does ?? null,
			ownerDoes: r.owner_does ?? null,
			aiPolicy: r.ai_policy,
			botPolicy: r.bot_policy,
			api: r.api ?? null,
			cost: r.cost ?? null,
			humanSteps: JSON.parse(String(r.human_steps)),
			facts: JSON.parse(String(r.facts)),
			needsAiImages: r.needs_ai_images === 1,
			hidden: r.hidden === 1,
			enabled: r.enabled === 1,
			state: r.state,
			stateReason: r.state_reason ?? null,
			enabledAt: r.enabled_at ?? null,
			readiness: JSON.parse(String(r.readiness)),
			recheckedAt: r.rechecked_at ?? null,
			recheckAskedAt: r.recheck_asked_at ?? null,
			source: r.source,
			website: r.website ?? null,
			testRequestedAt: r.test_requested_at ?? null,
			countries: countriesOf(String(r.id)),
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		});

	const get = (id: string): Way | null => {
		const r = d().prepare("SELECT * FROM ways WHERE id = ?").get(id) as Row | undefined;
		return r ? toWay(r) : null;
	};
	const must = (id: string): Way => {
		const w = get(id);
		if (!w) throw new WayError(`No way "${id}".`);
		return w;
	};
	const view = (w: Way, s: GateSettings): WayView => {
		const gate = countryGate(w, s);
		return {
			way: w,
			gate,
			// The AI rule comes from ai_policy, the one place a recheck updates.
			quick: quickGate({ ...w.facts, aiRule: w.aiPolicy, needsAiImages: w.needsAiImages, aiImagesOn: s.aiImages }, now()),
			readiness: readinessOf(w, gate),
			recheckDue: recheckDue(w, now()),
		};
	};
	const touch = (id: string, sql: string, ...args: (string | number | null)[]) => {
		d().prepare(`UPDATE ways SET ${sql}, updated_at = ? WHERE id = ?`).run(...args, now().toISOString(), id);
		deps.onChange?.();
	};

	function setCountry(id: string, country: string, patch: Partial<Pick<WayCountry, "status" | "reason" | "evidenceNote" | "checkedOn">>) {
		const t = now().toISOString();
		d()
			.prepare(
				`UPDATE way_countries SET status = COALESCE(?, status), reason = COALESCE(?, reason), evidence_note = COALESCE(?, evidence_note),
				 checked_on = COALESCE(?, checked_on), updated_at = ? WHERE way_id = ? AND country = ?`,
			)
			.run(patch.status ?? null, patch.reason ?? null, patch.evidenceNote ?? null, patch.checkedOn ?? null, t, id, country);
	}

	const knownWays = (): { id: string; name: string; website: string | null }[] =>
		(d().prepare("SELECT id, name, website FROM ways").all() as Row[]).map((r) => ({ id: String(r.id), name: String(r.name), website: (r.website as string | null) ?? null }));

	return {
		get,

		/** Inserts the seed ways that are missing. Returns how many were added. Never changes an existing way. */
		seed(ways: WaySeed[]): number {
			const t = now().toISOString();
			const insWay = d().prepare(
				`INSERT OR IGNORE INTO ways (id, name, category, summary, agent_does, owner_does, ai_policy, bot_policy, api, cost, human_steps, facts,
				 needs_ai_images, hidden, enabled, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'seed', ?, ?)`,
			);
			const insCountry = d().prepare(
				// Plain INSERT: it only runs for a way that was just added, and a bad row must fail loudly, not vanish.
				`INSERT INTO way_countries (way_id, country, status, methods, evidence_url, evidence_note, checked_on, reason, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			let added = 0;
			d().exec("BEGIN");
			try {
				for (const w of ways) {
					const r = insWay.run(w.id, w.name, w.category, w.summary, w.agentDoes, w.ownerDoes, w.aiPolicy, w.botPolicy, w.api, w.cost, JSON.stringify(w.humanSteps), JSON.stringify(w.facts), w.needsAiImages ? 1 : 0, w.hidden ? 1 : 0, t, t);
					if (Number(r.changes) === 0) continue;
					added++;
					for (const c of w.countries) insCountry.run(w.id, c.country, c.status, JSON.stringify(c.methods), c.evidenceUrl, c.evidenceNote, c.checkedOn, c.reason, t, t);
				}
				d().exec("COMMIT");
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
			if (added) deps.onChange?.();
			return added;
		},

		/** Every way with its gate for these settings. */
		list(s: GateSettings): WayView[] {
			return (d().prepare("SELECT * FROM ways ORDER BY name COLLATE NOCASE").all() as Row[]).map((r) => view(toWay(r), s));
		},

		view: (id: string, s: GateSettings) => view(must(id), s),

		/** The owner's switch. On needs a verified or reported way that shows for the owner's country and payout. */
		setEnabled(id: string, on: boolean, s: GateSettings): WayView {
			const w = must(id);
			if (on) {
				if (w.state === "retired") throw new WayError(`${w.name} is retired. Bring it back first.`);
				const g = countryGate(w, s);
				if (!g.canEnable) throw new WayError(`${w.name} cannot be turned on. ${g.reason}`);
			}
			// enabled_at starts the 30 days to the first rule recheck.
			if (on && !w.enabled) touch(id, "enabled = 1, enabled_at = ?", now().toISOString());
			else if (!on) touch(id, "enabled = 0");
			return view(must(id), s);
		},

		/** Pause: the way stays on, but nothing runs. Resume: it runs again. */
		setPaused(id: string, paused: boolean, reason: string | null, s: GateSettings): WayView {
			const w = must(id);
			if (w.state === "retired") throw new WayError(`${w.name} is retired. Bring it back first.`);
			touch(id, "state = ?, state_reason = ?", paused ? "paused" : "active", paused ? (reason ?? "Paused by you.") : null);
			return view(must(id), s);
		},

		/**
		 * The owner's link to the site's official payout page (gate rule 6). Saving one sets the route to "evidence";
		 * clearing it leaves no link, so rule 6 fails again. https only.
		 */
		setPayoutLink(id: string, url: string | null, s: GateSettings): WayView {
			const w = must(id);
			const clean = url?.trim() || null;
			if (clean && !/^https:\/\/[^\s/]+\.[^\s]+$/i.test(clean)) throw new WayError("The payout page link must start with https:// and have no spaces.");
			const facts = { ...(w.facts as Record<string, unknown>) };
			if (clean) {
				facts["route"] = "evidence";
				facts["evidenceUrl"] = clean;
			} else delete facts["evidenceUrl"];
			touch(id, "facts = ?", JSON.stringify(facts));
			return view(must(id), s);
		},

		/** Retire: off for good, for a way that earns nothing. It stays in the list, so the seed does not add it again. Restore brings it back, off. */
		setRetired(id: string, retired: boolean, reason: string | null, s: GateSettings): WayView {
			must(id);
			if (retired) touch(id, "enabled = 0, state = 'retired', state_reason = ?", reason ?? "Retired by you.");
			else touch(id, "state = 'active', state_reason = NULL");
			return view(must(id), s);
		},

		/** The owner ticks or unticks one of the way's own steps (payout readiness). */
		tickStep(id: string, step: string, done: boolean, s: GateSettings): WayView {
			const w = must(id);
			if (!w.humanSteps.includes(step)) throw new WayError(`"${step}" is not a step of ${w.name}.`);
			const next = { ...w.readiness };
			if (done) next[step] = now().toISOString().slice(0, 10);
			else delete next[step];
			touch(id, "readiness = ?", JSON.stringify(next));
			return view(must(id), s);
		},

		/** Ways whose monthly rule recheck is due and that were not asked yet this time. Marks them asked. */
		takeNewDue(): Way[] {
			const out: Way[] = [];
			for (const r of d().prepare("SELECT * FROM ways WHERE enabled = 1 AND state <> 'retired'").all() as Row[]) {
				const w = toWay(r);
				if (!recheckDue(w, now())) continue;
				const since = w.recheckedAt ?? w.enabledAt ?? "";
				if (w.recheckAskedAt && w.recheckAskedAt >= since) continue;
				d().prepare("UPDATE ways SET recheck_asked_at = ? WHERE id = ?").run(now().toISOString(), w.id);
				out.push(get(w.id)!);
			}
			return out;
		},

		/**
		 * Records one rule recheck from text the owner pasted, read by `read` (an AI with no tools). A change pauses
		 * the way and makes the read rules the stored rules, so the next month compares with them.
		 */
		async recheck(id: string, pasted: string, country: string | null, read: (pasted: string, way: Way) => Promise<{ facts: RuleFacts; by: string }>): Promise<RecheckResult> {
			const w = must(id);
			const text = pasted.trim();
			if (text.length < 40) throw new WayError("Paste the site's payout and AI rule text (at least a few lines).");
			if (text.length > 40_000) throw new WayError("The text is too long. Paste only the payout and AI rule parts (40,000 characters at most).");
			const { facts, by } = await read(text, w);
			const found = RuleFacts.parse(facts);
			const before = storedRules(w, country);
			const changes = compareRules(before, found);
			// Scam Guard (TASK-115): warnings only. A pay-first rule is paused by the AI-read upfront cost (a change);
			// a scam "change" has no stored state, so the same text would pause the way again every month.
			const scam = scamCheck(text);
			const outcome = changes.length ? "changed" : "same";
			const rid = randomUUID();
			const t = now().toISOString();
			d().exec("BEGIN");
			try {
				d().prepare("INSERT INTO way_rechecks (id, way_id, pasted, found, before, changes, outcome, checked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(rid, id, text, JSON.stringify(found), JSON.stringify(before), JSON.stringify(changes), outcome, by, t);
				d().prepare("UPDATE ways SET rechecked_at = ?, recheck_asked_at = NULL, updated_at = ? WHERE id = ?").run(t, t, id);
				if (changes.length) {
					const facts2 = { ...(w.facts as Record<string, unknown>) };
					if (found.payoutMinimumUsd !== null) facts2["payoutMinimum"] = found.payoutMinimumUsd;
					if (found.payoutDaysWorst !== null) facts2["payoutDaysWorst"] = found.payoutDaysWorst;
					if (found.upfrontCostUsd !== null) facts2["upfrontCost"] = found.upfrontCostUsd;
					const ai = found.aiRule === "unknown" ? w.aiPolicy : found.aiRule;
					const why = `Rules changed (${t.slice(0, 10)}): ${changes.map((c) => c.text).join(" ")} Check them, then resume or retire it.`;
					d().prepare("UPDATE ways SET facts = ?, ai_policy = ?, state = CASE WHEN state = 'retired' THEN state ELSE 'paused' END, state_reason = ? WHERE id = ?").run(JSON.stringify(facts2), ai, why.slice(0, 1000), id);
				}
				d().exec("COMMIT");
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
			deps.onChange?.();
			return { id: rid, outcome, found, before, changes, warnings: scam.hits };
		},

		/** The last rechecks of a way, newest first. */
		rechecks(id: string, limit = 5): { at: string; outcome: string; changes: RuleChange[]; by: string }[] {
			return (d().prepare("SELECT * FROM way_rechecks WHERE way_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(id, limit) as Row[]).map((r) => ({
				at: String(r.created_at),
				outcome: String(r.outcome),
				changes: JSON.parse(String(r.changes)),
				by: String(r.checked_by),
			}));
		},

		/**
		 * Policy Checker (TASK-128). Stores one agent check of a way's site terms and country payout. Code keeps a
		 * fact only with a quote found on a page the same run read; the rest is unknown. Bad news acts at once
		 * (no payout for the country blocks the country row; any change pauses a way that is on). Good news never
		 * turns a way on and never lifts a block: an unknown AI rule stays a block (quick gate rule 7).
		 */
		recordPolicy(id: string, country: string, runId: string | null, submit: PolicySubmit, reads: ReadPage[], by: string): PolicyResult {
			const w = must(id);
			const evidence = checkEvidence(submit.evidence, flatReads(reads), country);
			const found = trustedFacts(submit.facts, evidence);
			const before = storedRules(w, country);
			const changes = compareRules(before, found);
			const ai = found.aiRule === "unknown" ? w.aiPolicy : found.aiRule;
			const row = w.countries.find((c) => c.country === country);
			const noPay = found.paysCountry === "no";
			const outcome: PolicyResult["outcome"] = noPay || ai === "banned" || ai === "unknown" ? "blocked" : changes.length ? "changed" : "same";
			const okCount = evidence.filter((e) => e.ok).length;
			const t = now().toISOString();
			const day = t.slice(0, 10);
			const why = [
				noPay ? `The site does not pay people in ${countryName(country)}.` : null,
				ai === "banned" ? "The site bans AI-made work." : null,
				ai === "unknown" ? "The AI rule is still unknown, so the way stays blocked (quick gate rule 7)." : null,
				changes.length ? `Changes: ${changes.map((c) => c.text).join(" ")}` : null,
			].filter(Boolean);
			const summary = `${submit.summary.trim()} [Rozi: ${okCount} of ${evidence.length} quotes found on pages read; ${why.length ? why.join(" ") : "no change."}]`.slice(0, 2000);
			// The website is kept only when a checked quote came from the same site (the model cannot just name one).
			const dom = siteDomain(submit.website);
			const website = dom && evidence.some((e) => e.ok && siteDomain(e.url) === dom) && /^https?:\/\//.test(submit.website) ? submit.website : null;
			const rid = randomUUID();
			d().exec("BEGIN");
			try {
				d()
					.prepare("INSERT INTO way_policy_checks (id, way_id, kind, country, run_id, found, evidence, changes, outcome, summary, checked_by, created_at) VALUES (?, ?, 'check', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
					.run(rid, id, country, runId, JSON.stringify(found), JSON.stringify(evidence), JSON.stringify(changes), outcome, summary, by, t);
				// Known facts with a checked quote are stored (an unknown never overwrites a known value).
				const facts2 = { ...(w.facts as Record<string, unknown>) };
				if (found.payoutMinimumUsd !== null) facts2["payoutMinimum"] = found.payoutMinimumUsd;
				if (found.payoutDaysWorst !== null) facts2["payoutDaysWorst"] = found.payoutDaysWorst;
				if (found.upfrontCostUsd !== null) facts2["upfrontCost"] = found.upfrontCostUsd;
				d().prepare("UPDATE ways SET facts = ?, ai_policy = ?, website = COALESCE(website, ?), updated_at = ? WHERE id = ?").run(JSON.stringify(facts2), ai, website, t, id);
				if (changes.length && w.enabled && w.state === "active") {
					const reason = `Policy Checker found changes (${day}): ${changes.map((c) => c.text).join(" ")} Check them, then resume or retire it.`;
					d().prepare("UPDATE ways SET state = 'paused', state_reason = ? WHERE id = ?").run(reason.slice(0, 1000), id);
				}
				// Bad news only: the country row is blocked (a database trigger turns the way off).
				if (noPay && row && row.status !== "blocked") setCountry(id, country, { status: "blocked", reason: `Policy Checker (${day}): the site does not pay people in ${countryName(country)}.`, evidenceNote: `Policy Checker on ${day}.`, checkedOn: day });
				d().exec("COMMIT");
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
			deps.onChange?.();
			const bad = evidence.filter((e) => !e.ok).map((e) => `- "${e.quote.slice(0, 60)}": ${e.why}`);
			const message = `Stored. Outcome: ${outcome}. ${okCount} of ${evidence.length} quotes were found on pages you read.${bad.length ? ` Not used:\n${bad.join("\n")}` : ""}`;
			return { id: rid, outcome, found, changes, evidence, message };
		},

		/** The agent checks and finds of a way, newest first. */
		policyChecks(id: string, limit = 5): PolicyCheckView[] {
			return (d().prepare("SELECT * FROM way_policy_checks WHERE way_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(id, limit) as Row[]).map((r) =>
				PolicyCheckView.parse({ id: r.id, kind: r.kind, at: r.created_at, outcome: r.outcome, summary: r.summary, by: r.checked_by, found: JSON.parse(String(r.found)), evidence: JSON.parse(String(r.evidence)) }),
			);
		},

		/** Seed ways that are "not checked yet" and that no finder looked at: the Market Finder's first queue. */
		uncheckedQueue(limit: number): Way[] {
			return (
				d()
					.prepare("SELECT * FROM ways WHERE category = 'unchecked' AND state <> 'retired' AND NOT EXISTS (SELECT 1 FROM way_policy_checks p WHERE p.way_id = ways.id AND p.kind = 'found') ORDER BY name COLLATE NOCASE LIMIT ?")
					.all(limit) as Row[]
			).map(toWay);
		},

		/**
		 * A Market Finder run on a queued way that stored nothing (refused, or no evidence). It gets a "found" row with
		 * no evidence, so the next run takes the next way in the queue. The way stays as it was.
		 */
		noteFinderMiss(id: string, country: string, runId: string, why: string, by: string): boolean {
			if (d().prepare("SELECT 1 FROM way_policy_checks WHERE way_id = ? AND kind = 'found' AND run_id = ?").get(id, runId)) return false;
			const none: RuleFacts = { paysCountry: "unknown", aiRule: "unknown", botRule: "unknown", payoutMinimumUsd: null, payoutDaysWorst: null, upfrontCostUsd: null, notes: [] };
			d()
				.prepare("INSERT INTO way_policy_checks (id, way_id, kind, country, run_id, found, evidence, changes, outcome, summary, checked_by, created_at) VALUES (?, ?, 'found', ?, ?, ?, '[]', '[]', 'blocked', ?, ?, ?)")
				.run(randomUUID(), id, country, runId, JSON.stringify(none), `Market Finder found no payout evidence: ${why}`.slice(0, 2000), by, now().toISOString());
			deps.onChange?.();
			return true;
		},

		/** Every way's name and site, for the finder's "already listed" check. */
		known: () => knownWays(),

		/**
		 * Market Finder (TASK-129). A found way needs a checked quote that the site pays the owner's country and
		 * a checked payout quote. It must fit the owner's payout methods and image setting, and its pages must show
		 * no pay-first scam sign. A way already in the list (same name or site) only gets the evidence; a "not checked
		 * yet" seed way then needs a test. A new way is added off, as "test-needed" (or "blocked" with an unknown or
		 * banned AI rule). Nothing here turns a way on.
		 */
		addFound(submit: WaySubmit, reads: ReadPage[], s: GateSettings, runId: string | null, by: string, target?: string): FoundResult {
			const country = s.country;
			if (!country) return { outcome: "refused", wayId: null, evidence: [], message: "The owner's country is not set. Nothing was stored." };
			const evidence = checkEvidence(submit.evidence, flatReads(reads), country);
			const found = trustedFacts(submit.facts, evidence);
			const refuse = (why: string): FoundResult => ({ outcome: "refused", wayId: null, evidence, message: `Not stored: ${why}` });
			const okPayout = evidence.some((e) => e.ok && e.about === "payout");
			if (found.paysCountry !== "yes") return refuse(`no quote from a page you read shows that the site pays people in ${countryName(country)}.`);
			if (!okPayout) return refuse("no quote from a page you read shows how the site pays out (payout proof).");
			if (submit.needsAiImages && !s.aiImages) return refuse("the way needs AI images, and the owner turned AI images off.");
			const methods = submit.methods.filter((m) => s.payout[m]);
			if (!methods.length) return refuse("the site pays by none of the owner's payout methods.");
			const pageText = reads.filter((r) => evidence.some((e) => e.ok && r.urls.includes(e.url))).map((r) => r.text).join("\n");
			const scam = scamCheck(`${pageText}\n${submit.summary}`);
			if (scam.blocked) return refuse(`Scam Guard: ${scam.hits.map((h) => h.sign).join(", ")}.`);
			const dom = siteDomain(submit.website);
			if (!dom || !/^https?:\/\//.test(submit.website)) return refuse("the website address is not a web address.");
			if (!evidence.some((e) => e.ok && siteDomain(e.url) === dom)) return refuse(`no checked quote comes from the site itself (${dom}).`);
			const t = now().toISOString();
			const day = t.slice(0, 10);
			const known = knownWays();
			// Seed ways have no site: the site's first name part also matches a way's id or name ("shutterstock.com").
			const label = /^[\d[]/.test(dom) ? null : dom.split(".")[0]!;
			const flat = (x: string) => normalizeText(x).replace(/[^a-z0-9]/g, "");
			const sameSite = (k: { id: string; name: string; website: string | null }) =>
				(k.website !== null && siteDomain(k.website) === dom) || (label !== null && label.length >= 4 && (k.id === label || k.id.startsWith(`${label}-`) || flat(k.name).startsWith(label)));
			const same = (target ? known.find((k) => k.id === target) : undefined) ?? known.find((k) => sameName(k.name, submit.name) || sameSite(k));
			const ai = found.aiRule;
			const warn = scam.hits.length ? ` Scam Guard warnings: ${scam.hits.map((h) => h.sign).join(", ")}.` : "";
			const summary = `${submit.summary.trim()} [Rozi: ${evidence.filter((e) => e.ok).length} of ${evidence.length} quotes found on pages read.${warn}]`.slice(0, 2000);
			const rid = randomUUID();
			const log = (wayId: string, outcome: string) =>
				d()
					.prepare("INSERT INTO way_policy_checks (id, way_id, kind, country, run_id, found, evidence, changes, outcome, summary, checked_by, created_at) VALUES (?, ?, 'found', ?, ?, ?, ?, '[]', ?, ?, ?, ?)")
					.run(rid, wayId, country, runId, JSON.stringify(found), JSON.stringify(evidence), outcome, summary, by, t);
			const status = ai === "unknown" || ai === "banned" ? "blocked" : "test-needed";
			const reason =
				ai === "banned" ? `Market Finder (${day}): the site bans AI-made work.` : ai === "unknown" ? `Market Finder (${day}) found payout evidence, but the AI rule is unknown. The Policy Checker can check it.` : `Market Finder (${day}) found payout evidence for ${countryName(country)}. Test it with a real account first.`;
			d().exec("BEGIN");
			try {
				if (same) {
					const w = must(same.id);
					log(w.id, "found");
					d().prepare("UPDATE ways SET website = COALESCE(website, ?), ai_policy = CASE WHEN ai_policy = 'unknown' THEN ? ELSE ai_policy END, updated_at = ? WHERE id = ?").run(submit.website, ai, t, w.id);
					// Only a seed way blocked as "not checked yet" moves on; any other block stays.
					const row = w.countries.find((c) => c.country === country);
					if (w.category === "unchecked" && row?.status === "blocked") setCountry(w.id, country, { status, reason, evidenceNote: `Market Finder on ${day}.`, checkedOn: day });
					d().exec("COMMIT");
					deps.onChange?.();
					return { outcome: "existing", wayId: w.id, evidence, message: `${w.name} is already in the list. The evidence was stored on it.${w.category === "unchecked" && row?.status === "blocked" ? ` Its status is now ${status}.` : ""}` };
				}
				let id = slug(submit.name);
				for (let i = 2; get(id); i++) id = `${slug(submit.name).slice(0, 46)}-${i}`;
				const facts: Record<string, unknown> = {};
				if (found.payoutMinimumUsd !== null) facts["payoutMinimum"] = found.payoutMinimumUsd;
				if (found.payoutDaysWorst !== null) facts["payoutDaysWorst"] = found.payoutDaysWorst;
				if (found.upfrontCostUsd !== null) facts["upfrontCost"] = found.upfrontCostUsd;
				d()
					.prepare(
						`INSERT INTO ways (id, name, category, summary, agent_does, owner_does, ai_policy, bot_policy, api, cost, human_steps, facts, needs_ai_images, hidden, enabled, source, website, created_at, updated_at)
						 VALUES (?, ?, 'test_only', ?, ?, ?, ?, 'unknown', NULL, NULL, '[]', ?, ?, 0, 0, 'finder', ?, ?, ?)`,
					)
					.run(id, submit.name.trim(), submit.summary.trim(), submit.agentDoes.trim(), submit.ownerDoes.trim(), ai, JSON.stringify(facts), submit.needsAiImages ? 1 : 0, submit.website, t, t);
				d()
					.prepare("INSERT INTO way_countries (way_id, country, status, methods, evidence_url, evidence_note, checked_on, reason, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)")
					.run(id, country, status, JSON.stringify(methods), `Market Finder on ${day}.`, day, reason, t, t);
				log(id, "found");
				d().exec("COMMIT");
				deps.onChange?.();
				return { outcome: "added", wayId: id, evidence, message: `Added "${submit.name.trim()}" to the list, off, as ${status}. The owner decides.` };
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
		},

		/** The owner asks to test a "test-needed" way with a real account. It becomes a Needs You task. */
		requestTest(id: string, s: GateSettings): WayView {
			const w = must(id);
			const g = countryGate(w, s);
			if (!g.needsTest) throw new WayError(`${w.name} does not need a test. ${g.reason}`);
			d().prepare("UPDATE ways SET test_requested_at = COALESCE(test_requested_at, ?), updated_at = ? WHERE id = ?").run(now().toISOString(), now().toISOString(), id);
			deps.onChange?.();
			return view(must(id), s);
		},

		/** Ways with an open test task, oldest first. */
		testTasks(): Way[] {
			return (d().prepare("SELECT * FROM ways WHERE test_requested_at IS NOT NULL ORDER BY test_requested_at, name COLLATE NOCASE").all() as Row[]).map(toWay);
		},

		/**
		 * The owner's answer to a test task. "worked": a real payout reached the owner, so the country status
		 * becomes "reported" (verified needs an official link). "failed": blocked. "cancel": the task closes.
		 */
		answerTest(id: string, country: string, outcome: "worked" | "failed" | "cancel", note: string | null): Way {
			const w = must(id);
			if (!w.testRequestedAt) throw new WayError(`${w.name} has no open test.`);
			const day = now().toISOString().slice(0, 10);
			d().exec("BEGIN");
			try {
				if (outcome === "worked") setCountry(id, country, { status: "reported", reason: `The owner's real account got a payout (${day}).${note ? ` ${note}` : ""}`, evidenceNote: `Owner test on ${day}.`, checkedOn: day });
				if (outcome === "failed") setCountry(id, country, { status: "blocked", reason: `The owner's test failed (${day}).${note ? ` ${note}` : ""}`, evidenceNote: `Owner test on ${day}.`, checkedOn: day });
				d().prepare("UPDATE ways SET test_requested_at = NULL, updated_at = ? WHERE id = ?").run(now().toISOString(), id);
				d().exec("COMMIT");
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
			deps.onChange?.();
			return must(id);
		},
	};
}

export type Ways = ReturnType<typeof createWays>;
