import { SERVICES, serviceLabel } from "@shared/ipc/orders";
import { KILL_CONVERSATIONS, KILL_DAYS, type ServiceStatus, type TrialService } from "@shared/ipc/services";
import type { ServiceTrial } from "@shared/models";
import type { Db } from "../db/connection";
import type { Repos } from "../db/repos";

/** Kill rule (TASK-076). See src/shared/ipc/services.ts for the rule in words. */

export class ServiceTrialError extends Error {}

const DAY_MS = 86_400_000;

/** Services with a trial: every service except "Other". */
export const TRIAL_SERVICES = SERVICES.filter((s) => s.id !== "other").map((s) => s.id) as TrialService[];

/** What happened since the trial started. */
export type TrialFacts = { orders: number; paidPkr: number };

/** The status the owner sees. Pure: tests call it with any clock. */
export function serviceStatus(service: TrialService, trial: ServiceTrial | null | undefined, facts: TrialFacts, now: Date): ServiceStatus {
	const base = { service, label: serviceLabel(service), startedAt: null, stoppedAt: null, days: 0, chats: 0, orders: 0, conversations: 0, paidPkr: 0, reason: null };
	if (!trial) return { ...base, state: "not_started" };
	const days = Math.max(0, Math.floor((now.getTime() - Date.parse(trial.startedAt)) / DAY_MS));
	const conversations = trial.chats + facts.orders;
	const s = { ...base, startedAt: trial.startedAt, stoppedAt: trial.stoppedAt, days, chats: trial.chats, orders: facts.orders, conversations, paidPkr: facts.paidPkr };
	if (trial.state !== "trying") return { ...s, state: trial.state };
	if (facts.paidPkr > 0) return { ...s, state: "earning" };
	if (days >= KILL_DAYS) return { ...s, state: "kill", reason: `${days} days and no paying customer.` };
	if (conversations >= KILL_CONVERSATIONS) return { ...s, state: "kill", reason: `${conversations} conversations and no paying customer.` };
	return { ...s, state: "trying" };
}

export function createServiceTrials(deps: {
	repos: Pick<Repos, "serviceTrials">;
	db: () => Db;
	now?: () => Date;
	onChange?: () => void;
	/** Why a service is off (quick earning gate, TASK-089). null: it is on. */
	offReason?: (service: string) => string | null;
}) {
	const trials = deps.repos.serviceTrials;
	const now = () => deps.now?.() ?? new Date();
	const changed = () => deps.onChange?.();

	const mustBeTrial = (service: string): TrialService => {
		if (!(TRIAL_SERVICES as string[]).includes(service)) throw new ServiceTrialError("This service has no kill rule.");
		return service as TrialService;
	};

	function facts(service: string, since: string): TrialFacts {
		const db = deps.db();
		const orders = (db.prepare("SELECT COUNT(*) AS n FROM orders WHERE service = ? AND created_at >= ?").get(service, since) as { n: number }).n;
		const paidPkr = (
			db
				.prepare(
					"SELECT COALESCE(SUM(p.amount_pkr), 0) AS n FROM order_payments p JOIN orders o ON o.id = p.order_id WHERE o.service = ? AND o.status != 'cancelled' AND p.paid_at >= ?",
				)
				.get(service, since) as { n: number }
		).n;
		return { orders, paidPkr };
	}

	function status(service: TrialService): ServiceStatus {
		const t = trials.get(service);
		const s = serviceStatus(service, t, t ? facts(service, t.startedAt) : { orders: 0, paidPkr: 0 }, now());
		const off = deps.offReason?.(service);
		return off ? { ...s, state: "off", reason: off } : s;
	}

	return {
		list: (): ServiceStatus[] => TRIAL_SERVICES.map(status),

		get: (service: string): ServiceStatus => status(mustBeTrial(service)),

		/** Start, or start again: the clock and the chats go back to 0. */
		start(service: string): ServiceStatus {
			const id = mustBeTrial(service);
			const off = deps.offReason?.(id);
			if (off) throw new ServiceTrialError(off);
			const fresh = { state: "trying" as const, startedAt: now().toISOString(), chats: 0, stoppedAt: null };
			if (trials.get(id)) trials.update(id, fresh);
			else trials.create({ id, ...fresh });
			changed();
			return status(id);
		},

		/**
		 * A new order for a service that was never started starts its trial at the order's time, so the
		 * order counts as the first conversation. "Other" and stopped services stay as they are.
		 */
		noteOrder(order: { service: string; createdAt: string }): void {
			if (!(TRIAL_SERVICES as string[]).includes(order.service) || trials.get(order.service)) return;
			trials.create({ id: order.service, state: "trying", startedAt: order.createdAt, chats: 0, stoppedAt: null });
			changed();
		},

		chat(service: string, delta: 1 | -1): ServiceStatus {
			const id = mustBeTrial(service);
			const t = trials.get(id);
			if (!t || t.state !== "trying") throw new ServiceTrialError("Start the service first.");
			trials.update(id, { chats: Math.max(0, t.chats + delta) });
			changed();
			return status(id);
		},

		stop(service: string, how: "paused" | "retired"): ServiceStatus {
			const id = mustBeTrial(service);
			const t = trials.get(id);
			if (!t) throw new ServiceTrialError("This service was never started.");
			trials.update(id, { state: how, stoppedAt: now().toISOString() });
			changed();
			return status(id);
		},
	};
}

export type ServiceTrials = ReturnType<typeof createServiceTrials>;
