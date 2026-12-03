// Minimal local types for turndown 7 (no @types package installed).
declare module "turndown" {
	interface Rule {
		filter: string | string[] | ((node: unknown) => boolean);
		replacement: (content: string, node: { getAttribute(name: string): string | null }) => string;
	}
	export default class TurndownService {
		constructor(options?: Record<string, unknown>);
		turndown(html: string): string;
		remove(filter: string | string[]): this;
		addRule(key: string, rule: Rule): this;
	}
}
