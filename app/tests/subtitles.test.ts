import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { createSubtitleService, cueChecks, SubtitleError, subtitleProblems } from "../src/main/orders/subtitles";
import { formatSrt, parseSrt, SrtError, srtTime, subtitleChannels, SubWork, wrapCue } from "../src/shared/ipc/subtitles";
import { fakeAi } from "./fake-ai";
import { tempDir } from "./helpers";

const mammoth = createRequire(import.meta.url)("mammoth") as { extractRawText(o: { path: string }): Promise<{ value: string }> };

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const SRT = `1
00:00:01,000 --> 00:00:03,500
Welcome to Ali's Kitchen in Lahore.

2
00:00:04,000 --> 00:00:07,000
Today we make chicken karahi
for 4 people.

3
00:00:07,500 --> 00:00:10,000
Call 0300 1234567 to order.
`;

const GOOD = {
	parts: [
		{ n: 1, text: "لاہور میں علی کچن میں خوش آمدید۔", names: [{ from: "Ali's Kitchen", to: "علی کچن" }, { from: "Lahore", to: "لاہور" }] },
		{ n: 2, text: "آج ہم 4 لوگوں کے لیے چکن کڑاہی بنائیں گے۔", names: [] },
		{ n: 3, text: "آرڈر کے لیے [[KEEP-A]] پر کال کریں۔", names: [] },
	],
};
// Planted error: 4 people became 5.
const PLANTED = structuredClone(GOOD);
PLANTED.parts[1]!.text = PLANTED.parts[1]!.text.replace("4", "5");

describe("SRT (TASK-086)", () => {
	it("reads cues with two lines, BOM, CRLF, dots, tags and no cue numbers, and writes them back", () => {
		const c = parseSrt(`﻿${SRT.replace(/\n/g, "\r\n")}`);
		expect(c).toHaveLength(3);
		expect(c[1]).toEqual({ start: 4000, end: 7000, text: "Today we make chicken karahi\nfor 4 people." });
		expect(parseSrt("00:00:01.5 --> 00:00:02.000\n<i>Hi</i>")).toEqual([{ start: 1500, end: 2000, text: "Hi" }]);
		expect(parseSrt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello")[0]!.text).toBe("Hello");
		expect(parseSrt(formatSrt(c))).toEqual(c);
		expect(formatSrt(c)).toContain("2\r\n00:00:04,000 --> 00:00:07,000\r\nToday we make chicken karahi\r\nfor 4 people.\r\n");
		expect(srtTime(3_723_004)).toBe("01:02:03,004");
	});

	it("says which line is wrong", () => {
		expect(() => parseSrt("1\nhello\n")).toThrow(SrtError);
		expect(() => parseSrt("1\nhello\n")).toThrow(/Line 1/);
		expect(() => parseSrt("")).toThrow(/No subtitles/);
	});

	it("cuts a long line at the space nearest the middle", () => {
		expect(wrapCue("short")).toBe("short");
		expect(wrapCue("Today we make chicken karahi for four hungry people")).toBe("Today we make chicken karahi\nfor four hungry people");
	});

	it("finds long lines and text too fast to read", () => {
		expect(cueChecks({ start: 0, end: 1000, target: "This first line is far too long to read on a screen\nok" }, "Cue 1").join(" ")).toMatch(/more than 42.*too fast/);
		expect(cueChecks({ start: 0, end: 3000, target: "Short line." }, "Cue 1")).toEqual([]);
	});
});

async function setup(queue: unknown[] = [GOOD]) {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const fake = fakeAi({ "subtitles.draft": queue });
	const sub = createSubtitleService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		ai: fake.ai as never,
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		now: () => new Date(2026, 11, 2),
	});
	const order = orders.create({ customerName: "Ali's Kitchen", customerContact: null, service: "subtitles", request: "Urdu subtitles for my cooking video", pricePkr: 1500 });
	return { sub, orders, order, fake, root };
}

