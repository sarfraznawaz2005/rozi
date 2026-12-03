import { checkGate, GateInput, GateRecord, isGated, type GatedService, type GateView } from "@shared/ipc/gates";
import { serviceLabel } from "@shared/ipc/orders";
import type { Repos } from "../db/repos";

/**
 * Quick earning gate records (TASK-089). See src/shared/ipc/gates.ts for the rules in words.
 * The record lives in the settings table under "gate:<service>". No record, or a record that failed,
 * means the service is off: no new orders, no trial start, no Sales Kit. Old orders still open.
 */

export class GateError extends Error {}

const key = (s: GatedService) => `gate:${s}`;

export function createGates(deps: { repos: Pick<Repos, "settings">; now?: () => Date; onChange?: () => void }) {
	const now = () => deps.now?.() ?? new Date();

	const record = (s: GatedService): GateRecord | null => {
		const r = GateRecord.safeParse(deps.repos.settings.get(key(s)));
		return r.success ? r.data : null;
	};

	const view = (s: GatedService): GateView => {
		const r = record(s);
		return { service: s, label: serviceLabel(s), record: r, rules: r ? r.rules : checkGate(GateInput.parse({}), now()), passed: r?.passed ?? false };
	};

	/** Why a new order, trial or Sales Kit is refused for this service. null: not gated, or the gate passed. */
	const offReason = (service: string): string | null => {
		if (!isGated(service) || record(service)?.passed) return null;
		const r = record(service);
		const failed = (r ? r.rules : checkGate(GateInput.parse({}), now())).filter((x) => !x.pass).map((x) => `rule ${x.n}`);
		return `${serviceLabel(service)} is off. It has not passed the quick earning gate${r ? ` (${failed.join(", ")} failed)` : ""}. Do the gate check on the Services tab.`;
	};

	return {
		get: view,
		offReason,
		isOff: (service: string) => offReason(service) !== null,

		check(service: GatedService, input: GateInput): GateView {
			const i = GateInput.parse(input);
			const rules = checkGate(i, now());
			deps.repos.settings.set(key(service), { input: i, rules, passed: rules.every((x) => x.pass), checkedAt: now().toISOString() } satisfies GateRecord);
			deps.onChange?.();
			return view(service);
		},
	};
}

export type Gates = ReturnType<typeof createGates>;
