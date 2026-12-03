/**
 * Blocked pages and money stops (TASK-123, PLAN section 2 rules 2 and 7, section 6 "Needs You").
 * Code, not the agent, decides: on these pages the agent stops and the owner takes over (hand-off, TASK-124).
 *
 * - login, captcha, 2FA, ID checks, tax forms, bank or payout pages, card fields, purchases: the owner does it.
 * - A page the site's own list blocks ("site-page") and an unclear page (an error page, an empty page): the owner looks.
 * - blocked: the site refused Rozi (403, 429, "unusual traffic", a restricted account). A block is a stop signal:
 *   no hand-off, the agent stops, and the site is not used again until the owner checks it.
 *
 * Signals come from the page (URL, HTTP status, visible fields, frames, visible text). Cookie values are never read.
 */

export const STOP_KINDS = ["login", "captcha", "2fa", "id", "tax", "bank", "card", "purchase", "site-page", "unclear", "blocked"] as const;
export type StopKind = (typeof STOP_KINDS)[number];

export const STOP_TEXT: Record<StopKind, string> = {
	login: "a sign-in page",
	captcha: "a captcha (a check that you are a person)",
	"2fa": "a two-step verification code",
	id: "an identity (ID) check",
	tax: "a tax form",
	bank: "a bank, payout or billing page",
	card: "a card or bank field",
	purchase: "a purchase",
	"site-page": "a page this site's rules keep for you",
	unclear: "a page Rozi cannot read",
	blocked: "a block by the site",
};

/** What the browser host reads from the page. */
export interface PageSignals {
	url: string;
	/** HTTP status of the last main page load, if known. */
	status: number | null;
	title: string;
	/** Visible text of the page, lower case, cut. */
	text: string;
	passwordField: boolean;
	/** A visible field for a one-time code (autocomplete="one-time-code"). */
	otpField: boolean;
	/** A visible card or bank field (autocomplete cc-*, or a card, CVV, IBAN or account number field). */
	paymentField: boolean;
	/** The src of every frame on the page. */
	frames: string[];
	/** Number of buttons, links and fields on the page. */
	controls: number;
}

export interface Stop {
	kind: StopKind;
	/** Plain words for the owner and the agent. */
	reason: string;
}

const any = (text: string, list: RegExp[]) => list.find((r) => r.test(text));
const path = (url: string) => {
	try {
		return new URL(url).pathname.toLowerCase();
	} catch {
		return "";
	}
};

