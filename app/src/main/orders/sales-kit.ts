import { KIT_SERVICES, KitPrices, KitText, SAMPLE_MARK, type PriceLine, type SalesKitView } from "@shared/ipc/sales-kit";
import type { SalesKit } from "@shared/models";
import type { AiService } from "../ai/service";
import { describeIssues, extractJson, jsonInstructions, type Check } from "../ai/structured";
import type { createRepos } from "../db/repos";
import { removePakistanIds } from "../privacy/pii";
import { refusalText, TRUTH_RULES } from "@shared/orders/rules";

/**
 * Sales Kit (TASK-074, PLAN section 10a). For each service the AI writes an OLX ad, a WhatsApp Status
 * text and sample work. The owner posts them by hand.
 *
 * Code, not the AI, holds the rules that matter:
 * - The price list is built from the owner's prices. The ad and Status text may hold no other amount.
 * - No phone, account or IBAN numbers in the ad or Status text (OLX shows the owner's own contact).
 * - The sample gets the sample mark on top and at the end, and any CNIC or phone number in it is removed.
 */

export class SalesKitError extends Error {}

type Repos = ReturnType<typeof createRepos>;
type KitAi = Pick<AiService, "generateChecked" | "describeSlot">;

const rs = (n: number) => `Rs ${n.toLocaleString("en")}`;

/** Service rules from PLAN "More Local Services". The ad must not promise more than this. */
const SERVICE_NOTES: Record<string, string> = {
	cv: "Compete on quality, not on the lowest price. Never offer fake experience or fake certificates.",
	translation: "Say the translation is not a certified or legal translation.",
	"social-posts": "Captions in Urdu and English for the shop's own posts. No paid or fake reviews.",
	flyer: "Text-and-template flyers. Do not offer AI images.",
	worksheet: "A teacher checks every set. Never offer to do students' school assignments.",
	"google-profile": "The shop verifies the profile and stays its owner. No fake reviews.",
	"whatsapp-setup": "The free WhatsApp Business app on the shop's own phone. No bulk messages.",
	subtitles: "Work is not certified; say so.",
	property: "The property owner gives and checks every fact.",
	"personal-statement": "Edits only the student's own true text. Never writes it for them or invents facts.",
	website: "A simple site for a small shop.",
};

const SYSTEM = [
	"You write sales text for a one-person service business in Pakistan. The owner posts it by hand on OLX and in WhatsApp Status.",
	"Write in plain, friendly words. Use English, and add a short Urdu (Urdu script) part in the OLX ad and the Status text.",
	"Rules:",
	"- Use ONLY the prices given. Write no other rupee amount, discount or price range.",
	"- Write no phone number, account number, IBAN, Raast ID, email or web link. OLX shows the owner's contact.",
	"- Payment is by Raast or mobile wallet, full or 50% before work starts. You may say this, with no account details.",
	"- No fake reviews, ratings, customer counts, awards or guarantees. Do not claim years of experience.",
	"- Say plainly that the work is made with AI help and checked by hand. Customers are told when AI helped.",
	"- The sample is example work for this service. Every name, place, school, shop, date and number in it is made up.",
	"  Use phone numbers like 0300-0000000 only. Do not copy a real person or a real shop.",
	"- Never offer work that the truth rules below forbid.",
	"",
	TRUTH_RULES,
].join("\n");

/** Rupee amounts in a text: "Rs 1,500", "PKR 800", "1500/-", "1,500 روپے". */
export function amountsIn(text: string): number[] {
	const out: number[] = [];
	const res = [/(?:\brs\.?|\bpkr|روپے|\brupees?)\s*:?\s*(\d[\d,]*)/gi, /(\d[\d,]*)\s*(?:\/-|rs\b\.?|pkr\b|روپے|rupees?\b)/gi];
	for (const re of res) for (const m of text.matchAll(re)) out.push(Number(m[1]!.replaceAll(",", "")));
	return out.filter((n) => Number.isFinite(n) && n > 0);
}

/** A run of 10 or more digits (spaces and dashes inside are ignored): a phone, account or card number. */
export function hasLongNumber(text: string): boolean {
	return /\d{10,}/.test(text.replace(/(?<=\d)[\s-]+(?=\d)/g, "")) || /\bPK\d{2}[A-Z]{4}/i.test(text);
}

/** Problems with the AI text, for a repair round. Empty: the text is fine. */
export function kitProblems(t: KitText, prices: PriceLine[]): string[] {
	const allowed = new Set(prices.map((p) => p.pricePkr));
	const problems: string[] = [];
	const selling = { olxTitle: t.olxTitle, olxBody: t.olxBody, statusText: t.statusText };
	for (const [field, text] of Object.entries(selling)) {
		const bad = [...new Set(amountsIn(text).filter((n) => !allowed.has(n)))];
		if (bad.length) problems.push(`${field}: the amount(s) ${bad.map(rs).join(", ")} are not the owner's prices. Use only: ${[...allowed].map(rs).join(", ")}.`);
		if (hasLongNumber(text)) problems.push(`${field}: remove the phone, account or IBAN number.`);
		if (/https?:\/\/|www\.|@[a-z0-9-]+\.[a-z]/i.test(text)) problems.push(`${field}: remove the link or email.`);
	}
	// TASK-075: the customer is told AI helped, and the ad offers no refused work.
	if (!/\bAI\b|اے آئی/.test(t.olxBody)) problems.push("olxBody: say plainly that the work is made with AI help and checked by hand.");
	const refused = refusalText(`${t.olxTitle}\n${t.olxBody}\n${t.statusText}`);
	if (refused) problems.push(`The ad offers work that is not allowed. ${refused}`);
	return problems;
}

