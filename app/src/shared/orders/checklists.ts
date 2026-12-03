/**
 * Check before delivery (TASK-072, PLAN section 10a): a short list per service for names, numbers,
 * dates and Urdu text, and that the customer was told AI helped (TASK-075). The owner ticks each item. An order cannot be marked delivered until every item
 * is ticked (orders.ts, and a database trigger in migration 8).
 *
 * Item ids are saved with the ticks. Do not rename an id; add a new one instead.
 */

export interface CheckItem {
	id: string;
	text: string;
}

const NAMES: CheckItem = { id: "names", text: "Every name is spelled right: the customer, people, the shop, places." };
const NUMBERS: CheckItem = { id: "numbers", text: "Every phone number, price and amount matches what the customer gave." };
const DATES: CheckItem = { id: "dates", text: "Every date and year is right." };
const URDU: CheckItem = { id: "urdu", text: "You read all Urdu text yourself: right words, letters joined, right to left." };
/** TASK-075, PLAN rule 12: customers are told when AI helped. */
const AI_TOLD: CheckItem = { id: "ai-told", text: "You told the customer that AI helped make this work, and you checked it by hand." };

const EXTRA: Record<string, CheckItem[]> = {
	cv: [{ id: "cv-contact", text: "The email and phone on the CV work." }],
	translation: [{ id: "tr-complete", text: "Nothing is left out: every line of the original is translated." }],
	"social-posts": [{ id: "posts-offer", text: "Offers, prices and opening hours match what the shop said." }],
	flyer: [{ id: "flyer-print", text: "The flyer opens and prints at the right size." }],
	excel: [{ id: "excel-totals", text: "Totals and formulas give the right answer on a test row." }],
	menu: [{ id: "menu-items", text: "Every item and price on the menu is there, and none is extra." }],
	worksheet: [{ id: "ws-answers", text: "The answers or answer key are right." }],
	"google-profile": [{ id: "gbp-hours", text: "The address, map pin and opening hours are right." }],
	"whatsapp-setup": [{ id: "wa-catalog", text: "The catalog items, prices and greeting message are right." }],
	subtitles: [{ id: "sub-timing", text: "Subtitles show at the right time in the video." }],
	property: [{ id: "prop-details", text: "Size, price, area and contact match what the owner gave." }],
	"personal-statement": [{ id: "ps-facts", text: "Every fact (school, grades, work) is true to what the customer gave." }],
	website: [{ id: "web-links", text: "Every link, button and phone number on the site works." }],
};

/** The check-before-delivery list for one service. Unknown services get the base list. */
export function checklistFor(service: string): CheckItem[] {
	return [NAMES, NUMBERS, DATES, URDU, AI_TOLD, ...(EXTRA[service] ?? [])];
}

/** Ticked item ids that are still on the service's list, and whether the list is complete. */
export function checklistState(service: string, ticks: Record<string, string>): { items: (CheckItem & { tickedAt: string | null })[]; complete: boolean; left: number } {
	const items = checklistFor(service).map((i) => ({ ...i, tickedAt: ticks[i.id] ?? null }));
	const left = items.filter((i) => !i.tickedAt).length;
	return { items, complete: left === 0, left };
}