const CAPTCHA_FRAMES = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha|geetest|captcha/i;
/** An invisible reCAPTCHA badge sits on many normal pages: it is not a check the owner must do. */
const INVISIBLE_CAPTCHA = /[?&]size=invisible\b/i;
/** Card forms that load in a frame from a payment company (Stripe, Braintree, Adyen, PayPal, Checkout.com, Square). */
const PAYMENT_FRAMES = /js\.stripe\.com|checkout\.stripe\.com|braintreegateway\.com|assets\.braintreegateway|adyen\.com|checkoutshopper|paypal\.com\/(?:smart|checkoutnow|webapps)|checkout\.com\/|squarecdn\.com|pci\./i;
// Only phrases of a page that asks the owner to act now. Menu and footer words ("Two-factor authentication",
// "Tax information", "protected by reCAPTCHA") are not stops.
const CAPTCHA_TEXT = [/i'?m not a robot/, /verify (?:that )?you are (?:a )?human/, /are you a robot/, /press (?:and|&) hold/, /checking (?:if the site connection is secure|your browser)/, /prove you(?:'re| are) (?:a )?human/, /(?:enter|type|solve|complete) the (?:captcha|characters (?:you see|in the image))/];
const BLOCK_TEXT = [/access (?:is )?denied/, /you(?:'ve| have) been blocked/, /unusual traffic/, /too many requests/, /account (?:has been |is )?(?:suspended|restricted|disabled|locked)/, /automated (?:access|requests|queries) (?:is|are) not allowed/, /request blocked/];
const TWO_FA_TEXT = [/enter (?:the |your )?(?:\d[- ]digit )?(?:verification |security |authentication |one[- ]time )?code (?:we |that we )?(?:sent|texted|emailed)/, /we (?:sent|texted|emailed) (?:you )?(?:a |an )?(?:\d[- ]digit )?(?:verification |security |login |one[- ]time )?code/, /enter the code from your authenticator app/];
const ID_TEXT = [/verify your identity/, /identity verification (?:is )?required/, /upload (?:a |your )?(?:photo of your |copy of your )?(?:government[- ]issued )?(?:id|identity document|passport|cnic|national id)/, /complete (?:your )?kyc/, /selfie (?:with|holding) your id/];
const TAX_TEXT = [/\bw-?8ben(?:-e)?\b/, /\bw-?9\b/, /tax interview/, /taxpayer identification number/, /(?:complete|submit|fill (?:in|out)) (?:your |the )?tax (?:form|information|details)/];
const BANK_PATHS = /\/(?:payouts?|withdraw(?:al)?s?|billing|payment[-_]?methods?|bank(?:[-_]accounts?)?|wallet|get[-_]paid)(?:\/|$)/;
// Only phrases of a page that asks for bank or payout details. A menu link ("Payouts", "Payment methods") is not one.
const BANK_TEXT = [/add (?:a )?bank account/, /withdraw (?:funds|money|earnings)/, /routing number/, /swift code/, /enter your (?:bank|iban|account number)/];
const PURCHASE_PATHS = /\/(?:checkout|cart\/checkout|purchase|buy|order\/confirm|subscribe)(?:\/|$)/;
const PURCHASE_TEXT = [/place (?:your )?order/, /complete (?:your )?purchase/, /confirm (?:and )?pay/, /pay now/, /order summary/];
const LOGIN_PATHS = /\/(?:log-?in|sign-?in|signin|auth|account\/login|session\/new)(?:\/|$)/;

/** The first stop that applies, most serious first. Null: the agent may go on. */
export function classifyPage(p: PageSignals, site: { blockedPaths?: readonly string[] } = {}): Stop | null {
	const t = `${p.title.toLowerCase()}\n${p.text}`;
	const u = path(p.url);
	if (p.status === 403 || p.status === 429 || p.status === 451) return { kind: "blocked", reason: `The site answered ${p.status}: it refused Rozi.` };
	const block = any(t, BLOCK_TEXT);
	if (block) return { kind: "blocked", reason: `The page says "${block.exec(t)![0]}".` };
	if (p.frames.some((f) => CAPTCHA_FRAMES.test(f) && !INVISIBLE_CAPTCHA.test(f))) return { kind: "captcha", reason: "The page has a captcha frame." };
	const cap = any(t, CAPTCHA_TEXT);
	if (cap) return { kind: "captcha", reason: `The page says "${cap.exec(t)![0]}".` };
	if (p.otpField) return { kind: "2fa", reason: "The page asks for a one-time code." };
	const two = any(t, TWO_FA_TEXT);
	if (two) return { kind: "2fa", reason: `The page says "${two.exec(t)![0]}".` };
	if (p.paymentField) return { kind: "card", reason: "The page has a card or bank field." };
	if (p.frames.some((f) => PAYMENT_FRAMES.test(f))) return { kind: "card", reason: "The page has a card form from a payment company." };
	const id = any(t, ID_TEXT);
	if (id) return { kind: "id", reason: `The page says "${id.exec(t)![0]}".` };
	const tax = any(t, TAX_TEXT);
	if (tax) return { kind: "tax", reason: `The page says "${tax.exec(t)![0]}".` };
	if (BANK_PATHS.test(u)) return { kind: "bank", reason: `The page address (${u}) is a payout, billing or bank page.` };
	const bank = any(t, BANK_TEXT);
	if (bank) return { kind: "bank", reason: `The page says "${bank.exec(t)![0]}".` };
	if (PURCHASE_PATHS.test(u)) return { kind: "purchase", reason: `The page address (${u}) is a checkout page.` };
	const buy = any(t, PURCHASE_TEXT);
	if (buy) return { kind: "purchase", reason: `The page says "${buy.exec(t)![0]}".` };
	if (p.passwordField || LOGIN_PATHS.test(u)) return { kind: "login", reason: p.passwordField ? "The page asks for a password." : `The page address (${u}) is a sign-in page.` };
	for (const pat of site.blockedPaths ?? []) {
		try {
			if (new RegExp(pat, "i").test(u)) return { kind: "site-page", reason: `This site's rules keep ${u} for the owner.` };
		} catch {
			/* a bad pattern never blocks */
		}
	}
	if (/^chrome-error:|^about:blank/.test(p.url) || (p.status !== null && p.status >= 500)) return { kind: "unclear", reason: p.status ? `The site answered ${p.status}.` : "The page did not load." };
	if (p.text.trim().length < 20 && p.controls === 0) return { kind: "unclear", reason: "The page shows nothing Rozi can read." };
	return null;
}

/**
 * A click on a button or link with one of these names buys, pays or subscribes. Code stops before the click and
 * hands it to the owner. (Publishing and sending still need the owner's yes for each click.)
 */
export const PURCHASE_NAME = /\b(?:buy|purchase|checkout|check out|place (?:your )?order|pay|pay now|subscribe|upgrade|add (?:payment|card|funds)|top[- ]?up|donate|tip|send money|withdraw)\b/i;
