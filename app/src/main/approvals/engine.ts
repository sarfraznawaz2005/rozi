import { ACTIONS, type Action, type AnsweredItem, type ApprovalsState, type ItemSource, type OwnerItem } from "@shared/ipc/approvals";

/**
 * The approval engine (TASK-096). It holds no copy of an item: each source lists what waits now, from its own
 * saved state, and carries out the answer. So an item survives a restart exactly as its source does, and the
 * engine and the source cannot disagree.
 *
 * Rules:
 * - Only the owner's answer makes something run. No answer: the source keeps it waiting or lets it expire (no run).
 * - One answer at a time per item: a double click is refused, not carried out twice.
 * - An answer the source refuses (for example no tokens left today) leaves the item waiting, with the reason.
 */
export interface ItemSourceImpl {
	name: ItemSource;
	/** What waits now. `error` is filled in by the engine. */
	list(): Omit<OwnerItem, "error">[];
	/** Carries out the answer. Throws when it cannot; the item then still waits. */
	answer(item: OwnerItem, action: Action, note: string | null): Promise<void> | void;
}

export class ApprovalError extends Error {}

const KEEP_ANSWERED = 40;

/** What happens right after an answer, until the work reports back. */
const FIRST_OUTCOME: Record<Action, string> = { yes: "running", done: "running", cannot: "running", no: "skipped", cancel: "stopped" };

export function createApprovals(deps: {
	sources: ItemSourceImpl[];
	now?: () => Date;
	/** The list or the answered list changed. */
	onChange?: (counts: { approvals: number; needsYou: number }) => void;
	/** A new item started to wait (not at the first look after launch). */
	onNew?: (item: OwnerItem) => void;
	log?: (level: "info" | "warn" | "error", text: string) => void;
}) {
	const now = () => deps.now?.() ?? new Date();
	const errors = new Map<string, string>();
	const busy = new Set<string>();
	const answered: AnsweredItem[] = [];
	let known: Set<string> | null = null;
	let lastKey = "";

	function collect(): OwnerItem[] {
		const out: OwnerItem[] = [];
		for (const s of deps.sources) {
			try {
				for (const i of s.list()) out.push({ ...i, error: errors.get(i.id) ?? null });
			} catch (err) {
				deps.log?.("error", `could not list ${s.name} items: ${(err as Error).message}`);
			}
		}
		return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	const countsOf = (items: OwnerItem[]) => ({ approvals: items.filter((i) => i.kind === "approval").length, needsYou: items.filter((i) => i.kind === "needs_you").length });

	/** Looks at every source again. Call after any source changed. */
	function refresh(): OwnerItem[] {
		const items = collect();
		const ids = new Set(items.map((i) => i.id));
		for (const id of [...errors.keys()]) if (!ids.has(id)) errors.delete(id);
		if (known) {
			for (const i of items) if (!known.has(i.id)) deps.onNew?.(i);
		}
		known = ids;
		const key = items.map((i) => `${i.id}|${i.error ?? ""}`).join(",") + `#${answered.length}:${answered[0]?.outcome ?? ""}`;
		if (key !== lastKey) {
			lastKey = key;
			deps.onChange?.(countsOf(items));
		}
		return items;
	}

	return {
		refresh,

		state(): ApprovalsState {
			return { waiting: collect(), answered: answered.slice() };
		},

		counts() {
			return countsOf(collect());
		},

		async decide(id: string, action: Action, note?: string | null): Promise<void> {
			if (busy.has(id)) throw new ApprovalError("This item is being answered now.");
			const item = collect().find((i) => i.id === id);
			if (!item) throw new ApprovalError("This item no longer waits. It was answered, it expired, or its work ended.");
			if (!ACTIONS[item.kind].includes(action)) throw new ApprovalError(`"${action}" is not an answer for this item.`);
			const source = deps.sources.find((s) => s.name === item.source);
			if (!source) throw new ApprovalError("Rozi does not know where this item came from.");
			const clean = note?.trim() ? note.trim().slice(0, 1000) : null;
			busy.add(id);
			// Added before the answer is carried out: work that ends at once (a run that fails to start) still finds it.
			const entry: AnsweredItem = { item: { ...item, error: null }, action, note: clean, at: now().toISOString(), outcome: FIRST_OUTCOME[action], detail: null };
			answered.unshift(entry);
			answered.splice(KEEP_ANSWERED);
			try {
				await source.answer(item, action, clean);
				errors.delete(id);
				deps.log?.("info", `${item.id} answered: ${action}${clean ? " (with a note)" : ""}`);
			} catch (err) {
				const at = answered.indexOf(entry);
				if (at >= 0) answered.splice(at, 1);
				const msg = (err as Error).message || String(err);
				errors.set(id, msg);
				deps.log?.("warn", `${item.id}: the answer "${action}" could not be carried out: ${msg}`);
				throw new ApprovalError(msg);
			} finally {
				busy.delete(id);
				refresh();
			}
		},

		/**
		 * The work after an answer ended. Returns the answered entry (for the notification), or undefined when the
		 * work did not come from an answer here.
		 */
		finished(source: ItemSource, ref: string, outcome: "done" | "failed" | "stopped" | "waiting", detail: string | null): AnsweredItem | undefined {
			const a = answered.find((x) => x.item.source === source && x.item.ref === ref && x.outcome === "running");
			if (!a) return undefined;
			a.outcome = outcome;
			a.detail = detail?.slice(0, 500) ?? null;
			lastKey = "";
			refresh();
			return a;
		},
	};
}

export type Approvals = ReturnType<typeof createApprovals>;
