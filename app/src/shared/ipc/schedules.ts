import { z } from "zod";
import { defineChannel, NoInput, Ok } from "./channels";

/**
 * Scheduler (Epic 4A: TASK-092 to TASK-095, PLAN section 6).
 * A schedule is a job at a time of day, on some weekdays, in a time zone. When a slot comes due, Rozi only
 * asks: the slot runs after the owner says yes, and no answer means no run. A slot missed while the PC
 * slept or Rozi was closed follows the schedule's setting: ask again, or skip. It never runs silently.
 * A sleeping PC runs nothing. During a run Rozi keeps the PC awake.
 */

/** What a schedule can run. A job with ready: false gets skipped slots (none today). */
export const JOBS = [
	{ id: "backup", label: "Back up Rozi's data", ready: true, devOnly: false, note: "Copies the database to the backups folder. No AI, no cost." },
	{ id: "market-finder", label: "Market Finder", ready: true, devOnly: false, note: "Checks up to 3 \"not checked yet\" ways, or looks for a new one, with web search. New ways join the Earning Ways list turned off. Needs a web search key." },
	{ id: "demand-scout", label: "Demand Scout", ready: true, devOnly: false, note: "Finds what people ask for on Hacker News, GitHub and your pastes, and stores each item with checked quotes (Ideas page)." },
	{ id: "idea-judge", label: "Idea Judge", ready: true, devOnly: false, note: "Turns up to 3 new demand items into scored ideas on the Ideas page. One AI call each, no tools." },
	// Phase 4 check (TASK-091): a scheduled agent run. Only a dev build with test hooks on accepts it; the page never lists it.
	{ id: "test-agent", label: "Test agent (dev checks only)", ready: true, devOnly: true, note: "One small agent run, for the Phase 4 check. Dev builds with test hooks only." },
] as const;
export const JobId = z.enum(JOBS.map((j) => j.id) as [(typeof JOBS)[number]["id"], ...(typeof JOBS)[number]["id"][]]);
export type JobId = z.infer<typeof JobId>;
export const jobInfo = (id: string) => JOBS.find((j) => j.id === id);

/** How long a slot waits for the owner's answer. After that it expires and does not run. */
export const ASK_MINUTES = 60;
/** A slot found more than this late was missed (the PC slept, or Rozi was closed). */
export const GRACE_MINUTES = 2;
export const DEFAULT_TIME_ZONE = "Asia/Karachi";

export const MissedPolicy = z.enum(["ask", "skip"]);
export type MissedPolicy = z.infer<typeof MissedPolicy>;

export const ScheduleInput = z.object({
	id: z.string().optional(),
	name: z.string().trim().min(1, "Type a name.").max(80),
	job: JobId,
	time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Type the time as HH:MM, for example 09:30."),
	days: z.array(z.number().int().min(0).max(6)).min(1, "Pick at least one day.").max(7),
	timeZone: z.string().trim().min(1).max(60).default(DEFAULT_TIME_ZONE),
	missedPolicy: MissedPolicy.default("ask"),
});
export type ScheduleInput = z.input<typeof ScheduleInput>;

export const SlotState = z.enum(["asking", "running", "done", "failed", "skipped", "expired"]);
export type SlotState = z.infer<typeof SlotState>;

export const SlotView = z.object({
	id: z.string(),
	scheduleId: z.string(),
	scheduleName: z.string(),
	job: z.string(),
	slotAt: z.string(),
	state: SlotState,
	missed: z.boolean(),
	reason: z.string().nullable(),
	result: z.string().nullable(),
	/** asking: when the question expires. */
	expiresAt: z.string().nullable(),
	decidedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
});
export type SlotView = z.infer<typeof SlotView>;

export const ScheduleView = z.object({
	id: z.string(),
	name: z.string(),
	job: z.string(),
	jobLabel: z.string(),
	jobReady: z.boolean(),
	time: z.string(),
	days: z.array(z.number()),
	timeZone: z.string(),
	missedPolicy: MissedPolicy,
	paused: z.boolean(),
	nextRunAt: z.string().nullable(),
	lastSlot: SlotView.nullable(),
});
export type ScheduleView = z.infer<typeof ScheduleView>;

export const SchedulesState = z.object({
	schedules: z.array(ScheduleView),
	/** Slots waiting for the owner's yes, newest first. */
	asking: z.array(SlotView),
	/** The last 30 slots, newest first. */
	recent: z.array(SlotView),
	/** A run holds the PC awake now. */
	keepingAwake: z.boolean(),
});
export type SchedulesState = z.infer<typeof SchedulesState>;

const Id = z.object({ id: z.string().min(1) });

export const schedulesChannels = {
	state: defineChannel("schedules:state", NoInput, SchedulesState),
	save: defineChannel("schedules:save", ScheduleInput, ScheduleView),
	pause: defineChannel("schedules:pause", Id.extend({ paused: z.boolean() }), ScheduleView),
	remove: defineChannel("schedules:remove", Id, Ok),
	/** The owner's yes for one asking slot: it runs now. */
	run: defineChannel("schedules:slot:run", Id, SlotView),
	/** The owner's no for one asking slot. */
	skip: defineChannel("schedules:slot:skip", Id, SlotView),
	/** The PC's time zone, for the form's default. */
	zone: defineChannel("schedules:zone", NoInput, z.object({ timeZone: z.string() })),
};

/** Push event: a schedule or a slot changed. The window fetches again. */
export const schedulesEvents = { changed: "schedules:changed" } as const;

export const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export function daysText(days: number[]): string {
	const d = [...new Set(days)].sort();
	if (d.length === 7) return "Every day";
	if (d.join() === "1,2,3,4,5,6") return "Mon to Sat";
	if (d.join() === "1,2,3,4,5") return "Mon to Fri";
	return d.map((x) => DAY_NAMES[x]).join(", ");
}
