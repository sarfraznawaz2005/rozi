import { z } from "zod";
import { DemandItemView, PasteFrom, PasteView } from "../evidence/evidence";
import { defineChannel, NoInput, Ok } from "./channels";

/**
 * Evidence (Epic 7B): the owner's paste box (TASK-131), cited demand items from the Demand Scout (TASK-132), and the
 * topics the Demand Scout looks at. Shown on the Ideas page until TASK-135 fills it.
 */

export const PasteInput = z.object({
	text: z.string().max(60_000),
	from: PasteFrom,
	url: z.string().trim().max(2000).nullable(),
});

export const DemandTopics = z.object({ topics: z.string().trim().max(500) });

export const evidenceChannels = {
	pastes: defineChannel("evidence:pastes", NoInput, z.array(PasteView)),
	paste: defineChannel("evidence:paste:add", PasteInput, z.object({ paste: PasteView, warnings: z.array(z.string()), blocked: z.boolean() })),
	removePaste: defineChannel("evidence:paste:remove", z.object({ id: z.string().min(1).max(60) }), Ok),
	demand: defineChannel("evidence:demand", NoInput, z.array(DemandItemView)),
	topicsGet: defineChannel("evidence:topics:get", NoInput, DemandTopics),
	topicsSet: defineChannel("evidence:topics:set", DemandTopics, DemandTopics),
	/** Adds a Demand Scout run to the run queue now (the schedule job does the same at its time). */
	scoutNow: defineChannel("evidence:scout:now", NoInput, z.object({ queueId: z.string() })),
};

export const evidenceEvents = { changed: "evidence:changed" } as const;
