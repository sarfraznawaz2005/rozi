import type { AppKind } from "./apptype";

/**
 * Where an app is sold (TASK-181, PLAN section 7b "Store choice per type"). Desktop: Gumroad. Web and mobile: the owner
 * decides, because a hosted app needs hosting and billing, and Google Play ($25 once) and Apple ($99 a year) fail the
 * $0 rule. Selling the code on Gumroad is the $0 option. Rozi makes a Gumroad draft only for a Gumroad choice.
 */
export const STORE_CHOICES = {
	"gumroad-app": { gumroad: true, label: "Sell the app on Gumroad", note: "Buyers download the installer or app file you pick." },
	"gumroad-template": { gumroad: true, label: "Sell the code as a template on Gumroad ($0)", note: "Buyers get the code and run it themselves. The file you pick must not hold secrets." },
	"hosted-own": { gumroad: false, label: "Run it as a hosted app myself", note: "This needs hosting and billing, which cost money and often fail the quick gate. Rozi does not set it up." },
	"gumroad-source": { gumroad: true, label: "Sell the source code on Gumroad ($0)", note: "Buyers get the code and build the app themselves. The file you pick must not hold secrets." },
	"store-own": { gumroad: false, label: "Put it on Google Play or the App Store myself", note: "Google Play costs $25 once and Apple $99 a year. Both fail the $0 rule, so Rozi does not do it. You do it yourself." },
} as const;
export type StoreChoice = keyof typeof STORE_CHOICES;
export const OWNER_CHOICES: Record<AppKind, StoreChoice[]> = { desktop: [], web: ["gumroad-template", "hosted-own"], mobile: ["gumroad-source", "store-own"] };

/** The choice in force: desktop is always Gumroad; web and mobile need the owner's saved choice (else null). */
export function storeChoiceOf(kind: AppKind | null, saved: StoreChoice | null): StoreChoice | null {
	if (kind === "desktop") return "gumroad-app";
	if (!kind || !saved) return null;
	return OWNER_CHOICES[kind].includes(saved) ? saved : null;
}