/** The price list, built by code from the owner's prices. */
export function priceListText(label: string, prices: PriceLine[]): string {
	return [
		`${label}: price list / ریٹ لسٹ`,
		...prices.map((p) => `• ${p.item}: ${rs(p.pricePkr)}`),
		"",
		"Payment by Raast or mobile wallet. Full or 50% before the work starts.",
	].join("\n");
}

/** The sample with the mark on top and at the end. Personal numbers are removed. */
export function markSample(text: string): string {
	const body = removePakistanIds(text.replaceAll(SAMPLE_MARK, "")).text.trim();
	return `${SAMPLE_MARK}\n\n${body}\n\n${SAMPLE_MARK}`;
}

export function createSalesKit(deps: { repos: Repos; ai: () => KitAi; now?: () => Date; /** Quick earning gate (TASK-089). */ offReason?: (service: string) => string | null }) {
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const making = new Set<string>();

	const serviceOf = (id: string) => {
		const s = KIT_SERVICES.find((x) => x.id === id);
		if (!s) throw new SalesKitError(`No Sales Kit for the service "${id}".`);
		return s;
	};
	/** A service that is off (quick earning gate) gets no prices and no kit. */
	const onService = (id: string) => {
		const s = serviceOf(id);
		const off = deps.offReason?.(id);
		if (off) throw new SalesKitError(off);
		return s;
	};

	const view = (id: string, row: SalesKit | null): SalesKitView => {
		const s = serviceOf(id);
		const prices = row?.prices ?? [];
		const kit = row?.kit && row.madeAt ? row.kit : null;
		return {
			service: s.id,
			label: s.label,
			hint: s.hint,
			prices,
			priceList: prices.length ? priceListText(s.label, prices) : null,
			kit: kit
				? { olxTitle: kit.olxTitle, olxBody: kit.olxBody, statusText: kit.statusText, sample: { title: kit.sampleTitle, text: markSample(kit.sampleText) }, madeAt: row!.madeAt!, model: row!.model ?? "" }
				: null,
			stale: !!(kit && row?.pricesAt && row.madeAt && row.pricesAt > row.madeAt),
		};
	};

	const get = (id: string) => view(id, deps.repos.salesKits.get(id));

	return {
		list(): SalesKitView[] {
			return KIT_SERVICES.map((s) => get(s.id));
		},

		get,

		setPrices(service: string, prices: PriceLine[]): SalesKitView {
			onService(service);
			const p = KitPrices.parse(prices);
			const names = new Set<string>();
			for (const l of p) {
				const k = l.item.toLowerCase();
				if (names.has(k)) throw new SalesKitError(`Two price lines are called "${l.item}".`);
				const refused = refusalText(l.item);
				if (refused) throw new SalesKitError(`"${l.item}": ${refused}`);
				names.add(k);
			}
			const at = now();
			if (deps.repos.salesKits.get(service)) deps.repos.salesKits.update(service, { prices: p, pricesAt: at });
			else deps.repos.salesKits.create({ id: service, prices: p, pricesAt: at });
			return get(service);
		},

		async make(service: string, signal?: AbortSignal): Promise<SalesKitView> {
			const s = onService(service);
			const prices = deps.repos.salesKits.get(service)?.prices ?? [];
			if (!prices.length) throw new SalesKitError("Add your prices first. Rozi uses only your prices in the kit.");
			if (making.has(service)) throw new SalesKitError("Rozi is already making this kit.");
			making.add(service);
			try {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const prompt = [
					`Service: ${s.label}`,
					SERVICE_NOTES[s.id] ? `Rules for this service: ${SERVICE_NOTES[s.id]}` : "",
					"The owner's prices (use only these):",
					...prices.map((p) => `- ${p.item}: ${rs(p.pricePkr)}`),
					"",
					"Write:",
					"- olxTitle: the OLX ad title, at most 70 characters.",
					"- olxBody: the OLX ad text. What the customer gets, how it works, the prices, and how to pay.",
					"- statusText: a short WhatsApp Status text, at most 600 characters.",
					"- sampleTitle and sampleText: one short piece of sample work for this service, with made-up details.",
				]
					.filter(Boolean)
					.join("\n");
				const check = (text: string): Check<KitText> => {
					let raw: unknown;
					try {
						raw = extractJson(text);
					} catch (err) {
						return { ok: false, problems: [(err as Error).message] };
					}
					const r = KitText.safeParse(raw);
					if (!r.success) return { ok: false, problems: describeIssues(r.error) };
					const problems = kitProblems(r.data, prices);
					return problems.length ? { ok: false, problems } : { ok: true, value: r.data };
				};
				const r = await ai.generateChecked<KitText>(
					{
						system: `${SYSTEM}\n\n${jsonInstructions(KitText)}`,
						prompt,
						check: (reply) => check(reply.text),
						repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
						failure: (tries, problems) => `The AI could not write a kit that follows the rules after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
					},
					{ slot: "main", purpose: "sales-kit.make", abortSignal: signal, maxOutputTokens: 4000 },
				);
				deps.repos.salesKits.update(service, { kit: r.value, madeAt: now(), model });
				return get(service);
			} finally {
				making.delete(service);
			}
		},
	};
}

export type SalesKits = ReturnType<typeof createSalesKit>;
