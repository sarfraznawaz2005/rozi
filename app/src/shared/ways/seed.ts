import type { PayoutMethod, WayCategory, WayCountry, WaySeed, WayStatus } from "./catalog";

/**
 * The first catalog (TASK-106): every way named in PLAN section 3, for Pakistan. Main inserts it at start with
 * INSERT OR IGNORE, so the owner's changes survive and a new seed way is added later.
 *
 * Evidence: PLAN section 3 was researched on 2026-10-31, but it stores no links to its sources. So no way is
 * "verified" here (the database refuses "verified" without a link). "reported" means PLAN names a payout
 * source. All money, days and prices are PLAN's estimates.
 * Gate facts hold only what PLAN states; anything else is left out, so the quick earning gate counts it as
 * unknown. route "evidence" with no link fails rule 6 until a link is stored; "test-only" is what PLAN calls test-only.
 */

const CHECKED = "2026-10-31";
const NOTE = "PLAN.md section 3 (research of 2026-10-31). No link to the source is stored yet.";
const LOCAL: PayoutMethod[] = ["localBank", "mobileWallet"];

const pk = (status: WayStatus, methods: PayoutMethod[], reason: string): WayCountry => ({ country: "PK", status, methods, evidenceUrl: null, evidenceNote: NOTE, checkedOn: CHECKED, reason });

function way(id: string, name: string, category: WayCategory, summary: string, row: WayCountry, more: Partial<WaySeed> = {}): WaySeed {
	return { id, name, category, summary, agentDoes: null, ownerDoes: null, aiPolicy: "unknown", botPolicy: "unknown", api: null, cost: null, humanSteps: [], facts: {}, needsAiImages: false, hidden: false, countries: [row], ...more };
}

/** Facts every Local Service shares: paid by Raast or wallet the same day, no minimum, $0, test-only, AI disclosed. */
const LOCAL_FACTS = {
	payoutDaysWorst: 0,
	payoutMinimum: 0,
	upfrontCost: 0,
	route: "test-only",
	aiRule: "disclose",
	channel: "People and shops the owner already knows or visits",
	humanAction: "The owner offers it by hand, one person at a time",
	killDays: 7,
	killConversations: 10,
};
const RAAST = "Customers pay by Raast or wallet. Raast person-to-person is free, and any account holder can make a QR code (official).";
const LOCAL_STEPS = ["Talk to the customer", "Check the facts", "Deliver the work", "Collect payment by Raast or wallet"];

function local(id: string, name: string, price: string, agentDoes: string, ownerDoes: string, more: Partial<WaySeed> = {}): WaySeed {
	return way(id, name, "local", `Local Service. Price (estimate): ${price}. The owner sells, delivers and collects payment.`, pk("reported", LOCAL, RAAST), {
		agentDoes,
		ownerDoes,
		aiPolicy: "disclose",
		botPolicy: "none",
		cost: "$0. OLX charges a 1% pledge fee on free ads.",
		humanSteps: LOCAL_STEPS,
		facts: LOCAL_FACTS,
		...more,
	});
}

function listed(category: WayCategory, status: WayStatus, reason: string, names: [string, string][], more: Partial<WaySeed> = {}, methods: PayoutMethod[] = []): WaySeed[] {
	return names.map(([id, name]) => way(id, name, category, reason, pk(status, methods, reason), more));
}

