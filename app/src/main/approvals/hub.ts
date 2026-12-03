import type { SlotView } from "@shared/ipc/schedules";
import type { AgentRun } from "@shared/models";

/**
 * Lets the scheduler, the agent host and the run queue tell the approval engine about changes without
 * importing it (no import cycle). approvals/index.ts fills these in at start; before that they do nothing.
 */
export const approvalHub = {
	/** Something that can wait for the owner changed. */
	changed: (): void => undefined,
	/** A scheduled run ended. */
	slotFinished: (_slot: SlotView): void => undefined,
	/** An agent run changed status. */
	runChanged: (_run: AgentRun): void => undefined,
	/** A run stopped at a key's daily money cap. */
	moneyCap: (_run: AgentRun, _message: string): void => undefined,
};