describe("subtitle service (TASK-086)", () => {
	it("translates only cue text, never times or the phone; repairs a changed number; keeps times", async () => {
		const { sub, order, fake } = await setup([PLANTED, GOOD]);
		sub.load(order.id, SRT);
		const v = await sub.translate(order.id);
		const sent = fake.seen[0]!;
		expect(sent.customer).toBe(true);
		expect(sent.prompt).not.toMatch(/00:00|-->|0300 1234567/);
		expect(sent.prompt).toContain("Today we make chicken karahi for 4 people.");
		expect(sent.problems[0]!.join(" ")).toMatch(/Part 2: the number\(s\) 4/);
		expect(v.work.cues.map((c) => [c.start, c.end])).toEqual([
			[1000, 3500],
			[4000, 7000],
			[7500, 10000],
		]);
		expect(v.work.cues[2]!.target).toBe("آرڈر کے لیے 0300 1234567 پر کال کریں۔");
		expect(v.blockers).toEqual([]);
		expect(v.model).toBe("fake-model");
	});

	it("makes the SRT and the Word copy, both labelled draft, not certified", async () => {
		const { sub, order, root } = await setup();
		sub.load(order.id, SRT);
		await sub.translate(order.id);
		sub.save(order.id, { ...sub.get(order.id).work, title: "Karahi video" });
		const v = await sub.make(order.id);
		expect(v.files.map((f) => f.name)).toEqual(["Subtitles (draft, not certified) - Karahi video.srt", "Subtitles text (draft, not certified) - Karahi video.docx"]);
		const dir = join(root, "customers", order.id);
		const srt = readFileSync(join(dir, v.files[0]!.name), "utf8");
		expect(srt.startsWith("﻿1\r\n00:00:01,000 --> 00:00:03,500\r\n")).toBe(true);
		const back = parseSrt(srt);
		expect(back).toHaveLength(3);
		expect(back.map((c) => c.start)).toEqual([1000, 4000, 7500]);
		expect(back[0]!.text).toBe("لاہور میں علی کچن میں خوش آمدید۔");
		const copy = (await mammoth.extractRawText({ path: join(dir, v.files[1]!.name) })).value;
		expect(copy).toMatch(/Karahi video/);
		expect(copy).toContain("تصدیق شدہ ترجمہ نہیں");
		expect(copy).toContain("آج ہم 4 لوگوں کے لیے چکن کڑاہی بنائیں گے۔");
		await expect(sub.open(order.id, "..\\..\\rozi.db")).rejects.toThrow(SubtitleError);
	});

	it("the owner's edits are checked again; a cue with no text blocks the files; a new SRT keeps matching cues", async () => {
		const { sub, order, orders } = await setup();
		sub.load(order.id, SRT);
		await sub.translate(order.id);
		orders.check(order.id, "sub-timing", true);
		const w = sub.get(order.id).work;
		const edited = sub.save(order.id, { ...w, cues: w.cues.map((c, i) => (i === 1 ? { ...c, target: "آج ہم 6 لوگوں کے لیے کڑاہی بنائیں گے۔" } : i === 2 ? { ...c, target: "" } : c)) });
		expect(orders.get(order.id).checklist.items.every((i) => !i.tickedAt)).toBe(true);
		expect(edited.checks.join(" ")).toMatch(/Cue 2: the number\(s\) 4 of the original/);
		expect(edited.blockers.join(" ")).toMatch(/Cue 3 is not translated/);
		await expect(sub.make(order.id)).rejects.toThrow(/Fix these first/);
		const again = sub.load(order.id, SRT.replace("Call 0300 1234567 to order.", "Order on WhatsApp."));
		expect(again.work.cues[0]!.target).toBe("لاہور میں علی کچن میں خوش آمدید۔");
		expect(again.work.cues[2]!.target).toBe("");
	});

	it("a long video goes to the AI in groups, and a line about homework is not refused", async () => {
		const srt = Array.from({ length: 45 }, (_, i) => `${i + 1}\n00:00:${String(i).padStart(2, "0")},000 --> 00:00:${String(i).padStart(2, "0")},900\n${i === 3 ? "Do your homework before the exam." : `Step ${i + 1} of the recipe.`}\n`).join("\n");
		const reply = (from: number, to: number) => ({ parts: Array.from({ length: to - from + 1 }, (_, k) => ({ n: from + k, text: from + k === 4 ? "امتحان سے پہلے اپنا ہوم ورک کریں۔" : `ترکیب کا مرحلہ ${from + k}۔`, names: [] })) });
		const { sub, order, fake } = await setup([reply(1, 40), reply(41, 45)]);
		sub.load(order.id, srt);
		const v = await sub.translate(order.id);
		expect(fake.seen).toHaveLength(2);
		expect(v.work.cues).toHaveLength(45);
		expect(v.work.cues[44]!.target).toBe("ترکیب کا مرحلہ 45۔");
		expect(v.blockers).toEqual([]);
	});

	it("refuses other orders, bad SRT, and saves with a different cue count", async () => {
		const { sub, order, orders } = await setup();
		expect(() => sub.load(order.id, "nothing here")).toThrow(/time line/);
		sub.load(order.id, SRT);
		expect(() => sub.save(order.id, { ...sub.get(order.id).work, cues: [] })).toThrow(/Load the SRT again/);
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => sub.get(cv.id)).toThrow(/not a subtitles order/);
		expect(subtitleProblems(SubWork.parse({}), []).blockers).toEqual(["Paste the SRT file first."]);
		expect(Object.values(subtitleChannels).map((c) => c.name)).toEqual(["subtitles:get", "subtitles:save", "subtitles:load", "subtitles:translate", "subtitles:make", "subtitles:open"]);
	});
});