export const SEED_WAYS: WaySeed[] = [
	// ---------- Ranked ways (Payoneer off), ways 1-4: Local Services ----------
	local("local-cv", "Local CV and cover letters", "Rs 300-1,000 per item", "Draft, format, PDF", "Posts ad, talks to customer, gets paid, checks facts"),
	local("local-translation", "Local English-Urdu translation", "Rs 800-5,000 a page", "Translate", "Proofreads Urdu; refuses legal or certified work"),
	local("shop-social-posts", "Shop social posts with Urdu captions", "Rs 1,000-5,000 a pack", "Posts, captions", "Contacts shops"),
	local("local-flyers", "Local text-and-template flyers", "not priced yet", "HTML layout", "Handles edits"),

	// ---------- Ranked ways 5-7: online ----------
	way("upwork", "Upwork small fixed jobs", "ranked", "Small fixed jobs, $10-50. First money in 14-45+ days. A first job may never come.", pk("reported", ["localBank"], "Ranked with Payoneer off. After a hire, money takes about 9-25 days. Connects cost $0.15 and free ones are few, so $0 means few proposals a month."), {
		agentDoes: "Proposal draft, delivery",
		ownerDoes: "Sends each proposal, KYC",
		botPolicy: "paste",
		api: "Official MCP at mcp.upwork.com; its terms may limit polling and AI grounding. Version 1 uses only jobs the owner pastes.",
		cost: "$0 with free Connects only. Connects cost $0.15.",
		humanSteps: ["Finish KYC", "Paste each job", "Send each proposal"],
		facts: { payoutDaysWorst: 25, pricePerSale: 10, upfrontCost: 0, route: "evidence" },
	}),
	way("freelancer", "Freelancer.com quick small fixes", "ranked", "Only small fixes that pass the gate, $10-50. Not researched; similar to Upwork.", pk("reported", ["localBank"], "Payout to a PKR bank: $50 minimum, $1 fee (official). Wire: $500 minimum. A $20 minimum account balance needs checking."), {
		agentDoes: "Bid draft, delivery",
		ownerDoes: "Pastes job, sends each bid, KYC",
		botPolicy: "paste",
		api: "Terms s.33 bar automated access, API included, without written permission. Rozi does not read the RSS feed. No auto-bidding.",
		cost: "Free plan: 6 bids a month. Project fee: 10% or $5.",
		humanSteps: ["Finish KYC", "Paste each job", "Send each bid"],
		facts: { payoutMinimum: 50, pricePerSale: 10, upfrontCost: 0, route: "evidence" },
	}),
	way("lemon-squeezy", "Lemon Squeezy small products", "ranked", "Closing: no new sign-ups, sales stop on March 31, 2027.", pk("blocked", ["localBank"], "Closed: Lemon Squeezy takes no new sign-ups and stops processing sales on March 31, 2027; its move to Stripe Managed Payments does not cover Pakistan (checked 2026-12-03, TASK-011)."), {
		agentDoes: "Builds item",
		ownerDoes: "KYC, shares it",
		botPolicy: "paste",
		api: "The API cannot create products or upload files. The owner pastes them in (Needs You card).",
		cost: "$0",
		humanSteps: ["Finish KYC", "Paste the product into the site", "Share one free item"],
		facts: { pricePerSale: 10, upfrontCost: 0, route: "evidence" },
	}),
	way("gumroad", "Gumroad small products", "ranked", "Small products, $5-20. First money in 30-60+ days. Selling AI tools or chatbots is banned; finished AI-made products are allowed.", pk("reported", ["localBank"], "A $100 minimum is reported for Pakistan, and another source says $10. At $100 it fails the gate: check the dashboard first."), {
		agentDoes: "Builds item",
		ownerDoes: "Payout setup, shares it",
		aiPolicy: "allowed",
		botPolicy: "api",
		api: "The API can create a product, upload files and publish. Rozi always sends draft=true; the owner approves publish.",
		cost: "$0",
		humanSteps: ["Set up payout", "Approve publish", "Share one free item"],
		facts: { payoutMinimum: 100, pricePerSale: 10, upfrontCost: 0, aiRule: "allowed", route: "evidence" },
	}),

	// ---------- More Local Services (all test-only) ----------
	local("excel-sheets", "Excel stock, udhaar, invoice sheets", "Rs 1,000-3,000", "Builds sheet", "Trains the shop"),
	local("menus", "Menus and price lists", "Rs 500-1,500", "Layout, Urdu and English", "Gets prices"),
	local("worksheets", "Worksheets and exam papers", "Rs 500-2,000 a set", "Draft", "A teacher checks them"),
	local("google-business-profile", "Google Business Profile setup", "Rs 1,000-3,000", "Text, categories", "Shop verifies; shop stays owner"),
	local("whatsapp-business", "WhatsApp Business app setup", "Rs 1,500-5,000", "Replies, catalogue, FAQ", "Installs on the shop's phone"),
	local("subtitles-urdu", "Subtitles and Urdu copy", "Rs 500-3,000", "Draft", "Reviews; labels uncertified work \"not certified\""),
	local("property-listings", "Property listings", "Rs 300-1,000", "Write", "Verifies facts"),
	local("personal-statement", "Personal statement editing", "Rs 1,000-3,000", "Edits the student's true text", "Ethics check"),
	local("shop-website", "Simple shop website", "Rs 3,000-8,000", "Builds", "Support talk; may fail the 1-hour limit"),

	// ---------- AI image ways: only with AI image generation on ----------
	local("local-logos", "Local logos", "Rs 2,000-10,000 per item", "Logo drafts with AI images", "Discloses AI to the customer; no exclusive rights promise", { needsAiImages: true }),
	local("ai-image-flyers", "Flyers or posts with AI images", "not priced yet", "Layout with AI images", "Discloses AI to the customer", { needsAiImages: true }),

	// ---------- Payoneer off: test one real account first ----------
	way("workchest", "WorkChest", "test_only", "Pakistani gig site with escrow, 7% fee, $25 minimum, bank payout. Live projects at $15-1,500. First money about 2-4 weeks (estimate).", pk("test-needed", ["localBank"], "AI rule unknown; check first. Test one real account."), {
		cost: "7% fee",
		facts: { payoutMinimum: 25, upfrontCost: 0, route: "test-only" },
	}),
	way("polar", "Polar", "test_only", "Doubtful until tested. Templates and code allowed; eBooks and AI tools may not be.", pk("test-needed", ["localBank"], "Polar's payout list names Pakistan, but Stripe still decides at onboarding and Stripe's own pages do not confirm Pakistan. Test: complete Stripe onboarding with a personal PKR bank account."), {
		cost: "5% + $0.50 per sale, $2 per active payout month, 0.25% + $0.25 per payout, up to 1% conversion",
		humanSteps: ["Complete Polar's Stripe onboarding with a personal PKR bank account", "Start each payout"],
		// 7-day delay + 24 hours + 4-7 business days (up to 10 calendar days).
		facts: { payoutDaysWorst: 18, upfrontCost: 0, route: "test-only" },
	}),
	way("framer-polar", "Framer Marketplace with Polar checkout", "test_only", "Priced listings from $2-149. Templates need no AI images.", pk("test-needed", ["localBank"], "Depends on Polar. If Stripe accepts the owner's PKR bank account, this becomes ready. AI rule unknown."), { facts: { upfrontCost: 0, route: "test-only" } }),
	way("notion-marketplace", "Notion Marketplace", "test_only", "Direct review can take months, so it may fail the gate.", pk("test-needed", ["localBank"], "The official list has Pakistan. Stripe payout, $20 minimum. Its own Stripe onboarding still needs a test."), { facts: { payoutMinimum: 20, route: "test-only" } }),
	way("fourthwall", "Fourthwall", "test_only", "Stripe payout, $25 minimum.", pk("test-needed", ["localBank"], "Same Stripe conflict as Polar. Its own Stripe onboarding needs a test."), { facts: { payoutMinimum: 25, route: "test-only" } }),
	way("topcoder", "Topcoder", "test_only", "Must win a challenge. Check the AI rule per challenge.", pk("test-needed", ["localBank"], "Pays by Trolley, $25 minimum, up to 90 days. Pakistan is not excluded; the Trolley route is unverified."), { facts: { payoutDaysWorst: 90, payoutMinimum: 25, route: "test-only" } }),

	// ---------- Payoneer on: extra ways ----------
	way("fiverr", "Fiverr", "payoneer", "Gigs. Shows only with Payoneer on.", pk("reported", ["payoneer"], "Fiverr pays by Payoneer in Pakistan."), { facts: { route: "evidence" } }),
	way("etsy", "Etsy", "payoneer", "Digital listings. AI must be disclosed. Comes after first income.", pk("reported", ["payoneer"], "Etsy pays by Payoneer in Pakistan. It has listing and setup fees, so it comes after first income."), {
		aiPolicy: "disclose",
		cost: "Listing and setup fees",
		facts: { aiRule: "disclose", paidExtras: true, route: "evidence" },
	}),
	...listed("payoneer", "test-needed", "Likely works with Payoneer, but no source names Pakistan. It needs a real test.", [
		["adobe-stock", "Adobe Stock"],
		["freepik", "Freepik"],
		["spring", "Spring"],
		["itch-io", "itch.io"],
		["peopleperhour", "PeoplePerHour"],
	], {}, ["payoneer"]).map((w) => (w.id === "adobe-stock" ? { ...w, aiPolicy: "disclose" as const } : w)),

	// ---------- Microsoft Store, Paddle, YouTube, AdSense: off ----------
	...listed("off", "blocked", "Off: it works too slowly or needs too much for this goal.", [
		["microsoft-store", "Microsoft Store"],
		["paddle", "Paddle"],
		["youtube", "YouTube"],
		["adsense", "AdSense"],
	]),

	// ---------- Long-term, off by default ----------
	way("amazon-kdp", "Amazon KDP", "long_term", "Long-term, off by default. AI must be disclosed.", pk("blocked", ["localBank"], "PKR deposit works, but money comes about 60-95 days after a sale. It fails the quick earning gate (rule 2)."), {
		aiPolicy: "disclose",
		facts: { payoutDaysWorst: 95, aiRule: "disclose" },
	}),

	// ---------- Hidden until a real account shows a Pakistan payout ----------
	...listed("hidden", "blocked", "Hidden until a real account shows a Pakistan payout.", [
		["apify", "Apify"],
		["guru", "Guru"],
		["algora", "Algora"],
		["superteam", "Superteam"],
		["contra", "Contra"],
		["creative-market", "Creative Market"],
		["payhip", "Payhip"],
		["sellfy", "Sellfy"],
		["selar", "Selar"],
		["promptbase", "PromptBase"],
		["canva-creator", "Canva Creator"],
	], { hidden: true }),
	way("whop", "Whop", "hidden", "Hidden until a real account shows a Pakistan payout.", pk("blocked", [], "Hidden: Whop's own statement does not list Pakistan local methods."), { hidden: true }),

	// ---------- Blocked for Pakistan, for AI work, or by owner choice ----------
	...listed("blocked", "blocked", "Blocked for Pakistan, for AI work, or by owner choice (PLAN section 3).", [
		["dodo", "Dodo"],
		["podia", "Podia"],
		["sendowl", "SendOwl"],
		["github-sponsors", "GitHub Sponsors"],
		["mercor", "Mercor"],
		["remotasks", "Remotasks"],
		["dataannotation", "DataAnnotation"],
		["shutterstock", "Shutterstock"],
		["envato", "Envato"],
		["medium-paywall", "Medium paywall"],
		["redbubble", "Redbubble"],
		["ko-fi", "Ko-fi"],
		["substack", "Substack"],
		["tiktok-rewards", "TikTok rewards"],
		["99designs", "99designs"],
		["replit-bounties", "Replit Bounties"],
	]),

	// ---------- Human-only, excluded from agents ----------
	...listed("human_only", "blocked", "Human-only work. Agents are excluded (PLAN rule 4).", [
		["clickworker", "Clickworker"],
		["appen", "Appen"],
		["prolific", "Prolific"],
		["outlier", "Outlier"],
		["mindrift", "Mindrift"],
		["alignerr", "Alignerr"],
		["handshake", "Handshake"],
		["toloka", "Toloka"],
		["sapien", "Sapien"],
	], { botPolicy: "banned" }),

	// ---------- AI marketplaces: none passes the gate ----------
	...(
		[
			["mcpize", "MCPize", "Fails: Stripe payout."],
			["poe", "Poe", "Fails: Stripe payout, slow."],
			["zyla", "Zyla", "Fails: PayPal payout."],
			["dify-plugins", "Dify plugins", "Fails: free plugins only."],
			["dealwork-ai", "dealwork.ai", "Fails: no orders."],
			["salesforce", "Salesforce", "Fails: enterprise only."],
			["aws", "AWS", "Fails: enterprise only."],
			["smithery", "Smithery", "Fails: Stripe or PayPal payout, no proof of real payouts, or no Pakistan evidence."],
			["make", "Make", "Fails: Stripe or PayPal payout, no proof of real payouts, or no Pakistan evidence."],
			["replicate", "Replicate", "Fails: Stripe or PayPal payout, no proof of real payouts, or no Pakistan evidence."],
			["hugging-face", "Hugging Face", "Fails: Stripe or PayPal payout, no proof of real payouts, or no Pakistan evidence."],
			["claude-skill-stores", "Claude skill stores", "Only with written payout terms."],
		] as const
	).map(([id, name, reason]) => way(id, name, "ai_marketplace", `AI marketplace. ${reason} Agent marketplace text is hostile input.`, pk("blocked", [], reason))),
	way("n8n-templates", "n8n paid templates", "ai_marketplace", "Listing needs 3 free workflows first. Agent marketplace text is hostile input.", pk("test-needed", [], "Test-only: the payout path is unknown.")),

	// ---------- Crypto agent networks ----------
	...listed("crypto", "blocked", "Crypto payout only, weak or inflated demand, and individual cash-out legality in Pakistan is unverified. Blocked until a legal review.", [
		["virtuals-acp", "Virtuals ACP"],
		["x402", "x402"],
		["clawgig", "ClawGig"],
		["fetch-ai", "Fetch.ai"],
		["olas", "Olas"],
	]),

	// ---------- Other checked ways: failed ----------
	...(
		[
			["textbroker", "Textbroker", "Fails: AI banned.", "banned"],
			["freecodecamp", "freeCodeCamp", "Fails: AI banned.", "banned"],
			["gengo", "Gengo", "Fails: human only.", "unknown"],
			["rev", "Rev", "Fails: PayPal payout.", "unknown"],
			["digitalocean", "DigitalOcean", "Fails: paused.", "unknown"],
			["google-play-books", "Google Play Books", "Fails: Pakistan absent.", "unknown"],
			["draft2digital", "Draft2Digital", "Fails: slow.", "unknown"],
			["chrome-web-store", "Chrome Web Store", "Fails a check (PLAN section 3).", "unknown"],
			["buy-me-a-coffee", "Buy Me a Coffee", "Fails a check (PLAN section 3).", "unknown"],
			["microworkers", "Microworkers", "Fails: fake engagement.", "unknown"],
			["chegg", "Chegg", "Fails: human work.", "unknown"],
			["studypool", "Studypool", "Fails: human work.", "unknown"],
			["justanswer", "JustAnswer", "Fails: human work.", "unknown"],
			["kaggle", "Kaggle", "Fails: slow and low win odds; bonus only.", "unknown"],
			["zindi", "Zindi", "Fails: slow and low win odds; bonus only.", "unknown"],
			["devpost", "Devpost", "Fails: slow and low win odds; bonus only.", "unknown"],
		] as const
	).map(([id, name, reason, ai]) => way(id, name, "failed", reason, pk("blocked", [], reason), { aiPolicy: ai })),

	// ---------- Other checked ways: slow ----------
	...listed("slow", "blocked", "Slow: it does not pay within the quick earning gate.", [
		["affiliate-programs", "Affiliate programs"],
		["faceless-channels", "Faceless channels"],
		["print-on-demand", "Print on demand"],
		["dropshipping", "Dropshipping"],
	]),
	way("hostinger", "Hostinger", "slow", "Affiliate program.", pk("blocked", [], "Fails on its $100 PayPal or $500 wire minimum.")),

	// ---------- Not checked yet: the Market Finder's first queue ----------
	...listed("unchecked", "blocked", "Not checked yet. Many pages blocked the research. The Market Finder checks it first (Phase 7); it stays off until then.", [
		["iwriter", "iWriter"],
		["writeraccess", "WriterAccess"],
		["smartling", "Smartling"],
		["unbabel", "Unbabel"],
		["proz", "ProZ"],
		["gotranscript", "GoTranscript"],
		["transcribeme", "TranscribeMe"],
		["codeable", "Codeable"],
		["arc", "Arc"],
		["webflow", "Webflow"],
		["figma", "Figma"],
		["shopify", "Shopify"],
		["templatemonster", "TemplateMonster"],
		["workana", "Workana"],
		["truelancer", "Truelancer"],
		["kwork", "Kwork"],
	]),

	// ---------- Free training, not income ----------
	way("digiskills", "DigiSkills", "training", "Free training, not income. Batch-05 opens 2 Nov 2026, no stipend mentioned.", pk("blocked", [], "Free training, not income.")),
];
